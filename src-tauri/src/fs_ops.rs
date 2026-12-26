//! ノートの読み込みと原子的保存・新規作成・残った一時ファイルの検出（実装計画 A2、設計書 8.1・8.3・8.4）
//!
//! # 読み込み（`read_note`、設計書 8.1、IPC 契約 3.4）
//!
//! - バイト列で読み、先頭の UTF-8 BOM を 1 つだけ外して `bom` を決める（判定はここで 1 回だけ）。
//! - UTF-8 として不正なら `readOnly: invalidUtf8`（`text` は不正なバイトを U+FFFD にした表示用）。
//! - 改行は CRLF・LF・単独 CR を数える（`EolCounts`）。単独 CR が 1 つでもあれば `readOnly: loneCr`（S3 の 2.3）。
//! - 指紋は同じハンドルから取った更新日時（FILETIME）・大きさと、読んだバイト列の SHA-256。
//!
//! # 保存（`save_note`、設計書 8.3・8.4、IPC 契約 `save_note`）
//!
//! 1. ディスク上の指紋を `expected` と比べる（違えば `conflict`、無ければ `missing`）。
//! 2. 同じフォルダに `.<ファイル名>.<乱数>.tmp` を `CREATE_NEW` で作って書き、`FlushFileBuffers`（`sync_all`）する。
//! 3. 置き換える直前に指紋をもう一度確かめる。
//! 4. `ReplaceFileW` にバックアップ名 `.<ファイル名>.<乱数>.bak.tmp` を指定して置き換える
//!    （末尾を `.tmp` にして OneDrive の同期の対象外にする。O1。前の版の名前は `.<ファイル名>.<乱数>.bak`）。
//! 5. 成功したら、バックアップを書き込み・削除を共有せずに開き、そのハンドルで内容が 3 で確かめた内容と同じかを
//!    確かめる。同じなら同じハンドルで削除し（照合と削除の間に外部が書き込めない）、違えば（3 と 4 の間に外部で
//!    書き換えられた）バックアップを `<名前> (競合 日時).md` にして残す。排他的に開けなければ（外部のハンドルが
//!    書き込める状態で開いている）削除せず `saveRecoveryFailed` で知らせる。
//!
//! 一時ファイル・バックアップ・競合コピーの名前は 255（UTF-16 単位）に収める。長い名前は前の部分を残して切り詰め、
//! 一時ファイル・バックアップには印 `~` を付ける（そのときは残ったファイルから元のノートを推定しない）。
//! 6. 失敗したら、エラーの種類によらず、元のファイル・バックアップ・一時ファイルの有無を確かめて復旧する
//!    （[`recover`]）。復旧が終わるまで一時ファイルとバックアップは消さない。
//!
//! `expected` が null のときは、一時ファイルを `MoveFileExW`（`MOVEFILE_REPLACE_EXISTING` なし）で
//! 移して作る。既にあれば上書きせず `conflict` を返す。
//!
//! # 新規作成（`create_note`）
//!
//! 空のファイルを `CREATE_NEW` で作る（既にあれば `alreadyExists`。同時に作られても上書きしない）。
//!
//! # 残った一時ファイル・バックアップ（IPC 契約 3.6）
//!
//! [`find_leftovers`] が、通常の走査とは別に、保存を許す範囲すべて（`.obsidian` を除く。`.` で始まるフォルダも含む）
//! から `.*.tmp`・`.*.bak.tmp`・前の版の `.*.bak` を探す。削除はしない。
//!
//! # 監視との連携（A4、設計書 8.5）
//!
//! `save_note`・`create_note` は、書き込む前に監視へ対象のパスを知らせ（その間、監視はそのパスの通知を保留する）、
//! 保存できたら返す指紋を、作成できたら `vault-changed`（`created`・`origin: "app"`）を監視に渡す
//! （[`save_note_watched`]・[`create_note_watched`]）。監視はこの指紋と一致する通知を無視する。
//!
//! # フォルダの作成・名前変更・移動・ごみ箱への削除（A3）
//!
//! - [`entries`]：`create_folder`・`rename_entry`・`reveal_in_explorer`
//! - [`relink`]：名前変更・移動時のリンクの一括書き換え（A6）と `update_links`
//! - [`trash`]：`trash_entry`（設計書 8.6、S1 の判定方法）
//! - [`shell`]：Windows Shell API（`IFileOperation`・ごみ箱の設定・エクスプローラー）
//!
//! # 索引との連携（B4、設計書 11.1）
//!
//! 自分の保存は監視から通知されないので、`save_note` は保存できたら、監視の保留を解く前に、保存した本文と
//! 指紋で索引を更新する（[`Indexes::note_saved`]）。作成・名前変更・移動・削除は、監視に知らせた変更
//! （`Operation::app_changes`）から索引が更新される（`index::sync`）ので、ここでは何もしない。

use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::index::Indexes;
use crate::ipc::commands::{NoteContent, PathArgs, SaveNoteArgs, SaveOutcome};
use crate::ipc::events::{ChangeOrigin, VaultChange};
use crate::ipc::types::{
    EntryKind, EolCounts, Fingerprint, LeftoverFile, LeftoverKind, ReadOnlyReason, RestoredNote,
    VaultPath,
};
use crate::ipc::IpcError;
use crate::vault::{
    check_new_entry_name, io_error, is_obsidian, times_at, CurrentVault, PathUse, ResolvedPath,
    Vault, MAX_NAME_UTF16,
};
use crate::watcher::{Operation, WatcherHandle, Watchers};

mod dev_pause;
pub mod entries;
pub mod relink;
pub mod shell;
pub mod trash;

/// UTF-8 の BOM
const BOM: &[u8] = b"\xEF\xBB\xBF";

/// ノートの拡張子（小文字で比べる）
const NOTE_EXT: &str = ".md";

// ───────────── コマンド ─────────────

/// `read_note`（docs/contracts/ipc.md）
#[tauri::command]
pub async fn read_note(
    args: PathArgs,
    current: tauri::State<'_, CurrentVault>,
) -> Result<NoteContent, IpcError> {
    let vault = current.get()?;
    blocking(move || read_note_in(&vault, &args.path)).await
}

/// `save_note`（docs/contracts/ipc.md）
#[tauri::command]
pub async fn save_note(
    args: SaveNoteArgs,
    current: tauri::State<'_, CurrentVault>,
    watchers: tauri::State<'_, Watchers>,
    indexes: tauri::State<'_, Indexes>,
) -> Result<SaveOutcome, IpcError> {
    let vault = current.get()?;
    let watchers = Watchers::clone_handle(&watchers);
    let indexes = Indexes::clone(&indexes);
    blocking(move || {
        let op = begin_watched(&watchers, &vault, &args.path);
        save_note_watched(&vault, &args, op, &indexes)
    })
    .await
}

