//! Vault を開く・共通のパス検証・ファイル一覧の走査（実装計画 A1、設計書 6.2・13 章の補足）
//!
//! # 後続タスク向けの使い方
//!
//! ## 開いている Vault を得る
//!
//! `main.rs` が `CurrentVault` を Tauri の状態として登録している。コマンドでは次のように取り出す。
//! Vault を開いていなければ `IpcError::NoVault` になる。
//!
//! ```ignore
//! #[tauri::command]
//! async fn read_note(args: PathArgs, current: tauri::State<'_, CurrentVault>) -> Result<NoteContent, IpcError> {
//!     let vault = current.get()?;              // Arc<Vault>。ロックは保持しない
//!     let target = vault.resolve(&args.path, PathUse::Access)?;
//!     std::fs::read(&target.real) /* … */
//! }
//! ```
//!
//! ## パスを受け取ったら必ず `resolve` を通す（設計書 6.2）
//!
//! 画面から来たパス（`VaultPath`）は、ファイルに触れる前に必ず [`Vault::resolve`] を通す。
//! 通した結果の [`ResolvedPath`] のパスだけを使い、受け取った文字列を自分で `root().join(...)` しない。
//!
//! | 用途 | `PathUse` | 例 |
//! |---|---|---|
//! | 読み込み・保存・新規作成・移動先・添付フォルダの設定値・添付の保存先・既定のアプリで開く | `Access` | A2 の `read_note`・`save_note`、A3 の `create_note`・`create_folder`・`rename_entry` の `to`、C1 の `attachmentFolder`、C4 |
//! | 移動・名前変更・削除の対象（移動元） | `Relocate` | A3 の `rename_entry` の `from`・`trash_entry`、A6 |
//!
//! - `Access`：Vault の外・`.obsidian` とその中身・ファイル名として使えない名前を拒否する。
//!   空のパス（`""`）は Vault の最上位を指し、許可する（添付フォルダの設定値で「最上位」を表すため）。
//! - `Relocate`：`Access` の確認に加えて、Vault の最上位そのもの（`VaultRoot`）と、
//!   配下のどこかに `.obsidian` を含むフォルダ（`ContainsObsidian`）を拒否する。
//!   配下に Vault の外や `.obsidian` を指すリンク（シンボリックリンク・ジャンクション）があるフォルダも拒否する。
//!
//! 結果の使い分け：
//!
//! - [`ResolvedPath::real`]：中身を読み書きするときに使う。リンクをすべて辿った実体のパス。
//! - [`ResolvedPath::entry`]：移動・名前変更・削除するときに使う。最後の要素がリンクなら、リンクそのもののパス
//!   （リンク先を消したり動かしたりしない）。リンクでなければ `real` と同じ。
//! - [`ResolvedPath::rel`]：画面へ返す・索引のキーにする `VaultPath`。実体の綴り（大文字・小文字、8.3 形式の短い名前は
//!   長い名前）に揃えた Vault からの相対パス。途中のフォルダがリンクなら、リンク先の実体のパスになる。
//!   まだ無い部分は、受け取った綴りのまま。
//!   - 大文字・小文字だけの名前変更（A3）では、移動先の `rel`・`entry` が既存の綴りになる。移動先の最後の名前は、
//!     受け取った `to` の最後の要素（検証済み）を使うこと。
//! - [`ResolvedPath::exists`]：検証の時点で存在したか。
//!
//! 検証はファイル操作の直前に行う。検証と操作の間に外部でリンクが差し替えられる可能性（TOCTOU）は残るが、
//! 画面のコードから任意のパスを作れないことを主な防御とする（設計書 6.2）。添付ファイルの保存と既定のアプリで
//! 開く処理（C4、`attach`）は、これに加えて対象をハンドルで開いたまま実体のパスを確かめる。
//!
//! ## 絶対パスを検証する（C2 の asset プロトコル）
//!
//! [`Vault::resolve_absolute`] は絶対パスを受け取り、Vault の中にあれば `resolve` と同じ検証を通す。
//! asset プロトコルの要求は、URL から取り出したパスをこれに通し、`real` を読む。
//! Vault を切り替えたら（`open_vault`）、`CurrentVault::get` が返す Vault も切り替わるので、許可範囲もそれに従う。
//!
//! ## 走査と除外（設計書 13 章の補足、F-09）
//!
//! - [`Vault::scan`]：ファイル一覧（`open_vault` の `entries`、A4 の再走査、B2 の索引の対象）。
//!   中身を読めなかったフォルダは [`ScanResult::unreadable`] に入る（IPC 契約には返す場所が無い）。
//!
//! ## 包含判定と名前の比較
//!
//! Vault の内か外かは、正規化した実体のパスを要素ごとに**完全一致**で比べて決める（`rel_components`）。
//! IPC の `VaultPath` の比較キー（Unicode の小文字化）は表示・索引用で、安全の判定には使わない
//! （NTFS は `k` と U+212A を別の名前として持てるため）。`.obsidian` の判定は、NTFS が同じとみなす綴りを
//! 漏らさないよう、ゆるい比較（`fold`）で「一致したら拒否」する。
//! - [`is_excluded_name`]・[`is_excluded_rel`]：監視の通知（A4）や索引（B2）で、走査と同じ除外規則を当てるときに使う。
//!   除外するのは名前が `.` で始まるフォルダ・ファイルすべて（`.obsidian`、`.git`、`.trash`、保存用の
//!   `.<名前>.<乱数>.tmp`・`.bak.tmp`・前の版の `.bak` を含む）。
//! - 走査はリンク（シンボリックリンク・ジャンクション）のフォルダの中に入らない（同じノートが 2 つのパスで
//!   見えるのと、循環を避けるため）。ファイルへのリンクは、リンク先が Vault の中で `.obsidian` でなければ含める。
//!
//! ## 入出力のエラー
//!
//! [`io_error`] は `std::io::Error` を契約のエラーの種類（`notFound`・`accessDenied`・`inUse`・`io`）に変換する。

use std::ffi::OsStr;
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError, RwLock};
use tauri::Manager as _;

use crate::index::sync::IndexedSink;
use crate::index::{IndexSink, Indexes, TauriIndexSink};
use crate::ipc::commands::{OpenVaultArgs, OpenVaultResult};
use crate::ipc::error::PathViolation;
use crate::ipc::types::{filetime_text, EntryKind, FileEntry, VaultInfo, VaultPath};
use crate::ipc::IpcError;
use crate::watcher::{EventSink, TauriSink, WatchSession, Watchers};

