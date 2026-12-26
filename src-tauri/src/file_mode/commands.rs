//! ファイルモードのコマンド（IPC 契約 1.8、設計書 12.6.8）
//!
//! どのコマンドも、呼び出し元のウィンドウのラベルを確かめる（`file` のコマンドは `file` から、`main` のコマンドは
//! `main` から）。capability で先に拒まれるので念のため（設計書 6.2）。本体は `*_in` の関数に分け、テストから呼ぶ。

use std::sync::Arc;

use crate::fs_ops::blocking;
use crate::ipc::commands::OpenAttachmentOutcome;
use crate::ipc::commands::{SaveNoteArgs, SaveOutcome};
use crate::ipc::file_mode::{
    CreateNewFileOutcome, FileContent, FileImageResolution, FileLinkArgs, FileLinkOutcome,
    FileModeState, FilePath, FilePathArgs, FileWindowRequests, FocusIfOpenArgs, HandOverStarted,
    LinkUnsupportedReason, OpenProblem, PickFileSavePathArgs, PickFilesOutcome, PickFromArgs,
    ReportVaultWindowRequestArgs, SaveFileArgs, SaveFileOutcome, SavedFileAttachment,
    SetFileModeStateArgs, VaultWindowRequest,
};
use crate::ipc::types::{LeftoverFile, VaultPath};
use crate::ipc::IpcError;
use crate::vault::{CurrentVault, Vault};
use crate::webview_guard::MAIN_WINDOW_LABEL;

use super::check;
use super::dialog::{owner_handle, Dialogs, NativeDialogs};
use super::link::{self, LinkFailure};
use super::{not_opened, Emitter, FileMode, Routed, TauriShell, WindowShell, FILE_WINDOW_LABEL};

/// `save_file_attachment` の貼り付け先のファイルを載せるヘッダー（`encodeURIComponent` したもの）
pub const FROM_HEADER: &str = "x-ew-from";

/// 呼び出し元のウィンドウのラベルを確かめる
fn require_label(window: &tauri::WebviewWindow, label: &str) -> Result<(), IpcError> {
    if window.label() == label {
        Ok(())
    } else {
        Err(IpcError::Internal {
            message: format!("このコマンドは「{label}」のウィンドウからだけ呼べる"),
        })
    }
}

fn current_vault(current: &CurrentVault) -> Option<Arc<Vault>> {
    current.get().ok()
}

// ───────────── file のコマンド ─────────────

#[tauri::command]
pub fn take_file_window_requests(
    window: tauri::WebviewWindow,
    file_mode: tauri::State<'_, FileMode>,
    current: tauri::State<'_, CurrentVault>,
) -> Result<FileWindowRequests, IpcError> {
    require_label(&window, FILE_WINDOW_LABEL)?;
    Ok(file_mode.take_file_requests(current_vault(&current).as_ref()))
}

#[tauri::command]
pub async fn read_file(
    window: tauri::WebviewWindow,
    args: FilePathArgs,
    file_mode: tauri::State<'_, FileMode>,
) -> Result<FileContent, IpcError> {
    require_label(&window, FILE_WINDOW_LABEL)?;
    let fm = FileMode::clone(&file_mode);
    blocking(move || read_file_in(&fm, &args.path)).await
}

/// `read_file` の本体
pub fn read_file_in(fm: &FileMode, path: &FilePath) -> Result<FileContent, IpcError> {
    let (scope, rel, real, shown) = fm.get(path).ok_or_else(|| not_opened(path))?;
    refuse_replaced(&real, &shown)?;
    let note = crate::fs_ops::read_note_in(&scope, &rel).map_err(|e| with_file_path(e, &shown))?;
    fm.set_known(path, Some(note.fingerprint.clone()));
    let leftovers = leftovers_of(&real, &rel.0);
    Ok(FileContent {
        path: shown,
        text: note.text,
        bom: note.bom,
        eol: note.eol,
        fingerprint: note.fingerprint,
        read_only: note.read_only,
        leftovers,
        restored_from: fm.take_restored(path),
    })
}