/// `create_note`（docs/contracts/ipc.md）
#[tauri::command]
pub async fn create_note(
    args: PathArgs,
    current: tauri::State<'_, CurrentVault>,
    watchers: tauri::State<'_, Watchers>,
) -> Result<VaultPath, IpcError> {
    let vault = current.get()?;
    let watchers = Watchers::clone_handle(&watchers);
    blocking(move || {
        let op = begin_watched(&watchers, &vault, &with_note_ext(&args.path));
        create_note_watched(&vault, &args.path, op)
    })
    .await
}

/// 監視（A4）に「このパスをこれから書き換える」と知らせる。返した記録を落とすか結果を渡すまで、
/// 監視はこのパスの通知を保留する（自分の書き込みを外部の変更と取り違えないため。設計書 8.5）。
/// `vault` はコマンドが最初に取り出した Vault。その間に別の Vault を開いていれば None（新しい Vault の
/// 監視には何も知らせない）
fn begin_watched(watchers: &WatcherHandle, vault: &Vault, path: &VaultPath) -> Option<Operation> {
    // 監視の通知は実体の綴りで届くので、検証したパス（実体の綴り）で記録する
    let rel = vault
        .resolve(path, PathUse::Access)
        .map_or_else(|_| path.clone(), |r| r.rel);
    watchers.begin(vault, &[rel])
}

/// 保存し、保存できたら、保存した本文と指紋で索引を更新して（B4）から、返す指紋を監視に記録する
/// （この指紋と一致する通知は無視される。設計書 8.5）。
/// 索引は、監視がこのパスの通知を保留している間（`op` を渡す前）に更新する。直後に外部で書き換えられていても、
/// 監視がその変更を索引に当てはめるのは保留を解いた後なので、外部の内容を保存した内容で上書きしない
pub(crate) fn save_note_watched(
    vault: &Vault,
    args: &SaveNoteArgs,
    op: Option<Operation>,
    indexes: &Indexes,
) -> Result<SaveOutcome, IpcError> {
    // 製品ビルドでは NoHooks。開発ビルドだけ、試験（Q3）の指示があれば保存の段階で一時停止する
    let mut hooks = dev_pause::hooks();
    let outcome = save_note_in(vault, args, hooks.as_mut());
    if let Ok(SaveOutcome::Saved { fingerprint, .. })
    | Ok(SaveOutcome::SavedWithConflictCopy { fingerprint, .. }) = &outcome
    {
        let rel = vault
            .resolve(&args.path, PathUse::Access)
            .map_or_else(|_| args.path.clone(), |r| r.rel);
        indexes.note_saved(vault, &rel, &args.text, fingerprint);
        if let Some(op) = op {
            op.saved(&rel, fingerprint);
        }
    }
    outcome
}

/// ノートを作り、作ったら `vault-changed`（`created`・`origin: "app"`）を監視から送る。
/// 監視には、作った時点の指紋（空の内容）を基準として渡す。作った直後に外部が書き換えていれば、
/// 更新日時を空にした空の内容の指紋を渡すので、監視は `modified`（`external`）を送る
pub(crate) fn create_note_watched(
    vault: &Vault,
    path: &VaultPath,
    op: Option<Operation>,
) -> Result<VaultPath, IpcError> {
    let created = create_note_in(vault, path)?;
    if let Some(op) = op {
        let empty = Fingerprint {
            modified: String::new(),
            size: 0,
            sha256: sha256_hex(b""),
        };
        let resolved = vault.resolve(&created, PathUse::Access).ok();
        let written = resolved
            .as_ref()
            .map_or_else(|| empty.clone(), |r| saved_fingerprint(&r.real, &empty));
        let (modified, created_at) = resolved
            .as_ref()
            .map_or((None, None), |r| times_at(&r.real));
        op.app_changes(
            vec![VaultChange::Created {
                path: created.clone(),
                kind: EntryKind::Note,
                origin: ChangeOrigin::App,
                modified,
                created: created_at,
            }],
            vec![(created.clone(), written)],
        );
    }
    Ok(created)
}

/// 監視・索引と連携せずに保存する（ファイルモード。設計書 12.6.4。監視はファイルモードの側で行う）。
/// 開発ビルドの試験（Q3）の一時停止は Vault モードと同じに効く
pub(crate) fn save_note_plain(vault: &Vault, args: &SaveNoteArgs) -> Result<SaveOutcome, IpcError> {
    let mut hooks = dev_pause::hooks();
    save_note_in(vault, args, hooks.as_mut())
}

/// ファイル操作は画面の処理を止めないよう別のスレッドで行う
pub(crate) async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, IpcError> + Send + 'static,
) -> Result<T, IpcError> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| IpcError::Internal {
            message: e.to_string(),
        })?
}

// ───────────── 読み込み（8.1） ─────────────

/// ノートを読み込む
pub fn read_note_in(vault: &Vault, path: &VaultPath) -> Result<NoteContent, IpcError> {
    let target = vault.resolve(path, PathUse::Access)?;
    require_note_name(path, &target)?;
    let shown = target.rel.0.clone();
    let (bytes, fingerprint) = match read_with_fingerprint(&target.real) {
        Ok(Some(read)) => read,
        Ok(None) => return Err(IpcError::NotFound { path: target.rel }),
        Err(err) => return Err(io_error(&shown, &err)),
    };
    let decoded = decode(&bytes);
    Ok(NoteContent {
        path: target.rel,
        text: decoded.text,
        bom: decoded.bom,
        eol: decoded.eol,
        fingerprint,
        read_only: decoded.read_only,
    })
}

/// バイト列を解釈した結果
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decoded {
    pub text: String,
    pub bom: bool,
    pub eol: EolCounts,
    pub read_only: Option<ReadOnlyReason>,
}

/// バイト列を本文・BOM・改行の数・読み取り専用の理由に分ける（設計書 8.1 の 1〜3）
pub fn decode(bytes: &[u8]) -> Decoded {
    // BOM は 1 つだけ外す。続く U+FEFF は本文の文字として残す（IPC 契約 3.4）
    let (bom, body) = match bytes.strip_prefix(BOM) {
        Some(rest) => (true, rest),
        None => (false, bytes),
    };
    let eol = count_eols(body);
    let (text, read_only) = match std::str::from_utf8(body) {
        Ok(text) => {
            let reason = (eol.lone_cr > 0).then_some(ReadOnlyReason::LoneCr);
            (text.to_string(), reason)
        }
        Err(_) => (
            String::from_utf8_lossy(body).into_owned(),
            Some(ReadOnlyReason::InvalidUtf8),
        ),
    };
    Decoded {
        text,
        bom,
        eol,
        read_only,
    }
}

/// 改行コードごとの個数（CR・LF は UTF-8 の他の文字のバイトに現れないので、バイト列のまま数えてよい）
pub fn count_eols(bytes: &[u8]) -> EolCounts {
    let mut counts = EolCounts {
        crlf: 0,
        lf: 0,
        lone_cr: 0,
    };
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\r' if bytes.get(i + 1) == Some(&b'\n') => {
                counts.crlf = counts.crlf.saturating_add(1);
                i += 1;
            }
            b'\r' => counts.lone_cr = counts.lone_cr.saturating_add(1),
            b'\n' => counts.lf = counts.lf.saturating_add(1),
            _ => {}
        }
        i += 1;
    }
    counts
}

