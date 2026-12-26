//! ファイルモードで開けるファイルの確かめ（設計書 12.6.4「開けるファイル」）
//!
//! - 絶対パス。デバイスの名前空間（`\\.\…`・`\\?\GLOBALROOT…` など）は断る。`\\?\C:\…`・`\\?\UNC\…` は普通の形に直す。
//! - 名前が `.md` で終わる（大文字・小文字を区別しない）。ファイルへのシンボリックリンクは、リンクの名前と実体の名前の
//!   両方が `.md` で終わること。
//! - 実在するふつうのファイル。実体のパス（`fs::canonicalize`。Windows では `GetFinalPathNameByHandleW`）に
//!   `.obsidian` という要素が無い（N-05）。
//! - ネットワーク上のパスは断らない（利用者が自分で開いたため。F-01 と同じく保証対象外）。

use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf, Prefix};

use crate::ipc::file_mode::{FilePath, OpenProblemReason};
use crate::vault::is_obsidian;

/// 開けると確かめたファイル
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Openable {
    /// 表示用の絶対パス（`\\?\` を付けない）
    pub display: FilePath,
    /// 実体の絶対パス（`\\?\` の形）
    pub real: PathBuf,
    /// 実体の親フォルダ（`\\?\` の形）
    pub parent: PathBuf,
    /// 実体の名前
    pub name: String,
}

/// 名前が `.md` で終わるか（大文字・小文字を区別しない）
pub fn is_md_name(name: &str) -> bool {
    name.len() > 3
        && name
            .get(name.len() - 3..)
            .is_some_and(|ext| ext.eq_ignore_ascii_case(".md"))
}

/// 受け取ったパスの形を確かめ、普通の形（`\\?\` を外したもの）の絶対パスにする
pub fn plain_absolute(raw: &str) -> Result<PathBuf, OpenProblemReason> {
    if raw.trim().is_empty() || raw.contains('\0') {
        return Err(OpenProblemReason::InvalidPath);
    }
    let path = Path::new(raw);
    let plain = match path.components().next() {
        Some(Component::Prefix(prefix)) => match prefix.kind() {
            Prefix::Disk(_) | Prefix::UNC(..) => path.to_path_buf(),
            Prefix::VerbatimDisk(_) => PathBuf::from(&raw[4..]),
            Prefix::VerbatimUNC(..) => PathBuf::from(format!(r"\\{}", &raw[8..])),
            // `\\.\…`（デバイス）・`\\?\GLOBALROOT…`・`\\?\Volume{…}` などは扱わない
            Prefix::DeviceNS(_) | Prefix::Verbatim(_) => {
                return Err(OpenProblemReason::InvalidPath)
            }
        },
        _ => return Err(OpenProblemReason::InvalidPath),
    };
    if !plain.is_absolute() {
        return Err(OpenProblemReason::InvalidPath);
    }
    Ok(plain)
}

/// 実体のパス（`\\?\` の形）を表示用の形にする。UTF-8 で表せなければ None
pub fn display_of(real: &Path) -> Option<String> {
    let s = real.to_str()?;
    Some(if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        s.to_string()
    })
}

/// 実体のパスに `.obsidian` という要素があるか
pub fn has_obsidian(path: &Path) -> bool {
    path.components().any(|c| match c {
        Component::Normal(name) => name.to_str().is_some_and(is_obsidian),
        _ => false,
    })
}

fn last_name(path: &Path) -> Option<String> {
    path.file_name()?.to_str().map(str::to_string)
}

