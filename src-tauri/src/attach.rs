//! 添付ファイルの保存・既定のアプリで開く・外部 URL を開く（実装計画 C4、設計書 6.1 (3)・6.2・10 章、要求 A-02〜A-05・L-06）
//!
//! # `save_attachment`（A-02、A-03）
//!
//! - 呼び出しの形は IPC 契約 2 章の例外：本体はバイト列のまま、元のファイル名はヘッダー `x-ew-file-name`
//!   （`encodeURIComponent` したもの）で受け取る。
//! - 保存先は設定の `attachmentFolder`。全体の設定なので、使うたびに字面の検証と開いている Vault での
//!   パス検証（`PathUse::Access`）を通す（C1 の申し送り）。通らなければ `invalidSettings`。無ければ作る。
//! - ファイル名は 1 つの名前であること（区切り `/`・`\` を含まない、A1 と同じ名前の規則）。通らなければ
//!   `invalidPath`（`invalidName`）。
//! - 同名があれば ` 1`、` 2` と連番を付ける（`image.png` → `image 1.png`。拡張子は最後の `.` から）。
//!   候補の名前に `.md` を付けたファイル（`image.png.md`。大文字・小文字は区別しない）がある場合も重なりとして
//!   次の番号を使う（リンク解決が `.md` を先に探すため。D6 の申し送り）。
//!   `.md` で終わらない名前は、番号・拡張子を含めて 252 単位以内にする（`.md` を付けた名前が 255 単位を
//!   超えると、リンク解決がその添付名も探さないため。元の名前が長ければ番号が無くても切り詰める）。
//!   名前が 255（UTF-16 単位）を超えるなら、拡張子を残して前の部分を切り詰める。
//! - 書き方は設計書 8.3 の「新しいファイルを作るとき」：添付フォルダに一時ファイル `.<名前>.<乱数>.tmp` を
//!   `CREATE_NEW` で作って書き、ディスクへ書き出してから、保存する名前へ上書きせずに移す。移す先が既にあれば
//!   （同時に作られた場合も）次の番号を試す。書きかけのファイルが添付の名前で見えることはない。
//! - 検証の後の差し替え（設計書 6.2）への対策：一時ファイルは削除・書き込みを共有しないハンドルで作って持ち、
//!   書き込み・名前変更・後始末をすべてそのハンドルで行う（`handle`）。作った直後と名前を変えた後に、ハンドルが
//!   指す実体が検証した添付フォルダの中にあることを確かめ、違えば（作る直前に Vault の外へ差し替えられた）
//!   中身を書く前に自分の一時ファイルだけを消して `invalidSettings` にする。ハンドルを持つ間は、添付フォルダと
//!   その祖先の名前を変えられない。
//! - 一時ファイルの名前が既にあれば（ほかの処理のもの）触らずに別の乱数で作り直す（[`TEMP_ATTEMPTS`] 回まで）。
//!   作れなかったときは何も消さない。作った後の失敗では、自分の一時ファイルだけをハンドルで消す。
//!
//! # `open_attachment`（A-05、設計書 10 章）
//!
//! - パス検証（`PathUse::Access`）を通す。`:`（代替データストリーム）・末尾の `.` や空白・予約名は A1 の検証で
//!   `invalidPath` になる。
//! - ファイルでなければ（フォルダ）開かない。
//! - 拡張子の許可リスト [`OPENABLE_EXTENSIONS`] と **完全一致**（ASCII の大文字・小文字だけ区別しない）した
//!   ものだけを開く。判定はファイルシステム上の名前で行う：要求されたパスの名前（リンクならリンクそのもの）と、
//!   リンクを辿った実体の名前の **両方**が許可リストに当たり、実体の名前が A1 の名前の規則を満たすこと。
//!   開くのは実体のパス（`.pdf` という名前のリンクで `.exe` を開かせない）。
//! - 検証の後の差し替え（設計書 6.2）への対策：対象を削除・名前変更を共有しないハンドルで開いたまま、
//!   ハンドルが指す実体のパス（`GetFinalPathNameByHandleW`）を Vault の検証にかけ直し、ファイルであることと
//!   拡張子を確かめる。ハンドルは Shell への引き渡しが終わるまで持つ（持つ間は対象の削除・名前変更と、
//!   祖先の名前変更ができない）。
//! - Shell には `\\?\` を外した通常のパスを渡す。外すと意味が変わるパス（Vault のルートや祖先を含むどこかの
//!   要素が、末尾の `.`・空白や予約名など拡張パスでないと表せない名前）は渡さず `invalidPath`（`invalidName`）。
//!   さらに、渡すパスを通常のパスとして開き直し、持っているハンドルと同じファイルであることを確かめる。
//! - 開くのは差し替えられる `open`（製品は `shell::open_file`。`ShellExecuteExW` の `open`）。
//!
//! # `open_external`（L-06、設計書 6.1 (3)）
//!
//! - `url` クレート（WHATWG URL の規則。ブラウザと同じ解析）で解析し、スキームが `http`・`https` のときだけ、
//!   **正規化した URL の文字列**（空白・`"` などは百分率符号化される）を既定のブラウザに渡す。
//!   解析できない・それ以外のスキーム（`javascript:`・`file:`・`data:`・`ms-settings:` など）は `forbiddenUrl`。
//! - 資格情報付きの URL（`https://user:pass@host/`）は、設計書がスキームだけで判定すると定めているので拒否しない
//!   （画面のモックも同じ）。
//! - 開くのは差し替えられる `open`（製品は `shell::open_url`）。
//!
//! # 監視との連携（A4、設計書 8.5）
//!
//! `save_attachment` は、書き込む前に監視へ「添付フォルダ（作る場合は作る一番上のフォルダ）の配下を書き換える」と
//! 知らせ、保存できたら作ったフォルダとファイルの `vault-changed`（`created`・`origin: "app"`）と、書いた時点の
//! 指紋を [`Operation::app_changes`] で渡す（A2 の `create_note_watched`、A3 の `create_folder_watched` と同じ書き方）。
//! 索引と画面への反映は B4 の仕組み（`Operation::app_changes` から `index::sync`）に任せる。

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use crate::config::{normalize_attachment_folder, ConfigStore};
use crate::fs_ops::{
    blocking, is_note_name, random_token, saved_fingerprint, sha256_hex, temp_names,
    truncate_utf16, utf16_len,
};
use crate::index::resolve::ends_with_md;
use crate::ipc::commands::{OpenAttachmentOutcome, OpenExternalArgs, PathArgs, SaveAttachmentArgs};
use crate::ipc::error::PathViolation;
use crate::ipc::events::{ChangeOrigin, VaultChange};
use crate::ipc::types::{EntryKind, Fingerprint, VaultPath};
use crate::ipc::IpcError;
use crate::vault::{
    check_relative, io_error, times_in, CurrentVault, PathUse, ResolvedPath, Vault, MAX_NAME_UTF16,
};
use crate::watcher::{Operation, Watchers};