/// ファイルを読み、同じハンドルから指紋を作る。無ければ `None`
fn read_with_fingerprint(path: &Path) -> io::Result<Option<(Vec<u8>, Fingerprint)>> {
    let mut file = match fs::File::open(path) {
        Ok(file) => file,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err),
    };
    let meta = file.metadata()?;
    if meta.is_dir() {
        // フォルダは開けても読めない。種類の違いとして呼び出し側で扱う
        return Err(io::Error::new(io::ErrorKind::IsADirectory, "フォルダ"));
    }
    let mut bytes = Vec::with_capacity(usize::try_from(meta.len()).unwrap_or(0));
    file.read_to_end(&mut bytes)?;
    // 読んでいる間に書き換えられても、更新日時は読んだ後の値になるので、次の比較で必ず食い違う
    let meta = file.metadata()?;
    let fingerprint = Fingerprint {
        modified: filetime(&meta).to_string(),
        size: bytes.len() as u64,
        sha256: sha256_hex(&bytes),
    };
    Ok(Some((bytes, fingerprint)))
}

/// ディスク上の指紋。無ければ `None`
pub fn disk_fingerprint(path: &Path) -> io::Result<Option<Fingerprint>> {
    Ok(read_with_fingerprint(path)?.map(|(_, fp)| fp))
}

/// ファイルの更新日時（FILETIME）と大きさ（指紋の `modified`・`size` と同じ値。中身は読まない）。
/// 無い・フォルダ・調べられないときは `None`（B4 が、索引の指紋と比べて読み直すかを決めるのに使う）
pub(crate) fn file_meta(path: &Path) -> Option<(u64, u64)> {
    let meta = fs::metadata(path).ok().filter(|m| !m.is_dir())?;
    Some((filetime(&meta), meta.len()))
}

/// 更新日時（FILETIME、100 ナノ秒単位）
#[cfg(windows)]
fn filetime(meta: &fs::Metadata) -> u64 {
    use std::os::windows::fs::MetadataExt;
    meta.last_write_time()
}

/// 更新日時（Windows 以外は開発時のコンパイル用。1601 年からの 100 ナノ秒単位に揃える）
#[cfg(not(windows))]
fn filetime(meta: &fs::Metadata) -> u64 {
    const EPOCH_DIFF: u64 = 116_444_736_000_000_000;
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| EPOCH_DIFF + (d.as_nanos() / 100) as u64)
        .unwrap_or(0)
}

/// SHA-256 の小文字の 16 進
pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// 内容が同じか（大きさと SHA-256 で比べる。更新日時は見ない）
fn same_content(a: &Fingerprint, b: &Fingerprint) -> bool {
    a.size == b.size && a.sha256 == b.sha256
}

/// `.md` のノートを指していることを確かめる（フォルダ・他の拡張子は `wrongKind`）
fn require_note_name(path: &VaultPath, target: &ResolvedPath) -> Result<(), IpcError> {
    let wrong = || IpcError::WrongKind {
        path: path.0.clone(),
    };
    if !is_note_name(&target.rel.0) {
        return Err(wrong());
    }
    if target.exists && target.real.is_dir() {
        return Err(wrong());
    }
    Ok(())
}

/// 名前の拡張子が `.md` か（大文字・小文字は区別しない）
pub(crate) fn is_note_name(name: &str) -> bool {
    let lower: String = name.chars().flat_map(char::to_lowercase).collect();
    lower.ends_with(NOTE_EXT) && lower.len() > NOTE_EXT.len() && !lower.ends_with("/.md")
}

// ───────────── 保存（8.3・8.4） ─────────────

/// 保存の途中に処理を差し込む口。製品では [`NoHooks`]。テストで外部の書き換え・ロック・置き換えの失敗を再現する
pub trait SaveHooks {
    /// 一時ファイルの作成・書き込み・ディスクへの書き出し。既定は [`write_new_file`]（`CREATE_NEW`・`FlushFileBuffers`）。
    /// テストで、作成・書き込みの途中・書き出しでの失敗や中断（プロセスの強制終了）を再現する（Q3）
    fn write_temp(&mut self, tmp: &Path, content: &[u8]) -> io::Result<()> {
        write_new_file(tmp, content)
    }
    /// 一時ファイルを書き終えた後、置き換え直前の指紋の再確認より前
    fn after_temp_written(&mut self, _target: &Path, _tmp: &Path) {}
    /// 置き換え直前の指紋の再確認の後、置き換えの直前
    fn before_replace(&mut self, _target: &Path, _tmp: &Path, _bak: &Path) {}
    /// 置き換え。既定は `ReplaceFileW`
    fn replace(&mut self, target: &Path, tmp: &Path, bak: &Path) -> io::Result<()> {
        replace_file(target, tmp, bak)
    }
    /// 置き換えに成功した後、バックアップの確認の前
    fn after_replace(&mut self, _target: &Path, _bak: &Path) {}
    /// バックアップの内容が違うと分かった後、競合コピーへの改名の直前
    fn before_conflict_copy(&mut self, _bak: &Path) {}
    /// 置き換えに失敗した後、復旧の前
    fn before_recover(&mut self, _target: &Path, _tmp: &Path, _bak: &Path) {}
    /// 復旧で項目の有無を確かめるときの属性の取得。既定は `symlink_metadata`
    fn metadata(&mut self, path: &Path) -> io::Result<()> {
        fs::symlink_metadata(path).map(|_| ())
    }
}

/// 何も差し込まない（製品の動作）
pub struct NoHooks;

impl SaveHooks for NoHooks {}