/// 起動の引数・2 つ目の起動・リンク・開くダイアログのパスを確かめる
pub fn check_openable(raw: &str) -> Result<Openable, OpenProblemReason> {
    let plain = plain_absolute(raw)?;
    let given_name = last_name(&plain).ok_or(OpenProblemReason::InvalidPath)?;
    if !is_md_name(&given_name) {
        return Err(OpenProblemReason::NotMarkdown);
    }
    let meta = fs::metadata(&plain).map_err(|e| problem_of(&e))?;
    if meta.is_dir() {
        return Err(OpenProblemReason::IsFolder);
    }
    if !meta.is_file() {
        return Err(OpenProblemReason::NotMarkdown);
    }
    let real = fs::canonicalize(&plain).map_err(|e| problem_of(&e))?;
    if has_obsidian(&real) {
        return Err(OpenProblemReason::ObsidianFolder);
    }
    let name = last_name(&real).ok_or(OpenProblemReason::InvalidPath)?;
    if !is_md_name(&name) {
        return Err(OpenProblemReason::NotMarkdown);
    }
    let parent = real
        .parent()
        .map(Path::to_path_buf)
        .ok_or(OpenProblemReason::InvalidPath)?;
    let display = display_of(&real).ok_or(OpenProblemReason::InvalidPath)?;
    Ok(Openable {
        display: FilePath(display),
        real,
        parent,
        name,
    })
}

/// 新しく作る・別名で保存する先（実在しなくてよい。親フォルダは実在する）を確かめる。
/// 名前が `.md` で終わらなければ `.md` を付ける（`append_ext`）。新しく付ける名前の規則（設計書 6.4）も当てる
pub fn check_new_target(raw: &str, append_ext: bool) -> Result<Openable, OpenProblemReason> {
    let mut plain = plain_absolute(raw)?;
    let mut name = last_name(&plain).ok_or(OpenProblemReason::InvalidPath)?;
    if !is_md_name(&name) {
        // 拡張子が無いときだけ `.md` を補う。`.md` 以外の拡張子（`memo.txt` など）は断る
        if !append_ext || name.contains('.') {
            return Err(OpenProblemReason::NotMarkdown);
        }
        name.push_str(".md");
        plain.set_file_name(&name);
    }
    if crate::vault::check_relative(&name).as_deref() != Ok(std::slice::from_ref(&name)) {
        return Err(OpenProblemReason::InvalidPath);
    }
    if crate::vault::check_new_name(&name).is_err() {
        return Err(OpenProblemReason::InvalidPath);
    }
    let parent = plain.parent().ok_or(OpenProblemReason::InvalidPath)?;
    let parent = fs::canonicalize(parent).map_err(|e| problem_of(&e))?;
    if !parent.is_dir() {
        return Err(OpenProblemReason::NotFound);
    }
    if has_obsidian(&parent) {
        return Err(OpenProblemReason::ObsidianFolder);
    }
    let real = parent.join(&name);
    // 既にあれば、実体で確かめる（リンクなら実体の名前・場所）
    if let Ok(meta) = fs::symlink_metadata(&real) {
        if meta.is_dir() {
            return Err(OpenProblemReason::IsFolder);
        }
        let existing = check_openable(&display_of(&real).ok_or(OpenProblemReason::InvalidPath)?)?;
        return Ok(existing);
    }
    let display = display_of(&real).ok_or(OpenProblemReason::InvalidPath)?;
    Ok(Openable {
        display: FilePath(display),
        real,
        parent,
        name,
    })
}

/// 入出力のエラーを開けなかった理由にする
pub fn problem_of(err: &io::Error) -> OpenProblemReason {
    match err.kind() {
        io::ErrorKind::NotFound => OpenProblemReason::NotFound,
        _ => match err.raw_os_error() {
            // ERROR_PATH_NOT_FOUND・ERROR_INVALID_NAME・ERROR_BAD_NETPATH・ERROR_BAD_NET_NAME
            Some(3) | Some(53) | Some(67) => OpenProblemReason::NotFound,
            Some(123) => OpenProblemReason::InvalidPath,
            _ => OpenProblemReason::Unreadable,
        },
    }
}

/// パスの比較のキー（1 文字ずつ小文字にしたもの。IPC 契約 3.1）
pub fn path_key(s: &str) -> String {
    s.chars().flat_map(char::to_lowercase).collect()
}