/// 既定のアプリで開いてよい拡張子（設計書 10 章。小文字・`.` なし）。設定では変えられない
pub const OPENABLE_EXTENSIONS: &[&str] = &[
    // 文書
    "pdf", "txt", "csv", "docx", "xlsx", "pptx", //
    // 画像・音声・動画
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "mp3", "wav", "mp4",
];

/// `save_attachment` の元のファイル名を載せるヘッダー（IPC 契約 2 章）
pub const FILE_NAME_HEADER: &str = "x-ew-file-name";

/// 連番を試す上限（これを超えたら `io` エラー）
const MAX_SEQUENCE: u32 = 10_000;

/// 一時ファイルの名前が既にあったときに、別の乱数で作り直す回数の上限
const TEMP_ATTEMPTS: usize = 16;

// ───────────── コマンド ─────────────

/// `save_attachment`（docs/contracts/ipc.md。本体はバイト列のまま、ファイル名はヘッダーで受け取る）
#[tauri::command]
pub async fn save_attachment(
    request: tauri::ipc::Request<'_>,
    current: tauri::State<'_, CurrentVault>,
    watchers: tauri::State<'_, Watchers>,
    config: tauri::State<'_, ConfigStore>,
) -> Result<VaultPath, IpcError> {
    let args = attachment_args(
        request
            .headers()
            .get(FILE_NAME_HEADER)
            .map(|v| v.as_bytes()),
    )?;
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.clone(),
        tauri::ipc::InvokeBody::Json(_) => {
            return Err(internal(
                "save_attachment の本体はバイト列で送る（IPC 契約 2 章）",
            ))
        }
    };
    let vault = current.get()?;
    let folder = config.settings().attachment_folder;
    let watchers = Watchers::clone_handle(&watchers);
    blocking(move || {
        let plan = plan_folder(&vault, &folder)?;
        let op = watchers.begin(&vault, std::slice::from_ref(&plan.watch));
        save_attachment_watched(&vault, &plan, &args.file_name, &bytes, op)
    })
    .await
}