/// ノートを原子的に保存する
pub fn save_note_in(
    vault: &Vault,
    args: &SaveNoteArgs,
    hooks: &mut dyn SaveHooks,
) -> Result<SaveOutcome, IpcError> {
    let target = vault.resolve(&args.path, PathUse::Access)?;
    require_note_name(&args.path, &target)?;
    let rel = target.rel.clone();
    let path = target.real.clone();
    let dir = match path.parent() {
        Some(dir) => dir.to_path_buf(),
        None => {
            return Err(IpcError::Internal {
                message: "保存先の親フォルダを求められない".into(),
            })
        }
    };
    if !dir.is_dir() {
        // 親フォルダが無い
        return Err(IpcError::NotFound { path: rel });
    }

    // 手順 1 の前に一度比べる（8.4）。違えば一時ファイルを作らずに返す
    let disk = disk_fingerprint(&path).map_err(|e| io_error(&rel.0, &e))?;
    let absent = disk.is_none();
    if let Some(outcome) = precheck(args.expected.as_ref(), disk) {
        return Ok(outcome);
    }
    if absent {
        // 新しく作ることになる（expected が null で、ファイルがまだ無い）：新しく付ける名前の規則（設計書 6.4）に
        // 当たれば、一時ファイルを書く前に拒む（置き換える直前にも調べ直す）
        check_new_entry_name(&args.path)?;
    }

    // 手順 1：一時ファイルに書いてディスクへ書き出す
    let mut content = Vec::with_capacity(args.text.len() + BOM.len());
    if args.bom {
        content.extend_from_slice(BOM);
    }
    content.extend_from_slice(args.text.as_bytes());
    let name = file_name(&path)?;
    let (tmp_name, bak_name) = temp_names(&name, &random_token());
    let tmp = dir.join(tmp_name);
    let bak = dir.join(bak_name);
    if let Err(err) = hooks.write_temp(&tmp, &content) {
        let _ = fs::remove_file(&tmp);
        return Err(save_error(&rel, &err));
    }
    let ours = Fingerprint {
        modified: String::new(),
        size: content.len() as u64,
        sha256: sha256_hex(&content),
    };
    hooks.after_temp_written(&path, &tmp);

    // 手順 2：置き換える直前にもう一度確かめる
    let disk = match disk_fingerprint(&path) {
        Ok(disk) => disk,
        Err(err) => {
            let _ = fs::remove_file(&tmp);
            return Err(io_error(&rel.0, &err));
        }
    };
    if let Some(outcome) = precheck(args.expected.as_ref(), disk.clone()) {
        let _ = fs::remove_file(&tmp);
        return Ok(outcome);
    }

    let Some(checked) = disk else {
        // expected が null で、ファイルがまだ無い：上書きしない移動で作る（別名で保存・作り直し）。
        // 新しく付ける名前の規則（設計書 6.4。O1）に当たれば作らない
        if let Err(err) = check_new_entry_name(&args.path) {
            let _ = fs::remove_file(&tmp);
            return Err(err);
        }
        return create_from_temp(&rel, &path, &tmp, &ours);
    };

    // 手順 3：バックアップ名を指定して置き換える
    hooks.before_replace(&path, &tmp, &bak);
    match hooks.replace(&path, &tmp, &bak) {
        Ok(()) => {
            hooks.after_replace(&path, &bak);
            finish_replaced(vault, &target, &bak, &checked, &ours, hooks)
        }
        Err(err) => {
            hooks.before_recover(&path, &tmp, &bak);
            let files = SaveFiles {
                target: &target,
                tmp: &tmp,
                bak: &bak,
            };
            recover(vault, &files, &checked, &ours, &err, hooks)
        }
    }
}

/// 指紋の比較（8.4）。保存を続けるなら `None`、続けないならその結果
fn precheck(expected: Option<&Fingerprint>, disk: Option<Fingerprint>) -> Option<SaveOutcome> {
    match (expected, disk) {
        (Some(expected), Some(disk)) if *expected == disk => None,
        (Some(_), Some(disk)) => Some(SaveOutcome::Conflict { disk }),
        (Some(_), None) => Some(SaveOutcome::Missing),
        (None, Some(disk)) => Some(SaveOutcome::Conflict { disk }),
        (None, None) => None,
    }
}

/// 一時ファイルを `CREATE_NEW` で作って書き、ディスクへ書き出す（`sync_all` は `FlushFileBuffers`）
pub(crate) fn write_new_file(path: &Path, content: &[u8]) -> io::Result<()> {
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)?;
    file.write_all(content)?;
    file.sync_all()
}

/// 保存の失敗（元のファイルは変わっていない）を契約のエラーにする
fn save_error(rel: &VaultPath, err: &io::Error) -> IpcError {
    match io_error(&rel.0, err) {
        IpcError::Io { message, .. } => IpcError::SaveFailed {
            path: rel.clone(),
            message,
        },
        other => other,
    }
}

/// `expected` が null の保存：一時ファイルを上書きしない移動で元の名前にする
fn create_from_temp(
    rel: &VaultPath,
    path: &Path,
    tmp: &Path,
    ours: &Fingerprint,
) -> Result<SaveOutcome, IpcError> {
    match move_no_replace(tmp, path) {
        // 作成日時は実際の値（一時ファイルを作ってから移すので更新日時と一致しない。消した直後の作り直しでは
        // NTFS のトンネリングで前の作成日時が戻ることもある。設計書 12.5）
        Ok(()) => Ok(SaveOutcome::Saved {
            fingerprint: saved_fingerprint(path, ours),
            created: times_at(path).1,
        }),
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
            // 確かめた後に同名のファイルが作られた。上書きせず競合にする
            let _ = fs::remove_file(tmp);
            match disk_fingerprint(path) {
                Ok(Some(disk)) => Ok(SaveOutcome::Conflict { disk }),
                Ok(None) => Err(IpcError::SaveFailed {
                    path: rel.clone(),
                    message: "同名の項目があるため作れない".into(),
                }),
                Err(err) => Err(io_error(&rel.0, &err)),
            }
        }
        Err(err) => {
            let _ = fs::remove_file(tmp);
            Err(save_error(rel, &err))
        }
    }
}

/// 保存した後のファイルの指紋。読んだ内容が自分の書いたものでなければ（直後に外部で書き換えられた）、
/// 更新日時を空にした自分の内容の指紋を返し、次の保存で必ず競合になるようにする
pub(crate) fn saved_fingerprint(path: &Path, ours: &Fingerprint) -> Fingerprint {
    match disk_fingerprint(path) {
        Ok(Some(fp)) if same_content(&fp, ours) => fp,
        _ => ours.clone(),
    }
}

/// 置き換えに成功した後（手順 4）：バックアップが手順 2 で確かめた内容と同じかを確かめる。
/// 照合と削除は、書き込み・削除を共有しないで開いた同じハンドルで行う（[`check_backup`]）
fn finish_replaced(
    vault: &Vault,
    target: &ResolvedPath,
    bak: &Path,
    checked: &Fingerprint,
    ours: &Fingerprint,
    hooks: &mut dyn SaveHooks,
) -> Result<SaveOutcome, IpcError> {
    let fingerprint = saved_fingerprint(&target.real, ours);
    // `ReplaceFileW` は置き換えられたファイルの作成日時を保つ。実際の値を返す（設計書 12.5）
    let created = times_at(&target.real).1;
    let kept = |message: String| IpcError::SaveRecoveryFailed {
        path: target.rel.clone(),
        leftovers: vec![sibling_rel(vault, target, bak)],
        message,
    };
    match check_backup(bak, checked) {
        BackupCheck::Removed => Ok(SaveOutcome::Saved {
            fingerprint,
            created,
        }),
        BackupCheck::Missing => {
            // バックアップが無い：外部が消した以外に起こらない。元の内容は確かめられない
            eprintln!("置き換え後のバックアップが見つからない: {}", bak.display());
            Ok(SaveOutcome::Saved {
                fingerprint,
                created,
            })
        }
        // 排他的に開けない（外部のハンドルが書き込める状態で開いている、など）・読めない：消さずに残す
        BackupCheck::Unverified(err) => Err(kept(format!(
            "保存したが、置き換え前の内容（バックアップ）を確かめられないので残した: {err}"
        ))),
        BackupCheck::Different => {
            // 手順 2 と 3 の間に外部で書き換えられた：外部の内容を競合コピーとして残す
            hooks.before_conflict_copy(bak);
            let original = target
                .real
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            match keep_as_conflict_copy(bak, &original) {
                Ok(copy) => Ok(SaveOutcome::SavedWithConflictCopy {
                    fingerprint,
                    conflict_copy: sibling_rel(vault, target, &copy),
                    created,
                }),
                Err(err) => Err(kept(format!(
                    "保存したが、置き換え直前の外部の変更を競合コピーにできなかった（バックアップに残っている）: {err}"
                ))),
            }
        }
    }
}