/// `.obsidian` フォルダの名前（大文字・小文字は区別しない）
const OBSIDIAN: &str = ".obsidian";

/// Windows でファイル名に使えない文字（制御文字は別に調べる）
const FORBIDDEN_CHARS: &[char] = &['<', '>', ':', '"', '|', '?', '*'];

/// Windows の予約名（拡張子が付いていても使えない）。`COM¹` などの上付き数字も予約されている
const RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$", "COM0", "COM1", "COM2", "COM3", "COM4",
    "COM5", "COM6", "COM7", "COM8", "COM9", "COM¹", "COM²", "COM³", "LPT0", "LPT1", "LPT2", "LPT3",
    "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9", "LPT¹", "LPT²", "LPT³",
];

/// 1 つの名前の長さの上限（UTF-16 の単位。NTFS の上限）
pub(crate) const MAX_NAME_UTF16: usize = 255;

/// パスの使い道（検証の厳しさが変わる。モジュールの説明を参照）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathUse {
    /// 読み込み・保存・新規作成・移動先など。Vault の最上位（空のパス）も許可する
    Access,
    /// 移動・名前変更・削除の対象。最上位と `.obsidian` を含むフォルダを拒否する
    Relocate,
}

/// 検証を通ったパス（モジュールの説明を参照）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedPath {
    /// Vault からの相対パス（実体の綴り。最上位なら空文字列）
    pub rel: VaultPath,
    /// 項目そのものの絶対パス（最後の要素がリンクなら、リンクそのもの）。移動・名前変更・削除に使う
    pub entry: PathBuf,
    /// リンクをすべて辿った実体の絶対パス。読み書きに使う
    pub real: PathBuf,
    /// 検証の時点で存在したか
    pub exists: bool,
}

/// 開いている Vault
#[derive(Debug)]
pub struct Vault {
    /// 正規化した Vault の絶対パス（`\\?\C:\...` の形）
    root: PathBuf,
    info: VaultInfo,
}

impl Vault {
    /// Vault のフォルダを開く（中身はまだ読まない）。
    ///
    /// エラー：絶対パスでない・パスを扱えない（`io`）、無い（`notFound`）、フォルダでない（`wrongKind`）、
    /// アクセスできない（`accessDenied`）、`.obsidian` そのものかその中（`invalidPath`・`obsidianFolder`）
    pub fn open(path: &str) -> Result<Vault, IpcError> {
        let given = Path::new(path);
        if path.trim().is_empty() || !given.is_absolute() {
            return Err(IpcError::Io {
                path: Some(path.to_string()),
                message: "ノート保管フォルダは絶対パスで指定する".into(),
            });
        }
        let root = fs::canonicalize(given).map_err(|e| io_error(path, &e))?;
        // `.obsidian` そのものやその中を Vault にすると、中身が普通のファイルとして読み書きできてしまう。
        // 正規化した実体のパスで調べる（ジャンクション・8.3 形式の短い名前から開いた場合も含む）
        let in_obsidian = root.components().any(|c| match c {
            Component::Normal(name) => name.to_str().is_some_and(is_obsidian),
            _ => false,
        });
        if in_obsidian {
            return Err(IpcError::InvalidPath {
                path: path.into(),
                violation: PathViolation::ObsidianFolder,
            });
        }
        let meta = fs::metadata(&root).map_err(|e| io_error(path, &e))?;
        if !meta.is_dir() {
            return Err(IpcError::WrongKind { path: path.into() });
        }
        let display = display_path(&root).ok_or_else(|| IpcError::Io {
            path: Some(path.to_string()),
            message: "パスに扱えない文字が含まれている".into(),
        })?;
        let name = root
            .file_name()
            .and_then(OsStr::to_str)
            .map_or_else(|| display.clone(), str::to_string);
        Ok(Vault {
            root,
            info: VaultInfo {
                root: display,
                name,
                // 開いて監視を始める前（`open_and_scan_with`）に番号を振る
                session: 0,
            },
        })
    }

    /// 番号（`VaultInfo.session`）を決める（他のモジュールのテスト用。製品では `open_and_scan_with` が振る）
    #[cfg(test)]
    pub(crate) fn set_session_for_test(&mut self, session: u64) {
        self.info.session = session;
    }

    /// Vault の情報（表示用の絶対パスと名前）
    pub fn info(&self) -> &VaultInfo {
        &self.info
    }

    /// 正規化した Vault の絶対パス
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// 画面から受け取ったパスを検証し、実際のパスに解決する（設計書 6.2）。
    /// 拒否は `invalidPath`（`violation` に理由）、ファイルシステムのエラーは `io_error` の変換による。
    pub fn resolve(&self, path: &VaultPath, usage: PathUse) -> Result<ResolvedPath, IpcError> {
        let raw = path.0.as_str();
        let reject = |violation| IpcError::InvalidPath {
            path: raw.to_string(),
            violation,
        };
        let parts = normalize(raw).map_err(reject)?;
        if parts.iter().any(|p| is_obsidian(p)) {
            return Err(reject(PathViolation::ObsidianFolder));
        }
        self.resolve_parts(&parts, usage).map_err(|e| match e {
            Failure::Violation(v) => reject(v),
            Failure::Io(err) => io_error(raw, &err),
        })
    }

    /// 絶対パスを検証する（C2 の asset プロトコル用）。Vault の外なら `outsideVault`。
    /// 中にあれば、相対パスにして [`Vault::resolve`] と同じ検証を通す。
    pub fn resolve_absolute(&self, path: &Path, usage: PathUse) -> Result<ResolvedPath, IpcError> {
        let shown = path.to_string_lossy().into_owned();
        let reject = |violation| IpcError::InvalidPath {
            path: shown.clone(),
            violation,
        };
        if !path.is_absolute() {
            return Err(reject(PathViolation::OutsideVault));
        }
        // 最後の要素はリンクを辿らずに残し、親だけを正規化する（最後の要素の検証は resolve に任せる）
        let (parent, name) = match (path.parent(), path.file_name()) {
            (Some(parent), Some(name)) => (parent, name),
            _ => return Err(reject(PathViolation::OutsideVault)),
        };
        let parent = fs::canonicalize(parent).map_err(|e| io_error(&shown, &e))?;
        let mut rel = rel_components(&self.root, &parent)
            .ok_or_else(|| reject(PathViolation::OutsideVault))?;
        rel.push(
            name.to_str()
                .ok_or_else(|| reject(PathViolation::InvalidName))?
                .to_string(),
        );
        self.resolve(&VaultPath(rel.join("/")), usage)
    }