/// `open_attachment`（docs/contracts/ipc.md）
#[tauri::command]
pub async fn open_attachment(
    args: PathArgs,
    current: tauri::State<'_, CurrentVault>,
) -> Result<OpenAttachmentOutcome, IpcError> {
    let vault = current.get()?;
    blocking(move || open_attachment_in(&vault, &args.path, &crate::fs_ops::shell::open_file)).await
}

/// `open_external`（docs/contracts/ipc.md）。Vault を開いていなくても使える
#[tauri::command]
pub async fn open_external(args: OpenExternalArgs) -> Result<(), IpcError> {
    blocking(move || open_external_with(&args.url, &crate::fs_ops::shell::open_url)).await
}

fn internal(message: &str) -> IpcError {
    IpcError::Internal {
        message: message.into(),
    }
}

// ───────────── save_attachment ─────────────

/// ヘッダーの値（`encodeURIComponent` したファイル名）から引数を作る。無い・復号できないのは画面の不具合（`internal`）
pub fn attachment_args(header: Option<&[u8]>) -> Result<SaveAttachmentArgs, IpcError> {
    let raw = header.ok_or_else(|| internal("x-ew-file-name ヘッダーが無い"))?;
    let file_name =
        percent_decode(raw).ok_or_else(|| internal("x-ew-file-name ヘッダーを復号できない"))?;
    Ok(SaveAttachmentArgs { file_name })
}