/// バックアップの照合の結果
#[derive(Debug)]
enum BackupCheck {
    /// 確かめた内容と同じだったので、照合に使ったハンドルで削除した
    Removed,
    /// 内容が違う（消していない）
    Different,
    /// 無い
    Missing,
    /// 排他的に開けない・読めない・削除を指定できない（消していない）
    Unverified(io::Error),
}

/// バックアップを書き込み・削除を共有せずに開き、そのハンドルで内容を確かめ、同じなら同じハンドルで削除する。
/// 照合から削除までの間に外部のハンドルが書き込むことはできない（既に開かれていれば、開けずに残す）
fn check_backup(bak: &Path, checked: &Fingerprint) -> BackupCheck {
    let mut file = match open_exclusive(bak) {
        Ok(file) => file,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return BackupCheck::Missing,
        Err(err) => return BackupCheck::Unverified(err),
    };
    let mut bytes = Vec::new();
    if let Err(err) = file.read_to_end(&mut bytes) {
        return BackupCheck::Unverified(err);
    }
    let same = bytes.len() as u64 == checked.size && sha256_hex(&bytes) == checked.sha256;
    if !same {
        return BackupCheck::Different;
    }
    match delete_on_close(&file) {
        // ハンドルを閉じると削除される
        Ok(()) => BackupCheck::Removed,
        Err(err) => BackupCheck::Unverified(err),
    }
}

/// バックアップを `<名前> (競合 日時).md` に改名する（同名があれば番号を付ける。上書きしない）。
/// `original` は元のノートの名前。長い名前は全体が 255（UTF-16 単位）に収まるよう前の部分を残して切り詰める
fn keep_as_conflict_copy(bak: &Path, original: &str) -> io::Result<PathBuf> {
    let dir = bak
        .parent()
        .ok_or_else(|| io::Error::other("バックアップの親フォルダが無い"))?;
    let stem = strip_note_ext(original);
    let stamp = local_timestamp();
    let mut last_err = None;
    for n in 1..=100u32 {
        let suffix = if n == 1 {
            format!(" (競合 {stamp}).md")
        } else {
            format!(" (競合 {stamp} {n}).md")
        };
        let room = MAX_NAME_UTF16.saturating_sub(utf16_len(&suffix));
        let copy = dir.join(format!("{}{suffix}", truncate_utf16(stem, room)));
        match move_no_replace(bak, &copy) {
            Ok(()) => return Ok(copy),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => last_err = Some(err),
            Err(err) => return Err(err),
        }
    }
    Err(last_err.unwrap_or_else(|| io::Error::other("競合コピーの名前を決められない")))
}

/// UTF-16 の単位での長さ（Windows の名前の上限はこれで数える）
pub(crate) fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// UTF-16 の単位で `max` 以下になるよう末尾を切る（文字の途中・サロゲートペアの間では切らない）
pub(crate) fn truncate_utf16(s: &str, max: usize) -> &str {
    let mut units = 0;
    for (i, c) in s.char_indices() {
        units += c.len_utf16();
        if units > max {
            return &s[..i];
        }
    }
    s
}

/// 切り詰めた名前の印。ノートの名前は `.md` で終わるので、この印で終わる名前から元のノートを推定しない
const TRUNCATED_MARK: char = '~';

/// 一時ファイル・バックアップの名前（`.<名前>.<乱数>.tmp`・`.<名前>.<乱数>.bak.tmp`）。
/// バックアップも末尾を `.tmp` にして、OneDrive の同期の対象外にする（強制終了などで残ったときに、クラウドで
/// 「ノートの名前変更」として上がらないように。O1）。全体が 255（UTF-16 単位）を超えるなら、名前の前の部分を
/// 残して切り詰め、印 `~` を付ける（このときは残ったファイルから元のノートを推定しない）
pub(crate) fn temp_names(name: &str, token: &str) -> (String, String) {
    // "." + 名前 + "." + 乱数 + ".bak.tmp"（長い方のバックアップの名前で数える）
    let fixed = 1 + 1 + utf16_len(token) + BAK_SUFFIX.len();
    let part = if utf16_len(name) + fixed <= MAX_NAME_UTF16 {
        name.to_string()
    } else {
        let room = MAX_NAME_UTF16 - fixed - TRUNCATED_MARK.len_utf16();
        format!("{}{TRUNCATED_MARK}", truncate_utf16(name, room))
    };
    (
        format!(".{part}.{token}{TMP_SUFFIX}"),
        format!(".{part}.{token}{BAK_SUFFIX}"),
    )
}

/// 一時ファイルの名前の末尾
const TMP_SUFFIX: &str = ".tmp";
/// バックアップの名前の末尾（O1 から。`.tmp` で終わるので OneDrive が同期しない）
const BAK_SUFFIX: &str = ".bak.tmp";
/// 前の版のバックアップの名前の末尾（残っていれば引き続き残ったファイル・自動の復旧の対象にする）
const LEGACY_BAK_SUFFIX: &str = ".bak";

/// 名前から `.md` を外す（大文字・小文字は区別しない）
fn strip_note_ext(name: &str) -> &str {
    let len = name.len();
    if len > NOTE_EXT.len()
        && name.is_char_boundary(len - NOTE_EXT.len())
        && name[len - NOTE_EXT.len()..].eq_ignore_ascii_case(NOTE_EXT)
    {
        &name[..len - NOTE_EXT.len()]
    } else {
        name
    }
}

/// 保存に関わるファイル
struct SaveFiles<'a> {
    target: &'a ResolvedPath,
    tmp: &'a Path,
    bak: &'a Path,
}