    /// 正規化済みの要素の並びを、実際のファイルシステムで解決する
    fn resolve_parts(&self, parts: &[String], usage: PathUse) -> Result<ResolvedPath, Failure> {
        let Some((name, parent_parts)) = parts.split_last() else {
            // Vault の最上位そのもの
            if usage == PathUse::Relocate {
                return Err(Failure::Violation(PathViolation::VaultRoot));
            }
            let real = fs::canonicalize(&self.root).map_err(Failure::Io)?;
            self.inside(&real)?;
            return Ok(ResolvedPath {
                rel: VaultPath(String::new()),
                entry: real.clone(),
                real,
                exists: true,
            });
        };

        // 親フォルダ：存在する一番深いところまでを正規化し（リンク・短い名前を解決）、残りはそのまま付ける
        let parent = self.resolve_parent(parent_parts)?;
        let parent_rel = self.inside(&parent)?;

        let entry = parent.join(name);
        let (entry, real, exists, entry_is_link) = match fs::symlink_metadata(&entry) {
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                (entry.clone(), entry, false, false)
            }
            Err(err) => return Err(Failure::Io(err)),
            Ok(meta) if meta.file_type().is_symlink() => {
                // リンクそのものの名前は、実在する長い名前と一致しなければならない（8.3 形式の短い名前で
                // `.obsidian` などを指されないように）
                let long = long_name(&parent, name)
                    .map_err(Failure::Io)?
                    .ok_or(Failure::Violation(PathViolation::InvalidName))?;
                let entry = parent.join(long);
                let real = match fs::canonicalize(&entry) {
                    Ok(real) => real,
                    // リンク先が無い：どこを指すか確かめられないので拒否する
                    Err(err) if err.kind() == io::ErrorKind::NotFound => {
                        return Err(Failure::Violation(PathViolation::OutsideVault))
                    }
                    Err(err) => return Err(Failure::Io(err)),
                };
                (entry, real, true, true)
            }
            Ok(_) => {
                let real = fs::canonicalize(&entry).map_err(Failure::Io)?;
                (real.clone(), real, true, false)
            }
        };

        // 項目そのもの（リンクなら、リンクそのもの）の名前
        let entry_name = entry
            .file_name()
            .and_then(OsStr::to_str)
            .ok_or(Failure::Violation(PathViolation::InvalidName))?
            .to_string();
        if is_obsidian(&entry_name) {
            return Err(Failure::Violation(PathViolation::ObsidianFolder));
        }
        // リンク先（リンクでなければ項目そのもの）も Vault の中で、`.obsidian` でないこと
        let real_rel = self.inside(&real)?;

        if usage == PathUse::Relocate && exists {
            if entry_is_link && real_rel.is_empty() {
                // Vault の最上位を指すリンク：辿られると最上位ごと動く・消える恐れがある
                return Err(Failure::Violation(PathViolation::VaultRoot));
            }
            if real.is_dir() {
                self.check_relocatable_tree(&real)?;
            }
        }