/// 登録したファイルの名前がシンボリックリンク・ジャンクションなどに差し替わっていれば、たどらずに断る
/// （差し替えた先が範囲の外・`.obsidian`・ネットワーク上の場所でも読み書きしない）。
/// 無いのは断らない（保存の `missing`・作り直しの判定は保存の側が行う）
fn refuse_replaced(real: &std::path::Path, shown: &FilePath) -> Result<(), IpcError> {
    match super::plain_file_state(real) {
        super::PlainState::Replaced => Err(IpcError::InvalidPath {
            path: shown.0.clone(),
            violation: crate::ipc::error::PathViolation::NotOpenedFile,
        }),
        _ => Ok(()),
    }
}

/// そのファイルの名前から作られる一時ファイル・バックアップ（親フォルダの直下の名前の列挙だけ。設計書 12.6.4）
fn leftovers_of(real: &std::path::Path, name: &str) -> Vec<LeftoverFile> {
    let Some(parent) = real.parent() else {
        return Vec::new();
    };
    let Ok(items) = std::fs::read_dir(parent) else {
        return Vec::new();
    };
    let wanted = check::path_key(name);
    let mut found = Vec::new();
    for item in items.flatten() {
        let Some(n) = item.file_name().to_str().map(str::to_string) else {
            continue;
        };
        let Some((kind, original)) = crate::fs_ops::parse_leftover_name(&n) else {
            continue;
        };
        if original.as_deref().map(check::path_key) != Some(wanted.clone()) {
            continue;
        }
        if !item.file_type().is_ok_and(|t| t.is_file()) {
            continue;
        }
        found.push(LeftoverFile {
            path: VaultPath(n),
            kind,
            original: original.map(VaultPath),
        });
    }
    found
}

/// 範囲の中のパスで返ったエラーのパスを、ファイルモードの表示用のパスにする
fn with_file_path(err: IpcError, shown: &FilePath) -> IpcError {
    match err {
        IpcError::NotFound { .. } => IpcError::NotFound {
            path: VaultPath(shown.0.clone()),
        },
        IpcError::InUse { .. } => IpcError::InUse {
            path: VaultPath(shown.0.clone()),
        },
        IpcError::SaveFailed { message, .. } => IpcError::SaveFailed {
            path: VaultPath(shown.0.clone()),
            message,
        },
        IpcError::AlreadyExists { .. } => IpcError::AlreadyExists {
            path: VaultPath(shown.0.clone()),
        },
        IpcError::InvalidPath { violation, .. } => IpcError::InvalidPath {
            path: shown.0.clone(),
            violation,
        },
        other => other,
    }
}

#[tauri::command]
pub async fn save_file(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    args: SaveFileArgs,
    file_mode: tauri::State<'_, FileMode>,
) -> Result<SaveFileOutcome, IpcError> {
    require_label(&window, FILE_WINDOW_LABEL)?;
    let fm = FileMode::clone(&file_mode);
    let emitter = TauriShell(app).emitter();
    blocking(move || save_file_in(&fm, &args, &*emitter)).await
}

/// `save_file` の本体（設計書 8.2〜8.4。範囲の Vault で `save_note` と同じ保存をする）
pub fn save_file_in(
    fm: &FileMode,
    args: &SaveFileArgs,
    emitter: &dyn Emitter,
) -> Result<SaveFileOutcome, IpcError> {
    let (scope, rel, real, shown) = fm.get(&args.path).ok_or_else(|| not_opened(&args.path))?;
    refuse_replaced(&real, &shown)?;
    let note_args = SaveNoteArgs {
        path: rel,
        text: args.text.clone(),
        bom: args.bom,
        expected: args.expected.clone(),
    };
    fm.begin_write(&args.path);
    let outcome = crate::fs_ops::save_note_plain(&scope, &note_args);
    let saved = match &outcome {
        Ok(SaveOutcome::Saved { fingerprint, .. })
        | Ok(SaveOutcome::SavedWithConflictCopy { fingerprint, .. }) => Some(fingerprint.clone()),
        _ => None,
    };
    fm.end_write(&args.path, saved, emitter);
    let folder = real
        .parent()
        .and_then(check::display_of)
        .unwrap_or_default();
    Ok(match outcome.map_err(|e| with_file_path(e, &shown))? {
        SaveOutcome::Saved {
            fingerprint,
            created,
        } => SaveFileOutcome::Saved {
            fingerprint,
            created,
        },
        SaveOutcome::SavedWithConflictCopy {
            fingerprint,
            conflict_copy,
            created,
        } => SaveFileOutcome::SavedWithConflictCopy {
            fingerprint,
            conflict_copy: FilePath(join_display(&folder, &conflict_copy.0)),
            created,
        },
        SaveOutcome::Conflict { disk } => SaveFileOutcome::Conflict { disk },
        SaveOutcome::Missing => SaveFileOutcome::Missing,
    })
}