/// 置き換えに失敗した後の復旧（手順 5）。どのファイルが残っているかを確かめて判断する。
/// 復旧が終わるまで一時ファイルとバックアップは消さない
fn recover(
    vault: &Vault,
    files: &SaveFiles<'_>,
    checked: &Fingerprint,
    ours: &Fingerprint,
    cause: &io::Error,
    hooks: &mut dyn SaveHooks,
) -> Result<SaveOutcome, IpcError> {
    let SaveFiles { target, tmp, bak } = *files;
    let rel = &target.rel;
    let path = &target.real;
    // 有無は属性だけで確かめる（元のファイルがロックされていて中身を読めなくても判断できるように）
    let original = presence(hooks, path);
    let backup = presence(hooks, bak);
    let tmp_state = presence(hooks, tmp);
    let failed = |message: String| recovery_failed(vault, target, tmp, bak, message);

    // 置き換えは失敗と報告されたが、実際には済んでいた（自分の内容が元の名前にあり、一時ファイルが無い）
    if original == Some(true) && tmp_state == Some(false) {
        if let Ok(Some(now)) = disk_fingerprint(path) {
            if same_content(&now, ours) && !same_content(&now, checked) {
                return finish_replaced(vault, target, bak, checked, ours, hooks);
            }
        }
    }

    match (original, backup) {
        // 元のファイルがそのまま残っている（ReplaceFileW は元のファイルをバックアップ名にする以外に動かさない）：
        // 一時ファイルを消して保存失敗とする
        (Some(true), Some(false)) => {
            let _ = fs::remove_file(tmp);
            Err(replace_error(rel, cause))
        }
        (Some(true), Some(true)) => {
            let now = disk_fingerprint(path).ok().flatten();
            if !now.is_some_and(|now| same_content(&now, checked)) {
                // 元の名前に確かめたのと別の内容があり、バックアップもある：何も消さない
                return Err(failed(format!(
                    "置き換えに失敗し、元のファイルとバックアップの両方がある: {cause}"
                )));
            }
            // 元のファイルは確かめた内容のまま。バックアップがその写しなら、同じハンドルで照合して消す
            match check_backup(bak, checked) {
                BackupCheck::Removed | BackupCheck::Missing => {
                    let _ = fs::remove_file(tmp);
                    Err(replace_error(rel, cause))
                }
                BackupCheck::Different => Err(failed(format!(
                    "置き換えに失敗し、元のファイルと別の内容のバックアップが残っている: {cause}"
                ))),
                BackupCheck::Unverified(err) => Err(failed(format!(
                    "置き換えに失敗し、残ったバックアップを確かめられない: {cause} / {err}"
                ))),
            }
        }
        // 元のファイルが消えている（別の名前＝バックアップになっている）：バックアップを元の名前に戻す
        (Some(false), Some(true)) => match move_no_replace(bak, path) {
            Ok(()) => {
                let _ = fs::remove_file(tmp);
                Err(IpcError::SaveFailed {
                    path: rel.clone(),
                    message: format!("置き換えに失敗した（元のファイルは戻した）: {cause}"),
                })
            }
            Err(err) => Err(failed(format!(
                "置き換えに失敗し、バックアップを元の名前に戻せなかった: {cause} / {err}"
            ))),
        },
        // 元のファイルもバックアップも無い：置き換えはバックアップを作る前に失敗しており、
        // 元のファイルは外部で消された。消された場合（8.4）と同じに扱う
        (Some(false), Some(false)) => {
            let _ = fs::remove_file(tmp);
            Ok(SaveOutcome::Missing)
        }
        // それ以外（有無を確かめられない）は何も消さない
        _ => Err(failed(format!(
            "置き換えに失敗し、ファイルの状態を判断できない: {cause}"
        ))),
    }
}

/// 項目があるか（属性だけを見る。ロック中でも分かる）。確かめられなければ `None`
fn presence(hooks: &mut dyn SaveHooks, path: &Path) -> Option<bool> {
    match hooks.metadata(path) {
        Ok(()) => Some(true),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Some(false),
        Err(_) => None,
    }
}

/// 置き換えに失敗し、元のファイルが変わっていないときのエラー
fn replace_error(rel: &VaultPath, cause: &io::Error) -> IpcError {
    match io_error(&rel.0, cause) {
        err @ (IpcError::InUse { .. } | IpcError::AccessDenied { .. }) => err,
        _ => IpcError::SaveFailed {
            path: rel.clone(),
            message: format!("置き換えに失敗した: {cause}"),
        },
    }
}

/// 復旧できなかった：残っている一時ファイル・バックアップを示す
fn recovery_failed(
    vault: &Vault,
    target: &ResolvedPath,
    tmp: &Path,
    bak: &Path,
    message: String,
) -> IpcError {
    let leftovers = [tmp, bak]
        .into_iter()
        .filter(|p| fs::symlink_metadata(p).is_ok())
        .map(|p| sibling_rel(vault, target, p))
        .collect();
    IpcError::SaveRecoveryFailed {
        path: target.rel.clone(),
        leftovers,
        message,
    }
}

/// ノートと同じフォルダにあるファイルの `VaultPath`
fn sibling_rel(vault: &Vault, target: &ResolvedPath, abs: &Path) -> VaultPath {
    if let Ok(resolved) = vault.resolve_absolute(abs, PathUse::Access) {
        return resolved.rel;
    }
    // 検証を通らない場合（名前を扱えないなど）は、ノートのパスの親に名前をつなぐ
    let name = abs
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    match target.rel.0.rsplit_once('/') {
        Some((parent, _)) => VaultPath(format!("{parent}/{name}")),
        None => VaultPath(name),
    }
}

/// パスの最後の名前（UTF-8 にできなければ内部エラー）
fn file_name(path: &Path) -> Result<String, IpcError> {
    path.file_name()
        .and_then(|n| n.to_str())
        .map(str::to_string)
        .ok_or_else(|| IpcError::Internal {
            message: format!("ファイル名を扱えない: {}", path.display()),
        })
}

/// 一時ファイル・バックアップの名前に付ける乱数（16 進 16 文字）
pub(crate) fn random_token() -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    // RandomState は OS の乱数で初期化され、作るたびに鍵が変わる
    let mut hasher = RandomState::new().build_hasher();
    hasher.write_u64(COUNTER.fetch_add(1, Ordering::Relaxed));
    hasher.write_u32(std::process::id());
    if let Ok(d) = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
        hasher.write_u128(d.as_nanos());
    }
    format!("{:016x}", hasher.finish())
}

// ───────────── 新規作成 ─────────────

/// 空のノートを作る（既にあれば `alreadyExists`）。拡張子が `.md` でなければ `.md` を付ける
pub fn create_note_in(vault: &Vault, path: &VaultPath) -> Result<VaultPath, IpcError> {
    let with_ext = with_note_ext(path);
    let target = vault.resolve(&with_ext, PathUse::Access)?;
    require_note_name(&with_ext, &target)?;
    // 新しく付ける名前の規則（空白・`~$` で始まる名前を拒む。設計書 6.4。O1）
    // 調べるのは拡張子を補った実際の作成先、拒むときの path は受け取った引数のまま
    crate::vault::check_new_entry_name_as(&with_ext, &path.0)?;
    if target.exists {
        return Err(IpcError::AlreadyExists { path: target.rel });
    }
    let parent_exists = target.real.parent().is_some_and(Path::is_dir);
    if !parent_exists {
        return Err(IpcError::NotFound { path: target.rel });
    }
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target.real)
    {
        Ok(_) => Ok(target.rel),
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
            Err(IpcError::AlreadyExists { path: target.rel })
        }
        Err(err) => Err(io_error(&target.rel.0, &err)),
    }
}