        let mut rel = parent_rel;
        rel.push(entry_name);
        Ok(ResolvedPath {
            rel: VaultPath(rel.join("/")),
            entry,
            real,
            exists,
        })
    }

    /// 親フォルダの要素の並びを解決する。存在する一番深いところまでを正規化し、残りを付ける
    fn resolve_parent(&self, parts: &[String]) -> Result<PathBuf, Failure> {
        for depth in (0..=parts.len()).rev() {
            let candidate = parts[..depth]
                .iter()
                .fold(self.root.clone(), |acc, p| acc.join(p));
            match fs::canonicalize(&candidate) {
                Ok(base) => {
                    if let Some(first_missing) = parts.get(depth) {
                        // 正規化できなかったのに何かがある＝リンク先の無いリンク。どこを指すか確かめられない
                        if fs::symlink_metadata(candidate.join(first_missing)).is_ok() {
                            return Err(Failure::Violation(PathViolation::OutsideVault));
                        }
                    }
                    return Ok(parts[depth..].iter().fold(base, |acc, p| acc.join(p)));
                }
                Err(err) if err.kind() == io::ErrorKind::NotFound && depth > 0 => continue,
                Err(err) => return Err(Failure::Io(err)),
            }
        }
        // depth = 0（最上位）で必ず return する
        Err(Failure::Io(io::Error::from(io::ErrorKind::NotFound)))
    }

    /// 絶対パスが Vault の中にあり、`.obsidian` とその中身でないことを確かめ、相対の要素の並びを返す
    fn inside(&self, path: &Path) -> Result<Vec<String>, Failure> {
        let rel = rel_components(&self.root, path)
            .ok_or(Failure::Violation(PathViolation::OutsideVault))?;
        if rel.iter().any(|p| is_obsidian(p)) {
            return Err(Failure::Violation(PathViolation::ObsidianFolder));
        }
        Ok(rel)
    }

    /// 移動・削除するフォルダの配下を調べる。`.obsidian` があれば `containsObsidian`、
    /// Vault の外や `.obsidian` を指すリンクがあれば拒否する。リンクの中には入らない
    fn check_relocatable_tree(&self, dir: &Path) -> Result<(), Failure> {
        let mut stack = vec![dir.to_path_buf()];
        while let Some(current) = stack.pop() {
            for item in fs::read_dir(&current).map_err(Failure::Io)? {
                let item = item.map_err(Failure::Io)?;
                if item.file_name().to_str().is_some_and(is_obsidian) {
                    return Err(Failure::Violation(PathViolation::ContainsObsidian));
                }
                let kind = item.file_type().map_err(Failure::Io)?;
                if kind.is_symlink() {
                    match fs::canonicalize(item.path()) {
                        Ok(target) => {
                            let rel = rel_components(&self.root, &target)
                                .ok_or(Failure::Violation(PathViolation::OutsideVault))?;
                            if rel.is_empty() || rel.iter().any(|p| is_obsidian(p)) {
                                return Err(Failure::Violation(PathViolation::ContainsObsidian));
                            }
                        }
                        // リンク先の無いリンクは、移動・削除してもリンクそのものにしか影響しない
                        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
                        Err(err) => return Err(Failure::Io(err)),
                    }
                } else if kind.is_dir() {
                    stack.push(item.path());
                }
            }
        }
        Ok(())
    }

    /// Vault のファイル一覧を作る（設計書 13 章の補足の除外を当てる。順序は決めない）。
    ///
    /// 最上位を読めなければエラー。途中のフォルダを読めなければ、そのフォルダ自体は一覧に入れ、
    /// 中身を飛ばして `unreadable` に入れる。同時に開くフォルダは 1 つだけ（未走査のフォルダはパスだけを持つ）
    pub fn scan(&self) -> Result<ScanResult, IpcError> {
        let top = fs::read_dir(&self.root).map_err(|e| io_error(&self.info.root, &e))?;
        Ok(self.scan_from("", top))
    }

    /// Vault の中のフォルダ 1 つの配下を、[`Vault::scan`] と同じ規則で走査する（A4 の監視で、
    /// 追加・移動されたフォルダの中身を調べるのに使う）。`rel` は実体の綴りの相対パス（最上位は空文字列）。
    /// `rel` 自体は一覧に入れない。フォルダを読めなければエラー
    pub(crate) fn scan_under(&self, rel: &str) -> io::Result<ScanResult> {
        let dir = rel
            .split('/')
            .filter(|p| !p.is_empty())
            .fold(self.root.clone(), |acc, p| acc.join(p));
        let top = fs::read_dir(dir)?;
        Ok(self.scan_from(rel, top))
    }

    /// 開いたフォルダ `top`（相対パス `prefix`）から下を走査する
    fn scan_from(&self, prefix: &str, top: fs::ReadDir) -> ScanResult {
        let mut result = ScanResult::default();
        let mut pending: Vec<(String, PathBuf)> = Vec::new();
        self.scan_folder(prefix, top, &mut result, &mut pending);
        while let Some((rel, path)) = pending.pop() {
            match fs::read_dir(&path) {
                Ok(items) => self.scan_folder(&rel, items, &mut result, &mut pending),
                Err(err) => {
                    eprintln!("フォルダを読めないので中身を飛ばす: {rel}: {err}");
                    result.unreadable.push(VaultPath(rel));
                }
            }
        }
        result
    }

    /// フォルダ 1 つの中身を一覧に加え、サブフォルダを `pending` に積む
    fn scan_folder(
        &self,
        prefix: &str,
        items: fs::ReadDir,
        result: &mut ScanResult,
        pending: &mut Vec<(String, PathBuf)>,
    ) {
        let mut broken = false;
        for item in items {
            let Ok(item) = item else {
                // 途中で読めなくなった：読めた分は残し、フォルダを読めなかったものとして記録する
                broken = true;
                continue;
            };
            // UTF-8 にできない名前（対になっていないサロゲート）は VaultPath で表せないので飛ばす
            let Some(name) = item.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if is_excluded_name(&name) {
                continue;
            }
            let Ok(kind) = item.file_type() else { continue };
            let rel = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{name}")
            };
            if kind.is_symlink() {
                // フォルダへのリンクには入らない。ファイルへのリンクはリンク先が Vault の中なら含める。
                // 日時はリンク先の実体のもの（監視・保存と同じものを指す。設計書 12.5）。リンク先の照会は
                // 中に入るかを決めるのに元から行っているもので、内容は読まない
                let Ok(target) = fs::canonicalize(item.path()) else {
                    continue;
                };
                let inside = rel_components(&self.root, &target)
                    .is_some_and(|r| !r.iter().any(|p| is_obsidian(p)));
                if !inside {
                    continue;
                }
                match fs::metadata(&target) {
                    Ok(meta) if meta.is_file() => {
                        result
                            .entries
                            .push(timed_file_entry(rel, &name, Some(&meta)));
                    }
                    _ => {}
                }
            } else if kind.is_dir() {
                result.entries.push(FileEntry::untimed(
                    VaultPath(rel.clone()),
                    EntryKind::Folder,
                ));
                pending.push((rel, item.path()));
            } else {
                // 日時はフォルダの列挙の情報（`WIN32_FIND_DATAW`）から取り、ファイルを開かない。
                // Windows の `DirEntry::metadata` は列挙の情報だけを使い、追加のシステム呼び出しをしない
                // （標準ライブラリの文書の「Platform-specific behavior」。`vault::tests` の
                // `scan_times_do_not_open_files` で、ファイルを開けない状態でも日時が取れることを確かめている）
                let meta = item.metadata().ok();
                result
                    .entries
                    .push(timed_file_entry(rel, &name, meta.as_ref()));
            }
        }
        if broken {
            result.unreadable.push(VaultPath(prefix.to_string()));
        }
    }
}

/// 走査の結果
#[derive(Debug, Default)]
pub struct ScanResult {
    /// ファイル一覧（除外したものを含まない）
    pub entries: Vec<FileEntry>,
    /// 中身を読めなかったフォルダ（アクセス拒否など）。フォルダ自体は `entries` にある。
    /// 最上位の途中で読めなくなった場合は空文字列。
    /// IPC 契約の `OpenVaultResult` には載せる場所が無いので、今は `open_vault` がログに出すだけ
    pub unreadable: Vec<VaultPath>,
}

/// ファイルの一覧の項目（拡張子 `.md` ならノート）。A4 の監視も同じ規則で種類を決める
pub(crate) fn file_entry(rel: String, name: &str) -> FileEntry {
    let kind = if key(name).ends_with(".md") {
        EntryKind::Note
    } else {
        EntryKind::File
    };
    FileEntry::untimed(VaultPath(rel), kind)
}

/// 実体のパス `path` のファイルの更新日時・作成日時（IPC の表し方）。内容は読まない（属性だけを調べる）。
/// 無い・フォルダ・調べられなければ null（設計書 12.5）
pub(crate) fn times_at(path: &Path) -> (Option<String>, Option<String>) {
    match fs::metadata(path) {
        Ok(meta) if meta.is_file() => file_times(&meta),
        _ => (None, None),
    }
}

/// Vault の中のファイル `rel` の更新日時・作成日時（パス検証を通して実体を調べる。調べられなければ null）
pub(crate) fn times_in(vault: &Vault, rel: &VaultPath) -> (Option<String>, Option<String>) {
    vault
        .resolve(rel, PathUse::Access)
        .map_or((None, None), |r| times_at(&r.real))
}

/// 日時つきのファイルの一覧の項目（`meta` が無ければ日時は null。設計書 12.5）
pub(crate) fn timed_file_entry(rel: String, name: &str, meta: Option<&fs::Metadata>) -> FileEntry {
    let (modified, created) = meta.map_or((None, None), file_times);
    FileEntry {
        modified,
        created,
        ..file_entry(rel, name)
    }
}

/// ファイルの更新日時・作成日時（IPC の表し方。0 なら null）
#[cfg(windows)]
pub(crate) fn file_times(meta: &fs::Metadata) -> (Option<String>, Option<String>) {
    use std::os::windows::fs::MetadataExt;
    (
        filetime_text(meta.last_write_time()),
        filetime_text(meta.creation_time()),
    )
}