fn join_display(folder: &str, name: &str) -> String {
    if folder.ends_with('\\') {
        format!("{folder}{name}")
    } else {
        format!("{folder}\\{name}")
    }
}

#[tauri::command]
pub async fn pick_file_save_path(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    args: PickFileSavePathArgs,
    file_mode: tauri::State<'_, FileMode>,
    current: tauri::State<'_, CurrentVault>,
) -> Result<Option<FilePath>, IpcError> {
    require_label(&window, FILE_WINDOW_LABEL)?;
    let fm = FileMode::clone(&file_mode);
    let vault = current_vault(&current);
    let owner = owner_handle(&window);
    let shell = TauriShell(app);
    blocking(move || {
        pick_file_save_path_in(&fm, &args, vault.as_ref(), &NativeDialogs, owner, &shell)
    })
    .await
}

/// `pick_file_save_path` の本体。今の Vault の中のノートになるパスは断る（設計書 12.6.10）
pub fn pick_file_save_path_in(
    fm: &FileMode,
    args: &PickFileSavePathArgs,
    vault: Option<&Arc<Vault>>,
    dialogs: &dyn Dialogs,
    owner: Option<isize>,
    shell: &dyn WindowShell,
) -> Result<Option<FilePath>, IpcError> {
    let (_, _, real, _) = fm.get(&args.from).ok_or_else(|| not_opened(&args.from))?;
    let Some(chosen) = dialogs.pick_save(owner, real.parent(), &args.suggested_name)? else {
        return Ok(None);
    };
    let target =
        check::check_new_target(&chosen, true).map_err(|reason| IpcError::InvalidPath {
            path: chosen.clone(),
            violation: match reason {
                crate::ipc::file_mode::OpenProblemReason::ObsidianFolder => {
                    crate::ipc::error::PathViolation::ObsidianFolder
                }
                _ => crate::ipc::error::PathViolation::InvalidName,
            },
        })?;
    if let Some(v) = vault {
        if in_vault_target(v, &target.real) {
            return Err(IpcError::InvalidPath {
                path: target.display.0,
                violation: crate::ipc::error::PathViolation::OutsideVault,
            });
        }
    }
    let path = target.display.clone();
    fm.register(target, None, shell);
    Ok(Some(path))
}

/// 新しく作る（まだ無いかもしれない）パスが、今の Vault の中のノートになるか
fn in_vault_target(vault: &Vault, real: &std::path::Path) -> bool {
    let (Some(parent), Some(name)) = (real.parent(), real.file_name().and_then(|n| n.to_str()))
    else {
        return false;
    };
    let Ok(resolved) = vault.resolve_absolute(&parent.join(name), crate::vault::PathUse::Access)
    else {
        return false;
    };
    !resolved.rel.0.is_empty() && !crate::vault::is_excluded_rel(&resolved.rel.0)
}

#[tauri::command]
pub fn close_file(
    window: tauri::WebviewWindow,
    args: FilePathArgs,
    file_mode: tauri::State<'_, FileMode>,
) -> Result<(), IpcError> {
    require_label(&window, FILE_WINDOW_LABEL)?;
    if file_mode.unregister(&args.path) {
        Ok(())
    } else {
        Err(not_opened(&args.path))
    }
}

#[tauri::command]
pub async fn save_file_attachment(
    window: tauri::WebviewWindow,
    request: tauri::ipc::Request<'_>,
    file_mode: tauri::State<'_, FileMode>,
) -> Result<SavedFileAttachment, IpcError> {
    require_label(&window, FILE_WINDOW_LABEL)?;
    let header = |name: &str| request.headers().get(name).map(|v| v.as_bytes());
    let file_name =
        crate::attach::attachment_args(header(crate::attach::FILE_NAME_HEADER))?.file_name;
    let from = crate::attach::attachment_args(header(FROM_HEADER))?.file_name;
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.clone(),
        tauri::ipc::InvokeBody::Json(_) => {
            return Err(IpcError::Internal {
                message: "save_file_attachment の本体はバイト列で送る（IPC 契約 2 章）".into(),
            })
        }
    };
    let fm = FileMode::clone(&file_mode);
    blocking(move || save_file_attachment_in(&fm, &FilePath(from), &file_name, &bytes)).await
}