/// 拡張子が `.md` でなければ `.md` を付けたパス（`create_note` が作るパス）
fn with_note_ext(path: &VaultPath) -> VaultPath {
    if is_note_name(&path.0) {
        path.clone()
    } else {
        VaultPath(format!("{}{NOTE_EXT}", path.0))
    }
}

// ───────────── 残った一時ファイル・バックアップ（3.6） ─────────────

/// 残っている `.*.tmp`・`.*.bak.tmp`・前の版の `.*.bak` を探す。通常の走査（ノート一覧）とは別に、保存を許す範囲すべて
/// （`.obsidian` を除く Vault の中。`.` で始まるフォルダも含む）を探す。リンク（シンボリックリンク・
/// ジャンクション）のフォルダには入らない（リンク先が Vault の中なら、その実体のフォルダとして見つかる）。
/// 削除はしない
pub fn find_leftovers(vault: &Vault) -> Vec<LeftoverFile> {
    let mut found = Vec::new();
    let mut pending: Vec<(String, PathBuf)> = vec![(String::new(), vault.root().to_path_buf())];
    while let Some((rel, dir)) = pending.pop() {
        let Ok(items) = fs::read_dir(&dir) else {
            continue;
        };
        let join = |n: &str| {
            if rel.is_empty() {
                n.to_string()
            } else {
                format!("{rel}/{n}")
            }
        };
        for item in items.flatten() {
            let Some(name) = item.file_name().to_str().map(str::to_string) else {
                continue;
            };
            let Ok(file_type) = item.file_type() else {
                continue;
            };
            if file_type.is_dir() && !file_type.is_symlink() {
                if !is_obsidian(&name) {
                    pending.push((join(&name), item.path()));
                }
                continue;
            }
            if !file_type.is_file() {
                continue;
            }
            let Some((kind, original)) = parse_leftover_name(&name) else {
                continue;
            };
            found.push(LeftoverFile {
                path: VaultPath(join(&name)),
                kind,
                original: original.map(|o| VaultPath(join(&o))),
            });
        }
    }
    found
}

/// Vault の中の相対パス（`/` 区切り）の絶対パス（`\\?\` の形の Vault の絶対パスでも区切りを正しく付ける）
fn vault_abs(vault: &Vault, rel: &VaultPath) -> PathBuf {
    let mut path = vault.root().to_path_buf();
    for part in rel.0.split('/').filter(|p| !p.is_empty()) {
        path.push(part);
    }
    path
}

/// 置き換えの途中（`ReplaceFileW` が元のファイルをバックアップ名にした後、一時ファイルを元の名前にする前）で
/// 強制終了して元の名前が無くなったノートを、残ったバックアップから元の名前に戻す（設計書 8.3「置き換えの途中で
/// 強制終了した場合の復旧」。F1）。Vault を開くとき、監視と走査より前に呼ぶ。
///
/// - ファイル名から推定した元のノートが無いときに戻す。同じ元のノートのバックアップが複数あれば（強制終了を
///   繰り返したなど）、更新日時がいちばん新しいもの（バックアップは元のノートの更新日時を保つので、最後に保存した版）
///   を戻す。いちばん新しいものが決まらなければ（同じ日時）戻さない。
/// - 戻すのはバックアップ（置き換えの前は元のノートだった、完全な版）。一時ファイルは書き終えていたか確かめられない
///   ので戻さず、そのまま残す（残ったファイルとして知らせる）。
/// - 移動先が既にあれば失敗する方式（[`move_no_replace`]）で名前を変えるだけ。何も上書きせず、何も削除しない。
///   戻せなかったときは、何もせずに残ったファイルとして知らせる。
pub fn restore_orphan_backups(vault: &Vault) -> Vec<RestoredNote> {
    restore_orphan_backups_with(vault, move_no_replace)
}

/// [`restore_orphan_backups`] の本体。`move_file`（バックアップの絶対パス、元のノートの絶対パス）で名前を変える
/// （製品は [`move_no_replace`]。テストは、存在の確認と移動の間に同名のノートを作る・移動の失敗を差し込む）
fn restore_orphan_backups_with(
    vault: &Vault,
    mut move_file: impl FnMut(&Path, &Path) -> io::Result<()>,
) -> Vec<RestoredNote> {
    let mut by_original: BTreeMap<String, Vec<(VaultPath, VaultPath)>> = BTreeMap::new();
    for f in find_leftovers(vault) {
        if f.kind != LeftoverKind::Bak {
            continue;
        }
        let Some(original) = f.original else {
            continue;
        };
        by_original
            .entry(original.key())
            .or_default()
            .push((original, f.path));
    }
    let mut restored = Vec::new();
    for (_, list) in by_original {
        let Some((original, backup)) = newest_backup(vault, &list) else {
            continue;
        };
        let target = vault_abs(vault, original);
        match fs::symlink_metadata(&target) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            // 元のノートがある（ふつうの残ったバックアップ）・確かめられない：戻さない
            _ => continue,
        }
        // 確認から移動までの間に同名のノートが作られても、移動は上書きせずに失敗する（戻さずに残す）
        match move_file(&vault_abs(vault, backup), &target) {
            Ok(()) => restored.push(RestoredNote {
                path: original.clone(),
                backup: backup.clone(),
            }),
            Err(e) => eprintln!(
                "バックアップ {} を元の名前 {} に戻せなかった: {e}",
                backup.0, original.0
            ),
        }
    }
    restored
}

/// 同じ元のノートのバックアップ（元のノート・バックアップの組）のうち、更新日時がいちばん新しいもの。
/// 1 つだけならそれ。日時が取れない・いちばん新しいものが 2 つ以上あれば None
fn newest_backup<'a>(
    vault: &Vault,
    list: &'a [(VaultPath, VaultPath)],
) -> Option<&'a (VaultPath, VaultPath)> {
    if let [only] = list {
        return Some(only);
    }
    let mut best: Option<(&(VaultPath, VaultPath), std::time::SystemTime)> = None;
    let mut tie = false;
    for item in list {
        let modified = fs::metadata(vault_abs(vault, &item.1))
            .and_then(|m| m.modified())
            .ok()?;
        match best {
            Some((_, t)) if modified < t => {}
            Some((_, t)) if modified == t => tie = true,
            _ => {
                best = Some((item, modified));
                tie = false;
            }
        }
    }
    if tie {
        None
    } else {
        best.map(|(item, _)| item)
    }
}