/// ファイルの更新日時・作成日時（Windows 以外は開発時のコンパイル用。日時は扱わない）
#[cfg(not(windows))]
pub(crate) fn file_times(_meta: &fs::Metadata) -> (Option<String>, Option<String>) {
    let _ = filetime_text;
    (None, None)
}

/// 走査・監視・索引から除外する名前か（設計書 13 章の補足）。
/// `.` で始まる名前はすべて除外する（`.obsidian`、`.git`、`.trash`、保存用の `.*.tmp`・`.*.bak.tmp`・前の版の `.*.bak` を含む）
pub fn is_excluded_name(name: &str) -> bool {
    name.starts_with('.')
}

/// Vault からの相対パス（`/` 区切り）のどこかに除外する名前があるか（A4 の監視・B2 の索引用）
pub fn is_excluded_rel(rel: &str) -> bool {
    rel.split(['/', '\\']).any(is_excluded_name)
}

/// 開いている Vault（Tauri の状態として登録する）。`open_vault` が差し替える
#[derive(Debug, Default)]
pub struct CurrentVault(RwLock<Option<Arc<Vault>>>);

impl CurrentVault {
    /// 開いている Vault。開いていなければ `noVault`
    pub fn get(&self) -> Result<Arc<Vault>, IpcError> {
        self.0
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
            .ok_or(IpcError::NoVault)
    }

    fn set(&self, vault: Arc<Vault>) {
        *self.0.write().unwrap_or_else(PoisonError::into_inner) = Some(vault);
    }

    /// 今の Vault を閉じる（Vault のウィンドウを閉じたとき。設計書 12.6.1）
    pub fn clear(&self) {
        *self.0.write().unwrap_or_else(PoisonError::into_inner) = None;
    }
}

/// Vault のウィンドウの世代（閉じるたびに 1 増える）。open_vault は始めたときの世代を覚え、走査の後に世代が変わって
/// いれば（その間に Vault のウィンドウが閉じられた）、今の Vault にしない。確かめと入れる処理、閉じたときの後始末は
/// このロックの中で行う（設計書 12.6.1）
#[derive(Debug, Default)]
pub struct MainGate(Mutex<GateState>);

/// Vault のウィンドウの世代と、今開いているか
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct GateState {
    pub generation: u64,
    pub open: bool,
}

impl MainGate {
    fn lock(&self) -> std::sync::MutexGuard<'_, GateState> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Vault のウィンドウを作った：世代を進めて「開いている」にする
    pub fn opened(&self) {
        let mut g = self.lock();
        g.generation += 1;
        g.open = true;
    }

    /// 開いていれば今の世代（閉じていれば None。閉じた後に始まった open_vault を断る）
    pub fn open_generation(&self) -> Option<u64> {
        let g = self.lock();
        g.open.then_some(g.generation)
    }

    /// Vault のウィンドウを閉じた：世代を進めて「閉じている」にし、ロックを返す（後始末はこのロックを持って行う）
    pub fn close(&self) -> std::sync::MutexGuard<'_, GateState> {
        let mut g = self.lock();
        g.generation += 1;
        g.open = false;
        g
    }

    /// 開いていて `generation` のままならロックを返す（変わっていれば None）
    pub fn enter(&self, generation: u64) -> Option<std::sync::MutexGuard<'_, GateState>> {
        let g = self.lock();
        (g.open && g.generation == generation).then_some(g)
    }
}

/// `open_vault`（docs/contracts/ipc.md）。Vault を開いてファイル一覧と残った一時ファイル（A2）を返す。
/// 監視（A4）は初回の走査より先に始め、前の Vault の監視を止めてから新しい Vault に切り替える。
/// 索引（B2）は今の Vault にした後、走査の結果から裏で作り始める（終わったら `index-ready`）。
/// 監視が送る変更は、画面より先に索引に当てはめる（B4。[`IndexedSink`]）
#[tauri::command]
pub async fn open_vault(
    args: OpenVaultArgs,
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    current: tauri::State<'_, CurrentVault>,
    watchers: tauri::State<'_, Watchers>,
    indexes: tauri::State<'_, Indexes>,
    gate: tauri::State<'_, MainGate>,
) -> Result<OpenVaultResult, IpcError> {
    // 閉じた Vault のウィンドウから受け付けた要求（受け付けた後に閉じられた）は、始める前に断る。
    // 呼んだウィンドウそのもの（ウィンドウのハンドル）を覚え、Vault を入れる直前に、それが今の Vault のウィンドウかを確かめる
    // （閉じて作り直した後に、前のウィンドウから受け付けた要求を新しいウィンドウの Vault にしない）
    let closed = || IpcError::Internal {
        message:
            "ノート保管フォルダのウィンドウが閉じられているため、ノート保管フォルダを開かなかった"
                .into(),
    };
    let caller = window_identity(&window).ok_or_else(closed)?;
    let generation = gate.open_generation().ok_or_else(closed)?;
    let membership_app = app.clone();
    let index_sink: Box<dyn IndexSink> = Box::new(TauriIndexSink::new(app.clone()));
    let sink: Box<dyn EventSink> = Box::new(IndexedSink::new(
        Box::new(TauriSink::new(app)),
        Indexes::clone(&indexes),
    ));
    // 走査はファイル数に比例して時間がかかるので、画面の処理を止めないよう別のスレッドで行う
    let opened =
        tauri::async_runtime::spawn_blocking(move || open_and_scan_with(&args.path, Some(sink)))
            .await
            .map_err(|e| IpcError::Internal {
                message: e.to_string(),
            })??;
    // 呼んだウィンドウが今の Vault のウィンドウかを確かめる。ウィンドウのハンドルを得るのは画面のスレッドへの問い合わせ
    // なので、Gate のロックを持つ前に行う（ロックを持ったまま問い合わせると、閉じる処理（画面のスレッドで Gate を待つ）と
    // 互いに待ち合う）。確かめた後に閉じた・作り直したなら、下の enter で世代の違いとして断る
    let current_main = membership_app
        .get_webview_window(crate::webview_guard::MAIN_WINDOW_LABEL)
        .and_then(|w| window_identity(&w));
    if current_main != Some(caller) {
        return Err(closed());
    }
    // 走査の間・確かめの後に Vault のウィンドウが閉じられていれば、今の Vault にしない（監視は opened とともに捨てる）。
    // ここから後は、画面のスレッドを待つ処理をしない
    let Some(_gate) = gate.enter(generation) else {
        return Err(closed());
    };
    let result = install_linked(opened, &current, &watchers, &indexes, index_sink);
    // ファイルモードの登録のうち今の Vault の中のノートが変わりうるので知らせる（設計書 12.6.6）
    {
        use crate::file_mode::WindowShell;
        crate::file_mode::TauriShell(membership_app).notify_membership();
    }
    Ok(result)
}