/// `save_file_attachment` の本体（画像だけ。保存先はファイルの親フォルダ。設計書 12.6.4・10 章）
pub fn save_file_attachment_in(
    fm: &FileMode,
    from: &FilePath,
    file_name: &str,
    bytes: &[u8],
) -> Result<SavedFileAttachment, IpcError> {
    let (scope, ..) = fm.get(from).ok_or_else(|| not_opened(from))?;
    // 保存する名前（先頭の空白・`~$` を取り除いた後）の拡張子で、画像だけを許す
    let stripped = crate::vault::strip_unsyncable_prefix(file_name);
    if !crate::asset::is_image_name(stripped) {
        return Err(IpcError::InvalidPath {
            path: file_name.to_string(),
            violation: crate::ipc::error::PathViolation::NotOpenedFile,
        });
    }
    let plan = crate::attach::plan_folder(&scope, "")?;
    let saved = crate::attach::save_attachment_in(&scope, &plan, file_name, bytes)?;
    Ok(SavedFileAttachment { name: saved.path.0 })
}

#[tauri::command]
pub async fn open_file_link(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    args: FileLinkArgs,
    file_mode: tauri::State<'_, FileMode>,
    current: tauri::State<'_, CurrentVault>,
) -> Result<FileLinkOutcome, IpcError> {
    require_label(&window, FILE_WINDOW_LABEL)?;
    let fm = FileMode::clone(&file_mode);
    let vault = current_vault(&current);
    let shell = TauriShell(app);
    blocking(move || {
        open_file_link_in(
            &fm,
            &args,
            vault.as_ref(),
            &shell,
            &crate::fs_ops::shell::open_file,
        )
    })
    .await
}

fn link_outcome(failure: LinkFailure) -> Result<FileLinkOutcome, IpcError> {
    match failure {
        LinkFailure::NotFound => Ok(FileLinkOutcome::NotFound),
        LinkFailure::Unsupported(reason) => Ok(FileLinkOutcome::Unsupported { reason }),
        LinkFailure::Io(message) => Err(IpcError::Io {
            path: None,
            message,
        }),
    }
}

/// `open_file_link` の本体（設計書 12.6.5・12.6.14）
pub fn open_file_link_in(
    fm: &FileMode,
    args: &FileLinkArgs,
    vault: Option<&Arc<Vault>>,
    shell: &dyn WindowShell,
    open: &dyn Fn(&std::path::Path) -> std::io::Result<()>,
) -> Result<FileLinkOutcome, IpcError> {
    let (scope, _, real, _) = fm.get(&args.from).ok_or_else(|| not_opened(&args.from))?;
    let base = real.parent().ok_or_else(|| not_opened(&args.from))?;
    let resolved = match link::resolve(base, &args.target, true) {
        Ok(r) => r,
        Err(f) => return link_outcome(f),
    };
    let name = resolved
        .path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default()
        .to_string();
    if check::is_md_name(&name) {
        let Some(display) = check::display_of(&resolved.path) else {
            return Ok(FileLinkOutcome::Unsupported {
                reason: LinkUnsupportedReason::Absolute,
            });
        };
        return match fm.route_one(&display, resolved.heading.clone(), vault, shell) {
            Ok(Routed::FileMode(path)) => Ok(FileLinkOutcome::OpenedInFileMode {
                path,
                heading: resolved.heading,
            }),
            Ok(Routed::Vault) => Ok(FileLinkOutcome::OpenedInVault),
            Err(crate::ipc::file_mode::OpenProblemReason::NotFound) => {
                Ok(FileLinkOutcome::NotFound)
            }
            Err(crate::ipc::file_mode::OpenProblemReason::ObsidianFolder) => {
                Ok(FileLinkOutcome::Unsupported {
                    reason: LinkUnsupportedReason::ObsidianFolder,
                })
            }
            Err(_) => Ok(FileLinkOutcome::Unsupported {
                reason: LinkUnsupportedReason::WrongKind,
            }),
        };
    }
    // 添付：範囲（リンク元のフォルダとその下）だけ
    if !resolved.within_scope {
        return Ok(FileLinkOutcome::Unsupported {
            reason: LinkUnsupportedReason::Outside,
        });
    }
    let rel = scope_rel(&scope, &resolved.path).ok_or(IpcError::Internal {
        message: "範囲の中のパスを求められない".into(),
    })?;
    match crate::attach::open_attachment_in(&scope, &rel, open) {
        Ok(OpenAttachmentOutcome::Opened) => Ok(FileLinkOutcome::AttachmentOpened),
        Ok(OpenAttachmentOutcome::UnsupportedType { extension }) => {
            Ok(FileLinkOutcome::AttachmentUnsupportedType { extension })
        }
        Err(IpcError::NotFound { .. }) => Ok(FileLinkOutcome::NotFound),
        Err(IpcError::InvalidPath { .. }) => Ok(FileLinkOutcome::Unsupported {
            reason: LinkUnsupportedReason::Outside,
        }),
        Err(e) => Err(e),
    }
}