/// `.<名前>.<乱数>.tmp`（一時ファイル）・`.<名前>.<乱数>.bak.tmp`（バックアップ）・前の版の
/// `.<名前>.<乱数>.bak`（バックアップ）の名前なら、種類と推定した元の名前を返す。
/// その形だが元の名前を推定できなければ、元の名前は `None`
pub(crate) fn parse_leftover_name(name: &str) -> Option<(LeftoverKind, Option<String>)> {
    let rest = name.strip_prefix('.')?;
    let lower = rest.to_ascii_lowercase();
    // `.bak.tmp` を `.tmp` より先に調べる（バックアップを一時ファイルと取り違えない）。新しい形のバックアップと
    // みなすのは、乱数が生成側の形（[`random_token`] の 16 桁の小文字の 16 進数）のときだけ。合わないもの
    // （`.memo.md.autosave.bak.tmp` など、別の用途の一時ファイル）は、O1 より前と同じく一時ファイルとして
    // 知らせるだけにする（自動の復旧で移動しない）
    let new_bak = lower.ends_with(BAK_SUFFIX)
        && rest[..rest.len() - BAK_SUFFIX.len()]
            .rsplit_once('.')
            .is_some_and(|(_, token)| is_generated_token(token));
    let (kind, stem_len) = if new_bak {
        (LeftoverKind::Bak, rest.len() - BAK_SUFFIX.len())
    } else if lower.ends_with(TMP_SUFFIX) {
        (LeftoverKind::Tmp, rest.len() - TMP_SUFFIX.len())
    } else if lower.ends_with(LEGACY_BAK_SUFFIX) {
        (LeftoverKind::Bak, rest.len() - LEGACY_BAK_SUFFIX.len())
    } else {
        return None;
    };
    let stem = &rest[..stem_len];
    if stem.is_empty() {
        return None;
    }
    // 元のノートは `.md` で終わる。切り詰めた名前（印 `~` で終わる）などからは推定しない
    let original = stem
        .rsplit_once('.')
        .filter(|(orig, token)| !orig.is_empty() && !token.is_empty() && is_note_name(orig))
        .map(|(orig, _)| orig.to_string());
    Some((kind, original))
}

/// [`random_token`] が作る形（16 桁の小文字の 16 進数）か
fn is_generated_token(token: &str) -> bool {
    token.len() == 16
        && token
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

// ───────────── Win32 ─────────────

/// `ReplaceFileW` でバックアップ名を指定して置き換える
#[cfg(windows)]
pub fn replace_file(target: &Path, tmp: &Path, bak: &Path) -> io::Result<()> {
    use windows_sys::Win32::Storage::FileSystem::{
        ReplaceFileW, REPLACEFILE_IGNORE_ACL_ERRORS, REPLACEFILE_IGNORE_MERGE_ERRORS,
    };
    let target = wide(target);
    let tmp = wide(tmp);
    let bak = wide(bak);
    // SAFETY: どれも NUL で終わる UTF-16 の文字列で、呼び出しの間は生きている。予約の引数は null
    let ok = unsafe {
        ReplaceFileW(
            target.as_ptr(),
            tmp.as_ptr(),
            bak.as_ptr(),
            REPLACEFILE_IGNORE_MERGE_ERRORS | REPLACEFILE_IGNORE_ACL_ERRORS,
            std::ptr::null(),
            std::ptr::null(),
        )
    };
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

/// 移動する。移動先が既にあれば失敗する（`MOVEFILE_REPLACE_EXISTING` を付けない。設計書 8.3）
#[cfg(windows)]
pub fn move_no_replace(from: &Path, to: &Path) -> io::Result<()> {
    use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_WRITE_THROUGH};
    let from = wide(from);
    let to = wide(to);
    // SAFETY: どちらも NUL で終わる UTF-16 の文字列で、呼び出しの間は生きている
    let ok = unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_WRITE_THROUGH) };
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

/// 書き込み・削除を共有せずに開く（読み取りと削除の権限つき）。既に書き込み・削除できる状態で
/// 開いているハンドルがあれば共有違反で失敗する
#[cfg(windows)]
fn open_exclusive(path: &Path) -> io::Result<fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{DELETE, FILE_GENERIC_READ, FILE_SHARE_READ};
    fs::OpenOptions::new()
        .access_mode(FILE_GENERIC_READ | DELETE)
        .share_mode(FILE_SHARE_READ)
        .open(path)
}

/// ハンドルに削除を指定する（閉じたときに削除される。`SetFileInformationByHandle` の `FileDispositionInfo`）
#[cfg(windows)]
pub(crate) fn delete_on_close(file: &fs::File) -> io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileDispositionInfo, SetFileInformationByHandle, FILE_DISPOSITION_INFO,
    };
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    // SAFETY: ハンドルは file が持つ有効なもので、info は呼び出しの間生きている
    let ok = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfo,
            std::ptr::from_ref(&info).cast(),
            std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
        )
    };
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

/// NUL で終わる UTF-16 の文字列
#[cfg(windows)]
fn wide(path: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str().encode_wide().chain(Some(0)).collect()
}

/// 競合コピーの名前に使う現地時刻（`YYYY-MM-DD HHmmss`。`:` はファイル名に使えない）
#[cfg(windows)]
fn local_timestamp() -> String {
    use windows_sys::Win32::Foundation::SYSTEMTIME;
    use windows_sys::Win32::System::SystemInformation::GetLocalTime;
    let mut t = SYSTEMTIME {
        wYear: 0,
        wMonth: 0,
        wDayOfWeek: 0,
        wDay: 0,
        wHour: 0,
        wMinute: 0,
        wSecond: 0,
        wMilliseconds: 0,
    };
    // SAFETY: 書き込み先は有効な SYSTEMTIME
    unsafe { GetLocalTime(&mut t) };
    format!(
        "{:04}-{:02}-{:02} {:02}{:02}{:02}",
        t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond
    )
}

/// Windows 以外（開発時のコンパイル用。原子性は保証しない）
#[cfg(not(windows))]
pub fn replace_file(target: &Path, tmp: &Path, bak: &Path) -> io::Result<()> {
    fs::rename(target, bak)?;
    fs::rename(tmp, target)
}

/// Windows 以外（開発時のコンパイル用。排他にはならない）
#[cfg(not(windows))]
fn open_exclusive(path: &Path) -> io::Result<fs::File> {
    fs::File::open(path)
}

/// Windows 以外（開発時のコンパイル用。使わない）
#[cfg(not(windows))]
pub(crate) fn delete_on_close(_file: &fs::File) -> io::Result<()> {
    Err(io::Error::other("Windows 以外では使わない"))
}

/// Windows 以外（開発時のコンパイル用）
#[cfg(not(windows))]
pub fn move_no_replace(from: &Path, to: &Path) -> io::Result<()> {
    fs::hard_link(from, to)?;
    fs::remove_file(from)
}

/// Windows 以外（開発時のコンパイル用。UTC）
#[cfg(not(windows))]
fn local_timestamp() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("{secs}")
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod q3_tests;