/// `%XX` を復号して UTF-8 の文字列にする（`+` は空白にしない。`encodeURIComponent` の逆）
fn percent_decode(raw: &[u8]) -> Option<String> {
    fn hex(b: u8) -> Option<u8> {
        char::from(b)
            .to_digit(16)
            .and_then(|d| u8::try_from(d).ok())
    }
    let mut out = Vec::with_capacity(raw.len());
    let mut i = 0;
    while i < raw.len() {
        if raw[i] == b'%' {
            let hi = hex(*raw.get(i + 1)?)?;
            let lo = hex(*raw.get(i + 2)?)?;
            out.push(hi << 4 | lo);
            i += 3;
        } else {
            out.push(raw[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// 添付フォルダの検証結果と、監視に知らせるパス
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FolderPlan {
    /// 正規化した添付フォルダの要素の並び（空なら Vault の最上位）
    parts: Vec<String>,
    /// 監視に「この配下を書き換える」と知らせるパス：無いフォルダを作るなら、作る一番上のフォルダ。
    /// あれば添付フォルダそのもの
    pub watch: VaultPath,
}

/// 添付フォルダの設定値を検証する（字面と、開いている Vault での検証。設計書 6.2）。通らなければ `invalidSettings`
pub fn plan_folder(vault: &Vault, setting: &str) -> Result<FolderPlan, IpcError> {
    let invalid = |reason: String| IpcError::InvalidSettings {
        message: format!("attachmentFolder: {reason}（{setting}）"),
    };
    let normalized = normalize_attachment_folder(setting).map_err(|v| invalid(format!("{v:?}")))?;
    let parts: Vec<String> = if normalized.is_empty() {
        Vec::new()
    } else {
        normalized.split('/').map(str::to_string).collect()
    };
    // 上から順に確かめ、最初に無いフォルダを監視の対象にする（その配下はすべて作るもの）
    let mut watch = None;
    for depth in 0..=parts.len() {
        let prefix = VaultPath(parts[..depth].join("/"));
        let resolved = match vault.resolve(&prefix, PathUse::Access) {
            Ok(resolved) => resolved,
            Err(IpcError::InvalidPath { violation, .. }) => {
                return Err(invalid(format!("{violation:?}")))
            }
            Err(err) => return Err(err),
        };
        if !resolved.exists {
            watch = Some(resolved.rel);
            break;
        }
        if !resolved.real.is_dir() {
            return Err(invalid("フォルダでないものがある".into()));
        }
        if depth == parts.len() {
            watch = Some(resolved.rel);
        }
    }
    let watch = watch.ok_or_else(|| internal("添付フォルダを決められない"))?;
    Ok(FolderPlan { parts, watch })
}

/// 保存の結果
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SavedAttachment {
    /// 保存したファイル
    pub path: VaultPath,
    /// 新しく作ったフォルダ（上から順）
    pub created_folders: Vec<VaultPath>,
    /// 書いた時点の指紋（監視に渡す。fs_ops の `saved_fingerprint` と同じ考え方）
    pub fingerprint: Fingerprint,
}

/// 保存し、保存できたら `vault-changed`（`created`・`origin: "app"`）を監視から送る。
/// 索引の更新も、知らせた変更から行われる（B4。監視を始められなかった Vault でも `Watchers::begin` は操作を返す）
pub(crate) fn save_attachment_watched(
    vault: &Vault,
    plan: &FolderPlan,
    file_name: &str,
    bytes: &[u8],
    op: Option<Operation>,
) -> Result<VaultPath, IpcError> {
    let saved = save_attachment_in(vault, plan, file_name, bytes)?;
    if let Some(op) = op {
        let mut changes: Vec<VaultChange> = saved
            .created_folders
            .iter()
            .map(|folder| VaultChange::Created {
                path: folder.clone(),
                kind: EntryKind::Folder,
                origin: ChangeOrigin::App,
                modified: None,
                created: None,
            })
            .collect();
        let (modified, created) = times_in(vault, &saved.path);
        changes.push(VaultChange::Created {
            modified,
            created,
            path: saved.path.clone(),
            kind: if is_note_name(&saved.path.0) {
                EntryKind::Note
            } else {
                EntryKind::File
            },
            origin: ChangeOrigin::App,
        });
        op.app_changes(changes, vec![(saved.path.clone(), saved.fingerprint)]);
    }
    Ok(saved.path)
}

/// 添付ファイルを保存する（無いフォルダは作る。同名があれば連番。上書きしない）
pub fn save_attachment_in(
    vault: &Vault,
    plan: &FolderPlan,
    file_name: &str,
    bytes: &[u8],
) -> Result<SavedAttachment, IpcError> {
    save_attachment_with(vault, plan, file_name, bytes, &|_, _| Ok(()))
}

/// [`save_attachment_in`] の本体（`hook` は各段階の直前に呼ぶ。テスト用）
pub(crate) fn save_attachment_with(
    vault: &Vault,
    plan: &FolderPlan,
    file_name: &str,
    bytes: &[u8],
    hook: SaveHook<'_>,
) -> Result<SavedAttachment, IpcError> {
    // 元の名前の先頭の空白・`~$` は取り除いて保存する（OneDrive が同期できない・同期しない名前。設計書 6.4。O1）。
    // 拒むときの path は、受け取った元の名前のまま返す
    let received = file_name;
    let file_name = crate::vault::strip_unsyncable_prefix(file_name);
    check_file_name(file_name)?;
    // 取り除いた後も OneDrive・SharePoint で使えない名前（`desktop.ini`・`_vti_` を含む名前など）なら保存しない
    // （設計書 6.4）。連番は拡張子の前に付くので、これらの規則には影響しない
    crate::vault::check_new_name(file_name).map_err(|violation| IpcError::InvalidPath {
        path: received.to_string(),
        violation,
    })?;
    let created_folders = ensure_folder(vault, &plan.parts)?;
    // 作った後でもう一度検証し、実体のパスを得る（作る間にリンクへ差し替えられていないこと）
    let folder = vault
        .resolve(&VaultPath(plan.parts.join("/")), PathUse::Access)
        .map_err(|err| match err {
            IpcError::InvalidPath { violation, .. } => IpcError::InvalidSettings {
                message: format!("attachmentFolder: {violation:?}"),
            },
            other => other,
        })?;
    if !folder.real.is_dir() {
        return Err(IpcError::InvalidSettings {
            message: "attachmentFolder: フォルダでないものがある".into(),
        });
    }

    let (tmp, tmp_path) = create_temp(&folder.real, &folder.rel, file_name, hook)?;
    // ここから先の失敗では、自分が作った一時ファイルだけを、持っているハンドルで消す（パスでは消さない）
    let result = fill_and_place(vault, &folder, file_name, bytes, &tmp, &tmp_path, hook);
    if result.is_err() {
        let _ = handle::delete_on_close(&tmp);
    }
    drop(tmp);
    let (path, real) = result?;
    let ours = Fingerprint {
        modified: String::new(),
        size: bytes.len() as u64,
        sha256: sha256_hex(bytes),
    };
    Ok(SavedAttachment {
        path,
        created_folders,
        fingerprint: saved_fingerprint(&real, &ours),
    })
}

/// 保存の途中の段階（テストで、その段階の直前に差し替え・失敗を起こすのに使う）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SaveStep {
    /// 一時ファイルを作る（パスは一時ファイル）
    Create,
    /// 一時ファイルに書く
    Write,
    /// ディスクへ書き出す
    Flush,
    /// 保存する名前へ変える（パスは変えた後の名前）
    Rename,
}

/// 各段階の直前に呼ぶ処理（製品は何もしない）。`Err` を返すと、その段階が失敗したものとして扱う
pub(crate) type SaveHook<'a> = &'a dyn Fn(SaveStep, &Path) -> io::Result<()>;

/// 一時ファイル `.<名前>.<乱数>.tmp` を `CREATE_NEW` で作り、ハンドルとパスを返す。
/// 同名が既にあれば（ほかの処理のもの）触らずに別の乱数で作り直す。ほかの失敗はそのまま返す（何も消さない）
fn create_temp(
    folder: &Path,
    folder_rel: &VaultPath,
    file_name: &str,
    hook: SaveHook<'_>,
) -> Result<(fs::File, PathBuf), IpcError> {
    for _ in 0..TEMP_ATTEMPTS {
        let (tmp_name, _) = temp_names(file_name, &random_token());
        let tmp = folder.join(tmp_name);
        let created = hook(SaveStep::Create, &tmp).and_then(|()| handle::create_pinned(&tmp));
        match created {
            Ok(file) => return Ok((file, tmp)),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(io_error(&folder_rel.0, &err)),
        }
    }
    Err(IpcError::Io {
        path: Some(folder_rel.0.clone()),
        message: "一時ファイルの名前が重なり続けた".into(),
    })
}

/// 添付フォルダが保存の途中で差し替えられた（作ったファイルが検証した添付フォルダに無い）
fn folder_moved() -> IpcError {
    IpcError::InvalidSettings {
        message: "attachmentFolder: 保存の途中で添付フォルダが差し替えられた".into(),
    }
}

/// 作った一時ファイル（ハンドル `tmp`）に書き、空いている名前（`name`、` 1`、` 2`…）へ上書きせずに変える。
/// 作った直後と名前を変えた後に、ハンドルが指す実体が検証した添付フォルダの中にあることを確かめる。
/// 返すのは保存した `VaultPath` と実体のパス
fn fill_and_place(
    vault: &Vault,
    folder: &ResolvedPath,
    file_name: &str,
    bytes: &[u8],
    tmp: &fs::File,
    tmp_path: &Path,
    hook: SaveHook<'_>,
) -> Result<(VaultPath, PathBuf), IpcError> {
    let io_err = |err: io::Error| io_error(&folder.rel.0, &err);
    // 作った一時ファイルが、検証した添付フォルダの中にあること（作る直前の差し替えで Vault の外に作られていれば、
    // 中身を書く前に消して失敗にする）
    let created = handle::final_path(tmp).map_err(io_err)?;
    if created.parent() != Some(folder.real.as_path()) {
        return Err(folder_moved());
    }
    hook(SaveStep::Write, tmp_path).map_err(io_err)?;
    (&*tmp).write_all(bytes).map_err(io_err)?;
    hook(SaveStep::Flush, tmp_path).map_err(io_err)?;
    tmp.sync_all().map_err(io_err)?;

    for n in 0..=MAX_SEQUENCE {
        let candidate = attachment_name(file_name, n);
        let rel = if folder.rel.0.is_empty() {
            VaultPath(candidate.clone())
        } else {
            VaultPath(format!("{}/{candidate}", folder.rel.0))
        };
        // 大文字・小文字だけ違う同名・リンクなども「ある」として飛ばす
        if vault.resolve(&rel, PathUse::Access)?.exists || shadowed_by_note(vault, &rel) {
            continue;
        }
        // 移す先は一時ファイルと同じフォルダ（一時ファイルを開いている間は、このフォルダと祖先を動かせない）
        let target = folder.real.join(&candidate);
        hook(SaveStep::Rename, &target).map_err(io_err)?;
        match handle::rename_no_replace(tmp, &target) {
            Ok(()) => {}
            // 確かめた後に同名が作られた：上書きせずに次の番号へ
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(io_error(&rel.0, &err)),
        }
        // 名前を変えた後の実体も、添付フォルダの中にあること
        let placed = handle::final_path(tmp).map_err(io_err)?;
        if placed != target {
            return Err(folder_moved());
        }
        let checked = vault.resolve_absolute(&placed, PathUse::Access)?;
        if checked.real != placed {
            return Err(folder_moved());
        }
        return Ok((checked.rel, placed));
    }
    Err(IpcError::Io {
        path: Some(folder.rel.0.clone()),
        message: format!("同名のファイルが多すぎて名前を決められない（{file_name}）"),
    })
}

/// 候補の名前に `.md` を付けたもの（`a.png` なら `a.png.md`）が既にあるか（大文字・小文字は区別しない）。
/// リンク解決（設計書 11.3、IPC 契約 `resolve_link`）は `.md` で終わらない名前にまず `.md` を付けて探すので、
/// あると `![[attachments/a.png]]` がそのノートを指してしまう。D6 の申し送りにより、これも重なりとして次の番号を使う。
/// 付けた名前が検証を通らなければ、そのノートは作れないので「無い」とする（候補の名前は
/// [`attachment_name`] が `.md` を付けても 255 単位以内になるようにしているので、長さでは起きない）
fn shadowed_by_note(vault: &Vault, rel: &VaultPath) -> bool {
    if ends_with_md(&rel.0) {
        return false;
    }
    let note = VaultPath(format!("{}.md", rel.0));
    matches!(vault.resolve(&note, PathUse::Access), Ok(r) if r.exists)
}

/// 元のファイル名が 1 つの名前として使えるか（A1 と同じ規則。区切りを含まない）
fn check_file_name(file_name: &str) -> Result<(), IpcError> {
    let ok = !file_name.contains(['/', '\\'])
        && matches!(check_relative(file_name).as_deref(), Ok([one]) if one == file_name);
    if ok {
        Ok(())
    } else {
        Err(IpcError::InvalidPath {
            path: file_name.to_string(),
            violation: PathViolation::InvalidName,
        })
    }
}

/// 無いフォルダを上から順に作る。作ったフォルダの `VaultPath` を返す（同時に作られていたものは含めない）。
/// 新しく作ることになるすべての要素の名前を、何かを作る前に調べる（設計書 6.4。途中の要素で拒んでも、その手前の
/// フォルダを作ってから失敗しない）。作る直前にも調べ直す
fn ensure_folder(vault: &Vault, parts: &[String]) -> Result<Vec<VaultPath>, IpcError> {
    let settings_error = |err: IpcError| match err {
        IpcError::InvalidPath { violation, .. } => IpcError::InvalidSettings {
            message: format!("attachmentFolder: {violation:?}"),
        },
        other => other,
    };
    let check_new = |name: &str| {
        crate::vault::check_new_name(name).map_err(|violation| IpcError::InvalidSettings {
            message: format!("attachmentFolder: {violation:?}"),
        })
    };
    // 副作用の前に：最初に無い要素から下は、すべて新しく作る
    for depth in 1..=parts.len() {
        let rel = VaultPath(parts[..depth].join("/"));
        let target = vault
            .resolve(&rel, PathUse::Access)
            .map_err(settings_error)?;
        if !target.exists {
            for name in &parts[depth - 1..] {
                check_new(name)?;
            }
            break;
        }
    }
    let mut created = Vec::new();
    for depth in 1..=parts.len() {
        let rel = VaultPath(parts[..depth].join("/"));
        let target = vault
            .resolve(&rel, PathUse::Access)
            .map_err(settings_error)?;
        if target.exists {
            continue;
        }
        // 作る直前にも調べ直す（調べた後に、あったフォルダが消された場合）
        check_new(&parts[depth - 1])?;
        match fs::create_dir(&target.real) {
            Ok(()) => created.push(target.rel),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists && target.real.is_dir() => {}
            Err(err) => return Err(io_error(&target.rel.0, &err)),
        }
    }
    Ok(created)
}

/// 連番を付けた名前（`n` が 0 ならそのまま）。拡張子（最後の `.` から）の前に ` n` を入れる。
/// 255（UTF-16 単位）を超えるなら、拡張子と番号を残して前の部分を切り詰める
/// （保存には上限を `.md` の分だけ小さくした [`attachment_name`] を使う。これは 255 単位の規則の確認用）
#[cfg(test)]
pub fn numbered_name(file_name: &str, n: u32) -> String {
    numbered_name_within(file_name, n, MAX_NAME_UTF16)
}

/// `.md` で終わらない添付の名前の上限（UTF-16 単位）。リンク解決（`index::resolve` の `wanted_names`）は
/// `.md` で終わらない名前に `.md` を付けた名前がパス検証を通らないと、そのままの名前も探さない。
/// 保存した添付にリンクできるように、`.md` の 3 単位を残す
pub const MAX_LINKABLE_ATTACHMENT_UTF16: usize = MAX_NAME_UTF16 - 3;

/// 保存に使う `n` 番目の候補の名前。`.md` で終わる名前は 255 単位まで、それ以外は
/// [`MAX_LINKABLE_ATTACHMENT_UTF16`] まで（番号・拡張子を含む。超えれば前の部分を切り詰める。`n` が 0 でも切る）
pub fn attachment_name(file_name: &str, n: u32) -> String {
    let name = numbered_name_within(file_name, n, MAX_NAME_UTF16);
    if ends_with_md(&name) {
        return name;
    }
    numbered_name_within(file_name, n, MAX_LINKABLE_ATTACHMENT_UTF16)
}

/// 連番を付け、`max`（UTF-16 単位）を超えるなら拡張子と番号を残して前の部分を切り詰めた名前。
/// `n` が 0 なら番号を付けない（長ければ同じく切り詰める）。切り詰めた結果が空白・`.` で終わる
/// （番号・拡張子が無い）場合は、それらも除く（A1 の名前の規則で使えないため）
fn numbered_name_within(file_name: &str, n: u32, max: usize) -> String {
    if utf16_len(file_name) <= max && n == 0 {
        return file_name.to_string();
    }
    let (stem, ext) = match file_name.rfind('.') {
        Some(i) => file_name.split_at(i),
        None => (file_name, ""),
    };
    let suffix = if n == 0 {
        String::new()
    } else {
        format!(" {n}")
    };
    let fixed = utf16_len(&suffix) + utf16_len(ext);
    if utf16_len(stem) + fixed <= max {
        return format!("{stem}{suffix}{ext}");
    }
    let tidy = |head: &str, tail: &str| -> String {
        let head = if tail.is_empty() {
            head.trim_end_matches([' ', '.'])
        } else {
            head
        };
        format!("{head}{tail}")
    };
    if fixed < max {
        let room = max - fixed;
        return tidy(truncate_utf16(stem, room), &format!("{suffix}{ext}"));
    }
    // 拡張子だけで上限に近い：拡張子も含めて前から切る
    let room = max - utf16_len(&suffix);
    tidy(truncate_utf16(file_name, room), &suffix)
}

// ───────────── open_attachment ─────────────

/// 名前の拡張子（最後の `.` より後ろ。無ければ空）
fn extension_of(name: &str) -> &str {
    name.rfind('.').map_or("", |i| &name[i + 1..])
}

/// 拡張子が許可リストにあるか（ASCII の大文字・小文字だけを区別せず、ほかは完全一致）
pub fn is_openable_extension(ext: &str) -> bool {
    OPENABLE_EXTENSIONS
        .iter()
        .any(|allowed| ext.eq_ignore_ascii_case(allowed))
}

/// ファイルの名前が開いてよいものか（許可リストの拡張子で、A1 の名前の規則を満たす）
fn is_openable_name(name: &str) -> bool {
    is_openable_extension(extension_of(name))
        && matches!(check_relative(name).as_deref(), Ok([one]) if one == name)
}

/// 検証した添付ファイルを、許可リストにあれば `open`（製品は `shell::open_file`）で開く
pub fn open_attachment_in(
    vault: &Vault,
    path: &VaultPath,
    open: &dyn Fn(&Path) -> io::Result<()>,
) -> Result<OpenAttachmentOutcome, IpcError> {
    open_attachment_with(vault, path, open, &|_| {})
}

/// [`open_attachment_in`] の本体（`before_pin` はパスの検証の後、ハンドルで開く直前に呼ぶ。テスト用）
pub(crate) fn open_attachment_with(
    vault: &Vault,
    path: &VaultPath,
    open: &dyn Fn(&Path) -> io::Result<()>,
    before_pin: &dyn Fn(&Path),
) -> Result<OpenAttachmentOutcome, IpcError> {
    let target = vault.resolve(path, PathUse::Access)?;
    if !target.exists {
        return Err(IpcError::NotFound { path: target.rel });
    }
    let entry_name = file_name_of(&target.entry);
    let real_name = file_name_of(&target.real);
    let unsupported = || OpenAttachmentOutcome::UnsupportedType {
        extension: extension_of(entry_name.as_deref().unwrap_or_default()).to_lowercase(),
    };
    // フォルダ・リンクを辿った先がファイルでないものは開かない（エクスプローラーで開くのは reveal_in_explorer）
    let is_file = fs::metadata(&target.real)
        .map_err(|e| io_error(&target.rel.0, &e))?
        .is_file();
    if !is_file {
        return Ok(OpenAttachmentOutcome::UnsupportedType {
            extension: String::new(),
        });
    }
    let allowed = [&entry_name, &real_name]
        .iter()
        .all(|name| name.as_deref().is_some_and(is_openable_name));
    if !allowed {
        return Ok(unsupported());
    }

    // 検証したパスの文字列を信用せず、ファイルを開いたまま（削除・名前変更を共有しない。持つ間は親フォルダも
    // 動かせない）実体を確かめ、Shell に渡す形のパスが同じファイルを指すことを確かめてから渡す
    before_pin(&target.real);
    let io_err = |e: io::Error| io_error(&target.rel.0, &e);
    let pinned = handle::open_pinned(&target.real).map_err(io_err)?;
    let reject = |violation| IpcError::InvalidPath {
        path: path.0.clone(),
        violation,
    };
    let real = handle::final_path(&pinned).map_err(io_err)?;
    let checked = vault.resolve_absolute(&real, PathUse::Access)?;
    if checked.real != real {
        return Err(reject(PathViolation::OutsideVault));
    }
    if !pinned.metadata().map_err(io_err)?.is_file() {
        return Ok(OpenAttachmentOutcome::UnsupportedType {
            extension: String::new(),
        });
    }
    if !file_name_of(&real).as_deref().is_some_and(is_openable_name) {
        return Ok(unsupported());
    }
    // `\\?\` を外すと意味が変わるパス（祖先・Vault のルートの末尾の `.`・空白など）は渡さない
    let shell = handle::shell_path(&real).ok_or_else(|| reject(PathViolation::InvalidName))?;
    let reopened = handle::open_for_identity(&shell).map_err(io_err)?;
    if !handle::same_file(&pinned, &reopened).map_err(io_err)? {
        return Err(reject(PathViolation::InvalidName));
    }
    drop(reopened);
    let opened = open(&shell).map_err(io_err);
    // Shell への引き渡しが終わるまでハンドルを持つ
    drop(pinned);
    opened?;
    Ok(OpenAttachmentOutcome::Opened)
}

fn file_name_of(path: &Path) -> Option<String> {
    path.file_name()
        .and_then(|n| n.to_str())
        .map(str::to_string)
}

// ───────────── open_external ─────────────

/// URL を解析し、http・https なら正規化した文字列を返す。それ以外は `forbiddenUrl`
pub fn checked_external_url(raw: &str) -> Result<String, IpcError> {
    let forbidden = || IpcError::ForbiddenUrl {
        url: raw.to_string(),
    };
    let parsed = url::Url::parse(raw).map_err(|_| forbidden())?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none_or(str::is_empty) {
        return Err(forbidden());
    }
    Ok(parsed.into())
}

/// http・https の URL だけを `open`（製品は `shell::open_url`）で開く。渡すのは正規化した URL
pub fn open_external_with(
    raw: &str,
    open: &dyn Fn(&str) -> io::Result<()>,
) -> Result<(), IpcError> {
    let url = checked_external_url(raw)?;
    open(&url).map_err(|e| IpcError::Io {
        path: None,
        message: e.to_string(),
    })
}

mod handle;

#[cfg(test)]
mod tests;