/// 範囲の最上位からの相対パス
fn scope_rel(scope: &Vault, path: &std::path::Path) -> Option<VaultPath> {
    let (_, root_parts) = link::split_root(scope.root()).ok()?;
    let (_, parts) = link::split_root(path).ok()?;
    if parts.len() <= root_parts.len() {
        return None;
    }
    Some(VaultPath(parts[root_parts.len()..].join("/")))
}

#[tauri::command]
pub async fn resolve_file_image(
    window: tauri::WebviewWindow,
    args: FileLinkArgs,
    file_mode: tauri::State<'_, FileMode>,
) -> Result<FileImageResolution, IpcError> {
    require_label(&window, FILE_WINDOW_LABEL)?;
    let fm = FileMode::clone(&file_mode);
    blocking(move || resolve_file_image_in(&fm, &args)).await
}

/// `resolve_file_image` の本体（範囲の中の画像だけ。設計書 12.6.5）
pub fn resolve_file_image_in(
    fm: &FileMode,
    args: &FileLinkArgs,
) -> Result<FileImageResolution, IpcError> {
    let (_, _, real, _) = fm.get(&args.from).ok_or_else(|| not_opened(&args.from))?;
    let base = real.parent().ok_or_else(|| not_opened(&args.from))?;
    let resolved = match link::resolve(base, &args.target, false) {
        Ok(r) => r,
        Err(LinkFailure::NotFound) => return Ok(FileImageResolution::NotFound),
        Err(LinkFailure::Io(message)) => {
            return Err(IpcError::Io {
                path: None,
                message,
            })
        }
        Err(LinkFailure::Unsupported(_)) => return Ok(FileImageResolution::Outside),
    };
    let name = resolved
        .path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default();
    if !resolved.within_scope || !crate::asset::is_image_name(name) || !resolved.path.is_file() {
        return Ok(FileImageResolution::Outside);
    }
    match check::display_of(&resolved.path) {
        Some(display) => Ok(FileImageResolution::Found {
            path: FilePath(display),
        }),
        None => Ok(FileImageResolution::Outside),
    }
}

#[tauri::command]
pub async fn reveal_file_attachment(
    window: tauri::WebviewWindow,
    args: FileLinkArgs,
    file_mode: tauri::State<'_, FileMode>,
) -> Result<(), IpcError> {
    require_label(&window, FILE_WINDOW_LABEL)?;
    let fm = FileMode::clone(&file_mode);
    blocking(move || reveal_file_attachment_in(&fm, &args, &crate::fs_ops::shell::reveal)).await
}

/// `reveal_file_attachment` の本体（`open_file_link` の添付と同じ解決と範囲）
pub fn reveal_file_attachment_in(
    fm: &FileMode,
    args: &FileLinkArgs,
    reveal: &dyn Fn(&std::path::Path) -> std::io::Result<()>,
) -> Result<(), IpcError> {
    let (scope, _, real, _) = fm.get(&args.from).ok_or_else(|| not_opened(&args.from))?;
    let base = real.parent().ok_or_else(|| not_opened(&args.from))?;
    let resolved = link::resolve(base, &args.target, false).map_err(|f| match f {
        LinkFailure::NotFound => IpcError::NotFound {
            path: VaultPath(args.target.clone()),
        },
        _ => not_opened(&args.from),
    })?;
    if !resolved.within_scope {
        return Err(not_opened(&args.from));
    }
    let rel = scope_rel(&scope, &resolved.path).ok_or_else(|| not_opened(&args.from))?;
    crate::fs_ops::entries::reveal_in(&scope, &rel, reveal)
}