/// ウィンドウそのものを見分ける値（Windows ではウィンドウのハンドル）。閉じたウィンドウでは None
#[cfg(windows)]
fn window_identity<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) -> Option<isize> {
    window.hwnd().ok().map(|h| h.0 as isize)
}

#[cfg(not(windows))]
fn window_identity<R: tauri::Runtime>(_window: &tauri::WebviewWindow<R>) -> Option<isize> {
    Some(0)
}

/// 開いた Vault を今の Vault にし、監視と索引をつなぐ（B4）。`opened` の監視の送り先は、`indexes` を包んだ
/// [`IndexedSink`] であること。
///
/// 索引は、監視が変更を送り始める（[`install_watched`]）より前に「作成中」にする。走査の後に起きた変更は、
/// 監視から届いた分を覚えておき、索引の作成が終わったときに当てはめる（取りこぼさない）
pub(crate) fn install_linked(
    opened: Opened,
    current: &CurrentVault,
    watchers: &Watchers,
    indexes: &Indexes,
    index_sink: Box<dyn IndexSink>,
) -> OpenVaultResult {
    let vault = Arc::clone(&opened.vault);
    let entries = opened.entries.clone();
    indexes.begin(Arc::clone(&vault));
    let result = install_watched(opened, current, watchers);
    // 索引の作成で読んだノートの指紋で、監視の写しの未計算の SHA-256 を埋める（O2）
    indexes.build_in_background(
        vault,
        entries,
        index_sink,
        Some(Watchers::clone_handle(watchers)),
    );
    result
}

/// 開いて走査した結果（`CurrentVault` に入れる前）
pub(crate) struct Opened {
    vault: Arc<Vault>,
    entries: Vec<FileEntry>,
    leftovers: Vec<crate::ipc::types::LeftoverFile>,
    /// 残ったバックアップから元の名前に戻したノート（設計書 8.3。F1）
    restored: Vec<crate::ipc::types::RestoredNote>,
    /// 監視（A4）。走査より先に始めてある。監視なしで開いたときと、始められなかったときは None
    session: Option<WatchSession>,
    /// 監視を始められなかったときの、変更の送り先（アプリのコマンドの変更だけを送る。B4）
    unwatched: Option<Arc<dyn EventSink>>,
}

/// Vault を開いて走査する（監視なし）。失敗したら今の Vault はそのまま
fn open_and_scan(path: &str) -> Result<Opened, IpcError> {
    open_and_scan_with(path, None)
}

/// Vault を開き、`sink` があれば監視を始めてから走査する（設計書 8.5）。
/// 失敗したら今の Vault・監視はそのまま（始めた監視は捨てる）
pub(crate) fn open_and_scan_with(
    path: &str,
    sink: Option<Box<dyn EventSink>>,
) -> Result<Opened, IpcError> {
    let mut vault = Vault::open(path)?;
    // Vault を開くたびに新しい番号を振る（同じフォルダを開き直しても別の番号。イベントの区別に使う）。
    // 監視（A4）はこの番号を付けてイベントを送るので、監視を始める前に振る。開いた後に失敗した
    // （今の Vault にならなかった）番号は欠番になる
    vault.info.session = NEXT_SESSION.fetch_add(1, Ordering::Relaxed);
    let vault = Arc::new(vault);
    // 置き換えの途中の強制終了で元の名前が無くなったノートを、残ったバックアップから戻す（設計書 8.3。F1）。
    // 監視と走査より前に行い、戻したノートを最初の一覧に入れる（監視の通知にはしない）
    let restored = crate::fs_ops::restore_orphan_backups(&vault);
    // 監視は初回の走査より先に始める。走査中に届いた通知は、走査の結果を監視に渡した後に当てはめる。
    // 監視を始められなくても（ネットワーク上のフォルダなど）、Vault は開く（外部の変更が届かないだけ）
    // その場合も、アプリのコマンドの変更は同じ送り先へ送る（索引の更新と app の通知。B4）
    let sink: Option<Arc<dyn EventSink>> = sink.map(Arc::from);
    let session =
        sink.as_ref().and_then(
            |sink| match start_watching(Arc::clone(&vault), Arc::clone(sink)) {
                Ok(session) => Some(session),
                Err(err) => {
                    eprintln!("Vault の監視を始められなかった: {err}");
                    None
                }
            },
        );
    let unwatched = if session.is_none() { sink } else { None };
    let scanned = vault.scan()?;
    if let Some(session) = &session {
        // 走査の直後の状態を監視の写しにする（以降の変更は必ず通知される）
        session.prepare(&scanned.entries);
    }
    // 読めなかったフォルダは契約に返す場所が無い。ログに残すだけにする
    for rel in &scanned.unreadable {
        eprintln!("Vault の中に読めなかったフォルダがある: {}", rel.0);
    }
    // 残った一時ファイル・バックアップは通常の走査とは別に、保存を許す範囲すべてから探す（A2、設計書 8.3）
    let leftovers = crate::fs_ops::find_leftovers(&vault);
    Ok(Opened {
        vault,
        entries: scanned.entries,
        leftovers,
        restored,
        session,
        unwatched,
    })
}

#[cfg(test)]
thread_local! {
    /// true の間、このスレッドで開く Vault の監視の開始を失敗させる（テスト用）
    pub(crate) static FAIL_WATCH_START: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// 監視を始める（テストでは失敗を差し込める）
fn start_watching(vault: Arc<Vault>, sink: Arc<dyn EventSink>) -> io::Result<WatchSession> {
    #[cfg(test)]
    if FAIL_WATCH_START.with(std::cell::Cell::get) {
        return Err(io::Error::other("テストで監視の開始に失敗させた"));
    }
    WatchSession::start_shared(vault, sink)
}

/// 前の Vault の監視を止め（止まるまで待つので、以降は前の Vault のイベントが届かない）、新しい Vault の
/// 監視に走査の結果を渡し、今の Vault にして、`open_vault` の戻り値を作る
pub(crate) fn install_watched(
    mut opened: Opened,
    current: &CurrentVault,
    watchers: &Watchers,
) -> OpenVaultResult {
    match (opened.session.take(), opened.unwatched.take()) {
        // 監視を始められなかった：アプリのコマンドの変更だけを送り先へ送る
        (None, Some(sink)) => watchers.switch_unwatched(Arc::clone(&opened.vault), sink),
        (session, _) => watchers.switch(session, &opened.entries),
    }
    install(opened, current)
}

/// `open_vault` と同じ処理で開き、戻り値を返す（他のモジュールのテスト用）
#[cfg(test)]
pub(crate) fn open_vault_for_test(path: &str) -> Result<OpenVaultResult, IpcError> {
    Ok(install(open_and_scan(path)?, &CurrentVault::default()))
}

/// `open_vault` と同じ処理で開き、渡した `CurrentVault` を今の Vault にする（C2 の asset のテスト用）
#[cfg(test)]
pub(crate) fn open_into_for_test(
    path: &str,
    current: &CurrentVault,
) -> Result<OpenVaultResult, IpcError> {
    Ok(install(open_and_scan(path)?, current))
}

/// Vault を開くたびに増える番号（`VaultInfo.session`）の次の値
static NEXT_SESSION: AtomicU64 = AtomicU64::new(1);

/// 開いた Vault を今の Vault にして、`open_vault` の戻り値を作る。
/// 番号（`VaultInfo.session`）は開くたびに [`open_and_scan_with`] で振ってある
fn install(opened: Opened, current: &CurrentVault) -> OpenVaultResult {
    let info = opened.vault.info().clone();
    current.set(opened.vault);
    OpenVaultResult {
        vault: info,
        entries: opened.entries,
        leftovers: opened.leftovers,
        // 索引（B2）は戻った後に裏で作るので、いつも false（できたら index-ready が届く）
        index_ready: false,
        restored: opened.restored,
    }
}

/// `std::io::Error` を契約のエラーに変換する（`path` はエラーに載せるパス）
pub fn io_error(path: &str, err: &io::Error) -> IpcError {
    // ERROR_SHARING_VIOLATION（32）・ERROR_LOCK_VIOLATION（33）
    if matches!(err.raw_os_error(), Some(32 | 33)) {
        return IpcError::InUse {
            path: VaultPath(path.into()),
        };
    }
    match err.kind() {
        io::ErrorKind::NotFound => IpcError::NotFound {
            path: VaultPath(path.into()),
        },
        io::ErrorKind::PermissionDenied => IpcError::AccessDenied { path: path.into() },
        _ => IpcError::Io {
            path: Some(path.into()),
            message: err.to_string(),
        },
    }
}

/// 検証の途中の失敗
enum Failure {
    Violation(PathViolation),
    Io(io::Error),
}

/// 比較用のキー（1 文字ずつ小文字にする。`VaultPath` と同じ規則）。
/// 名前の分類（拡張子・予約名）にだけ使う。実体の包含判定には使わない（`rel_components` を参照）
fn key(s: &str) -> String {
    s.chars().flat_map(char::to_lowercase).collect()
}

/// 拒否する側に倒した、ゆるい比較用のキー（1 文字ずつ大文字にしてから小文字にする）。
/// NTFS が同じ名前とみなす綴り（`ſ`→`S`、`ı`→`I` など）をすべて同じキーにする。
/// NTFS が別の名前とみなすもの（`k` と U+212A ケルビン記号など）も同じキーになるので、
/// 「一致したら拒否する」判定（`.obsidian`）と「一致が 1 つだけなら採用する」判定（`long_name`）にだけ使う
fn fold(s: &str) -> String {
    s.chars()
        .flat_map(char::to_uppercase)
        .flat_map(char::to_lowercase)
        .collect()
}

/// `.obsidian` か（NTFS が同じとみなす綴りも含める）。A2 の残ったファイルの探索でも使う
pub(crate) fn is_obsidian(name: &str) -> bool {
    fold(name) == OBSIDIAN
}

/// Vault からの相対パスを字面だけで検証し、正規化した要素の並びを返す（C1 の添付フォルダの設定値）。
/// [`Vault::resolve`] の前半と同じ規則（Vault の外・ドライブ指定・`..` で上に出る・使えない名前・`.obsidian`）。
/// リンク（シンボリックリンク・ジャンクション）はファイルシステムを見ないと分からないので、
/// Vault を開いていれば続けて `resolve` も通すこと
pub fn check_relative(raw: &str) -> Result<Vec<String>, PathViolation> {
    let parts = normalize(raw)?;
    if parts.iter().any(|p| is_obsidian(p)) {
        return Err(PathViolation::ObsidianFolder);
    }
    Ok(parts)
}

/// 受け取ったパスを字面だけで正規化し、要素の並びにする。
/// `\` は `/` と同じ区切りとして扱い、空の要素と `.` を除き、`..` を手前の要素と打ち消す。
/// 絶対パス・ドライブ指定・最上位より上に出る `..` は `outsideVault`、使えない名前は `invalidName`
fn normalize(raw: &str) -> Result<Vec<String>, PathViolation> {
    let unified = raw.replace('\\', "/");
    if unified.starts_with('/') {
        return Err(PathViolation::OutsideVault);
    }
    let mut parts: Vec<String> = Vec::new();
    for (index, part) in unified.split('/').enumerate() {
        match part {
            "" | "." => {}
            ".." => {
                if parts.pop().is_none() {
                    return Err(PathViolation::OutsideVault);
                }
            }
            _ => {
                if index == 0 && is_drive(part) {
                    return Err(PathViolation::OutsideVault);
                }
                check_name(part)?;
                parts.push(part.to_string());
            }
        }
    }
    Ok(parts)
}

/// 新しく付ける名前として使えるか（設計書 6.4。O1）。空白（U+0020）で始まる名前は OneDrive が同期できず
/// （同期のエラーになる）、`~$` で始まる名前は OneDrive が黙って同期しない（Office の一時ファイルの印）。
/// ノート・フォルダ・添付の作成と名前変更・別名で保存の新しい名前だけで調べる（既にあるファイルを開く・表示する
/// ための共通の検証 [`Vault::resolve`] では調べない）。OneDrive の外の Vault でも同じに拒む
///
/// あわせて、Microsoft の文書「OneDrive と SharePoint の制限」が個人用・職場または学校用の両方で使えないとする名前も
/// 拒む（設計書 6.4 の一覧）：名前全体が `.lock`・`desktop.ini`、`_vti_` を
/// どこかに含む名前（大文字・小文字を区別しない）、`゛`（U+309B）・`ဧ`（U+1027）で始まる名前（文書はフォルダの名前の
/// 制限とするが、ファイルにも当てて分けない）。予約名（`CON` など）・使えない文字・末尾の空白は、共通の検証
/// （Windows の規則）が既に拒む
pub fn check_new_name(name: &str) -> Result<(), PathViolation> {
    let lower = name.to_lowercase();
    let unsyncable = name.starts_with(' ')
        || name.starts_with(UNSYNCED_PREFIX)
        || name.starts_with(['\u{309B}', '\u{1027}'])
        || UNSYNCABLE_NAMES.contains(&lower.as_str())
        || lower.contains(UNSYNCABLE_PART);
    if unsyncable {
        Err(PathViolation::UnsyncableName)
    } else {
        Ok(())
    }
}

/// OneDrive・SharePoint で使えない名前（名前全体。小文字で比べる。[`check_new_name`]）
const UNSYNCABLE_NAMES: &[&str] = &[".lock", "desktop.ini"];

/// OneDrive・SharePoint で名前のどこにも含められない部分（小文字で比べる。[`check_new_name`]）
const UNSYNCABLE_PART: &str = "_vti_";

/// OneDrive が同期しない名前の先頭（Office の一時ファイル `~$*`）
const UNSYNCED_PREFIX: &str = "~$";

/// 添付の元の名前から、新しく付ける名前として使えない先頭（空白・`~$`）を取り除く（設計書 6.4。O1）。
/// 繰り返し現れても（`" ~$ a.png"` など）すべて取り除く
pub fn strip_unsyncable_prefix(name: &str) -> &str {
    let mut rest = name;
    loop {
        let next = rest.trim_start_matches(' ');
        let next = next.strip_prefix(UNSYNCED_PREFIX).unwrap_or(next);
        if next.len() == rest.len() {
            return rest;
        }
        rest = next;
    }
}

/// パスの実際の作成先の最後の名前を、新しく付ける名前として調べる（[`check_new_name`]）。
/// 共通の検証（[`Vault::resolve`]）と同じ正規化（空の要素・`.` を除き、`..` を打ち消す）をした後の最後の要素を
/// 調べる（`~$a/.`・`~$a/`・`~$a/子/..` は `~$a` を作るので拒む）。
/// 拒むときは `invalidPath`（`unsyncableName`。`path` は受け取った引数のまま）。正規化できないパスは
/// ここでは拒まない（共通の検証が拒む）
pub fn check_new_entry_name(path: &VaultPath) -> Result<(), IpcError> {
    check_new_entry_name_as(path, &path.0)
}

/// [`check_new_entry_name`] の、調べるパス（実際の作成先。`create_note` の拡張子を補ったものなど）と、拒むときに
/// `path` として返す文字列（呼び出し元から受け取った引数のまま）を分けたもの
pub fn check_new_entry_name_as(path: &VaultPath, reported: &str) -> Result<(), IpcError> {
    let Ok(parts) = normalize(&path.0) else {
        return Ok(());
    };
    let Some(name) = parts.last() else {
        return Ok(());
    };
    check_new_name(name).map_err(|violation| IpcError::InvalidPath {
        path: reported.to_string(),
        violation,
    })
}

/// `C:` で始まる要素（ドライブ指定）か
fn is_drive(part: &str) -> bool {
    let mut chars = part.chars();
    matches!((chars.next(), chars.next()), (Some(d), Some(':')) if d.is_ascii_alphabetic())
}

/// 1 つの名前が Windows のファイル名として使えるか。`:`（代替データストリーム）も拒否する
fn check_name(name: &str) -> Result<(), PathViolation> {
    let bad_char = name
        .chars()
        .any(|c| c < ' ' || FORBIDDEN_CHARS.contains(&c));
    let bad_end = name.ends_with('.') || name.ends_with(' ');
    let too_long = name.encode_utf16().count() > MAX_NAME_UTF16;
    // 予約名は、最初の `.` より前（後ろの空白を除く）で判定する（`CON.md`・`nul .txt` も使えない）
    let stem = name.split('.').next().unwrap_or(name).trim_end();
    let reserved = RESERVED_NAMES.iter().any(|r| key(r) == key(stem));
    if bad_char || bad_end || too_long || reserved {
        Err(PathViolation::InvalidName)
    } else {
        Ok(())
    }
}

/// `root` からの相対の要素の並び。`path` が `root` の外なら None（安全のための包含判定）。
///
/// 両方とも `fs::canonicalize` で正規化した実体のパスであること。正規化したパスは、ファイルシステムに
/// 記録されている綴りそのもの（`GetFinalPathNameByHandleW`）なので、同じフォルダなら綴りは完全に一致する。
/// そのため **要素を完全一致で比べる**（大文字・小文字も区別する）。Unicode の小文字化で比べると、
/// NTFS が別のフォルダとして持てる `k` と `K`（U+212A）を同じとみなし、Vault の外に出られてしまう。
/// 開いた後に Vault のフォルダ名の大文字・小文字が変えられた場合は、すべて外と判定する（安全側）
fn rel_components(root: &Path, path: &Path) -> Option<Vec<String>> {
    let mut path_parts = path.components();
    for root_part in root.components() {
        let part = path_parts.next()?;
        if root_part.as_os_str() != part.as_os_str() {
            return None;
        }
    }
    path_parts
        .map(|c| match c {
            Component::Normal(name) => name.to_str().map(str::to_string),
            _ => None,
        })
        .collect()
}

/// フォルダの中で `name` に当たる実在の（長い）名前を探す。
/// 完全一致があればそれ、無ければ大文字・小文字を区別しない一致（`fold`）がちょうど 1 つのときだけそれを返す。
/// 候補が 0 個（8.3 形式の短い名前など）や 2 個以上（`k` と U+212A など）なら None（呼び出し元が拒否する）
pub(crate) fn long_name(dir: &Path, name: &str) -> io::Result<Option<String>> {
    let wanted = fold(name);
    let mut candidates = Vec::new();
    for item in fs::read_dir(dir)? {
        let item = item?;
        if let Some(found) = item.file_name().to_str() {
            if found == name {
                return Ok(Some(found.to_string()));
            }
            if fold(found) == wanted {
                candidates.push(found.to_string());
            }
        }
    }
    Ok(if candidates.len() == 1 {
        candidates.pop()
    } else {
        None
    })
}

/// 表示用の絶対パス（`\\?\` を外す）
fn display_path(path: &Path) -> Option<String> {
    let s = path.to_str()?;
    Some(if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        s.to_string()
    })
}

#[cfg(test)]
mod tests;