/// Vault のウィンドウを作りうるので非同期のコマンドにし、別のスレッドで行う（同期のコマンドからウィンドウを作ると
/// Windows の WebView2 でデッドロックする。tauri の WebviewWindowBuilder の説明）
#[tauri::command]
pub async fn open_file_folder_as_vault(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    args: FilePathArgs,
    file_mode: tauri::State<'_, FileMode>,
) -> Result<(), IpcError> {
    require_label(&window, FILE_WINDOW_LABEL)?;
    let fm = FileMode::clone(&file_mode);
    blocking(move || fm.open_folder_as_vault(&args.path, &TauriShell(app))).await
}

#[tauri::command]
pub async fn hand_over_file_to_vault(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    args: FilePathArgs,
    file_mode: tauri::State<'_, FileMode>,
    current: tauri::State<'_, CurrentVault>,
) -> Result<HandOverStarted, IpcError> {
    require_label(&window, FILE_WINDOW_LABEL)?;
    let vault = current_vault(&current);
    let fm = FileMode::clone(&file_mode);
    let id = blocking(move || fm.hand_over(&args.path, vault.as_ref(), &TauriShell(app))).await?;
    Ok(HandOverStarted { id })
}

#[tauri::command]
pub async fn pick_files_to_open(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    args: PickFromArgs,
    file_mode: tauri::State<'_, FileMode>,
    current: tauri::State<'_, CurrentVault>,
) -> Result<PickFilesOutcome, IpcError> {
    require_label(&window, FILE_WINDOW_LABEL)?;
    let fm = FileMode::clone(&file_mode);
    let vault = current_vault(&current);
    let owner = owner_handle(&window);
    let shell = TauriShell(app);
    blocking(move || {
        pick_files_to_open_in(&fm, &args, vault.as_ref(), &NativeDialogs, owner, &shell)
    })
    .await
}

/// `pick_files_to_open` の本体（設計書 12.6.13）
pub fn pick_files_to_open_in(
    fm: &FileMode,
    args: &PickFromArgs,
    vault: Option<&Arc<Vault>>,
    dialogs: &dyn Dialogs,
    owner: Option<isize>,
    shell: &dyn WindowShell,
) -> Result<PickFilesOutcome, IpcError> {
    let folder = args
        .from
        .as_ref()
        .and_then(|from| fm.get(from))
        .and_then(|(_, _, real, _)| real.parent().map(std::path::Path::to_path_buf));
    let Some(paths) = dialogs.pick_open(owner, folder.as_deref())? else {
        return Ok(PickFilesOutcome::Cancelled);
    };
    let (_, problems): (Vec<_>, Vec<OpenProblem>) = fm.route(&paths, vault, shell);
    Ok(PickFilesOutcome::Done { problems })
}

#[tauri::command]
pub async fn create_new_file(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    args: PickFromArgs,
    file_mode: tauri::State<'_, FileMode>,
    current: tauri::State<'_, CurrentVault>,
) -> Result<CreateNewFileOutcome, IpcError> {
    require_label(&window, FILE_WINDOW_LABEL)?;
    let fm = FileMode::clone(&file_mode);
    let vault = current_vault(&current);
    let owner = owner_handle(&window);
    let shell = TauriShell(app);
    blocking(move || create_new_file_in(&fm, &args, vault.as_ref(), &NativeDialogs, owner, &shell))
        .await
}

/// `create_new_file` の本体（設計書 12.6.13）
pub fn create_new_file_in(
    fm: &FileMode,
    args: &PickFromArgs,
    vault: Option<&Arc<Vault>>,
    dialogs: &dyn Dialogs,
    owner: Option<isize>,
    shell: &dyn WindowShell,
) -> Result<CreateNewFileOutcome, IpcError> {
    let folder = args
        .from
        .as_ref()
        .and_then(|from| fm.get(from))
        .and_then(|(_, _, real, _)| real.parent().map(std::path::Path::to_path_buf));
    let Some(chosen) = dialogs.pick_save(owner, folder.as_deref(), "無題.md")? else {
        return Ok(CreateNewFileOutcome::Cancelled);
    };
    let invalid = |violation| IpcError::InvalidPath {
        path: chosen.clone(),
        violation,
    };
    let target = check::check_new_target(&chosen, true).map_err(|reason| match reason {
        crate::ipc::file_mode::OpenProblemReason::ObsidianFolder => {
            invalid(crate::ipc::error::PathViolation::ObsidianFolder)
        }
        crate::ipc::file_mode::OpenProblemReason::NotFound => IpcError::NotFound {
            path: VaultPath(chosen.clone()),
        },
        _ => invalid(crate::ipc::error::PathViolation::InvalidName),
    })?;
    // そのパスをファイルモードのタブが持っていれば作らない（外部で削除されたタブを含む）
    if fm.focus_registered(&target.display, shell) {
        return Ok(CreateNewFileOutcome::AlreadyOpen);
    }
    if target.real.exists() {
        return Err(IpcError::AlreadyExists {
            path: VaultPath(target.display.0),
        });
    }
    // 今の Vault の中なら作らずに、Vault のウィンドウに作成を頼む
    if let Some(v) = vault {
        if in_vault_target(v, &target.real) {
            if let Ok(resolved) = v.resolve_absolute(&target.real, crate::vault::PathUse::Access) {
                fm.delegate_create(v, resolved.rel, shell);
                return Ok(CreateNewFileOutcome::DelegatedToVault);
            }
        }
    }
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target.real)
    {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            return Err(IpcError::AlreadyExists {
                path: VaultPath(target.display.0),
            })
        }
        Err(err) => return Err(crate::vault::io_error(&target.display.0, &err)),
    }
    let opened = check::check_openable(&target.display.0).map_err(|_| IpcError::Io {
        path: Some(target.display.0.clone()),
        message: "作ったファイルを開けない".into(),
    })?;
    let path = opened.display.clone();
    match fm.route_openable(opened, None, None, None, shell) {
        Routed::FileMode(p) => Ok(CreateNewFileOutcome::OpenedInFileMode { path: p }),
        Routed::Vault => Ok(CreateNewFileOutcome::OpenedInFileMode { path }),
    }
}

#[tauri::command]
pub fn get_file_mode_state(
    window: tauri::WebviewWindow,
    config: tauri::State<'_, crate::config::ConfigStore>,
) -> Result<FileModeState, IpcError> {
    require_label(&window, FILE_WINDOW_LABEL)?;
    Ok(config.file_mode_state())
}

#[tauri::command]
pub fn set_file_mode_state(
    window: tauri::WebviewWindow,
    args: SetFileModeStateArgs,
    config: tauri::State<'_, crate::config::ConfigStore>,
) -> Result<(), IpcError> {
    require_label(&window, FILE_WINDOW_LABEL)?;
    config.save_file_mode_state(args.state)
}

// ───────────── main のコマンド ─────────────

#[tauri::command]
pub fn take_vault_window_requests(
    window: tauri::WebviewWindow,
    file_mode: tauri::State<'_, FileMode>,
) -> Result<Vec<VaultWindowRequest>, IpcError> {
    require_label(&window, MAIN_WINDOW_LABEL)?;
    Ok(file_mode.take_vault_requests())
}

#[tauri::command]
pub fn report_vault_window_request(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    args: ReportVaultWindowRequestArgs,
    file_mode: tauri::State<'_, FileMode>,
    current: tauri::State<'_, CurrentVault>,
) -> Result<(), IpcError> {
    require_label(&window, MAIN_WINDOW_LABEL)?;
    let vault = current_vault(&current);
    file_mode.report(args.id, args.outcome, vault.as_ref(), &TauriShell(app));
    Ok(())
}

#[tauri::command]
pub fn focus_if_open_in_file_mode(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    args: FocusIfOpenArgs,
    file_mode: tauri::State<'_, FileMode>,
    current: tauri::State<'_, CurrentVault>,
) -> Result<bool, IpcError> {
    require_label(&window, MAIN_WINDOW_LABEL)?;
    let Some(vault) = current_vault(&current) else {
        return Ok(false);
    };
    Ok(file_mode.focus_if_open(&vault, &args.path, args.focus, &TauriShell(app)))
}
