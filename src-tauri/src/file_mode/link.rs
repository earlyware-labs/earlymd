//! ノートの内容から求めるパスの解決（設計書 12.6.5・12.6.14）
//!
//! リンク・画像・添付・asset の要求のパスは、ノートの内容によって決まる。ノートの内容によってネットワーク上の場所へ
//! 新しくつながないよう（N-01）、次のように解決する。
//!
//! 1. リンク元の実体のパス（利用者が開いたもの。`canonicalize` 済みでリンクを含まない）を起点に、**字面だけで**
//!    正規化する（`..` は字面で打ち消す。ドライブ・UNC の共有の最上位より上には上がらない）。絶対パス・スキームのあるもの
//!    はファイルシステムに触る前に断る。
//! 2. 起点の親フォルダとその祖先（字面で上がった先を含む）は、利用者が開いた実体のパスの一部なのでたどってよい。
//!    そこから下へ降りる要素は 1 つずつ、リンク先をたどらずに（`fs::symlink_metadata`。Windows の std は
//!    `FILE_FLAG_OPEN_REPARSE_POINT` で開いて属性だけを読む）調べ、名前の転送先を持つ再解析ポイント
//!    （シンボリックリンク・ジャンクション・マウントポイント。std の `is_symlink` が真になるもの）なら断る。
//!    OneDrive のクラウドのファイル・フォルダの再解析ポイントは名前の転送先を持たないので断らない。

use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

use crate::ipc::file_mode::LinkUnsupportedReason;

/// 解決したリンク
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedTarget {
    /// 実体の絶対パス（起点と同じ形。`\\?\` の形）
    pub path: PathBuf,
    /// リンク元の親フォルダとその下にあるか（画像・添付はこれが真のものだけ）
    pub within_scope: bool,
    /// `#` 以降の見出し
    pub heading: Option<String>,
}

/// 解決の失敗
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinkFailure {
    NotFound,
    Unsupported(LinkUnsupportedReason),
    Io(String),
}

/// `#` 以降を見出しとして切り離す
pub fn split_heading(target: &str) -> (&str, Option<String>) {
    match target.split_once('#') {
        Some((path, heading)) => (
            path,
            (!heading.is_empty())
                .then(|| percent_decode(heading).unwrap_or_else(|| heading.into())),
        ),
        None => (target, None),
    }
}

/// `%XX` を戻す（UTF-8 として読めなければ None）
pub fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// スキーム（`http:`・`file:`・`C:` など）で始まるか
fn has_scheme(s: &str) -> bool {
    let Some((scheme, _)) = s.split_once(':') else {
        return false;
    };
    let mut chars = scheme.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphabetic())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
}

/// リンクの宛先（見出しを除いた、URL エンコードのままの文字列）を、リンク元の親フォルダ `base` から字面で正規化した
/// 要素の並びにする。返すのは（最上位の部分、正規化した通常の要素の並び）
pub fn lexical_target(base: &Path, raw: &str) -> Result<(PathBuf, Vec<String>), LinkFailure> {
    let unsupported = |r| LinkFailure::Unsupported(r);
    let raw = raw.trim();
    if raw.is_empty() || has_scheme(raw) || raw.starts_with('/') || raw.starts_with('\\') {
        return Err(unsupported(LinkUnsupportedReason::Absolute));
    }
    let decoded = percent_decode(raw).ok_or(unsupported(LinkUnsupportedReason::Absolute))?;
    if decoded.contains('\0')
        || decoded.contains(':')
        || decoded.starts_with('/')
        || decoded.starts_with('\\')
    {
        return Err(unsupported(LinkUnsupportedReason::Absolute));
    }
    let (root, mut parts) = split_root(base)?;
    for part in decoded.split(['/', '\\']) {
        match part {
            "" | "." => {}
            ".." => {
                // 最上位（ドライブ・共有）より上へは上がらない
                parts.pop();
            }
            name => parts.push(name.to_string()),
        }
    }
    Ok((root, parts))
}

/// 絶対パスを、最上位の部分（`\\?\C:\` など）と通常の要素の並びに分ける
pub fn split_root(path: &Path) -> Result<(PathBuf, Vec<String>), LinkFailure> {
    let mut root = PathBuf::new();
    let mut parts = Vec::new();
    for c in path.components() {
        match c {
            Component::Prefix(_) | Component::RootDir => root.push(c.as_os_str()),
            Component::Normal(name) => parts.push(
                name.to_str()
                    .ok_or(LinkFailure::Unsupported(LinkUnsupportedReason::Absolute))?
                    .to_string(),
            ),
            Component::CurDir | Component::ParentDir => {
                return Err(LinkFailure::Unsupported(LinkUnsupportedReason::Absolute))
            }
        }
    }
    if root.as_os_str().is_empty() {
        return Err(LinkFailure::Unsupported(LinkUnsupportedReason::Absolute));
    }
    Ok((root, parts))
}

/// 字面で求めた要素の並び `parts` を、起点の親フォルダ `base_parts` と比べ、共通の部分から下の要素を 1 つずつ
/// リンク先をたどらずに調べる。名前の転送先を持つ再解析ポイントがあれば断る。最後の要素が無ければ `NotFound`
pub fn walk_without_reparse(
    root: &Path,
    base_parts: &[String],
    parts: &[String],
) -> Result<PathBuf, LinkFailure> {
    // 利用者が開いた実体のパス（正規化済みで実在の綴り）と、綴りまで同じ要素だけを「たどってよい祖先」とする。
    // Unicode の小文字化で同じとみなすと、NTFS では別の名前（`k` と U+212A など）の別のフォルダを祖先として
    // 扱ってしまうため、完全一致で比べる
    let common = base_parts
        .iter()
        .zip(parts)
        .take_while(|(a, b)| a == b)
        .count();
    let mut current = root.to_path_buf();
    for (i, part) in parts.iter().enumerate() {
        if i < common {
            // 起点の親フォルダとその祖先：利用者が開いた実体のパスの一部。名前は同じでも、開いた後に再解析ポイント
            // （範囲の外・UNC を指すジャンクションなど）へ差し替えられていれば、たどらずに断る（リンク先を問い合わせない。
            // read/save の plain_file_state と同じ確かめ）
            current.push(part);
            match fs::symlink_metadata(&current) {
                Ok(meta) if meta.file_type().is_symlink() || !meta.is_dir() => {
                    return Err(LinkFailure::Unsupported(
                        LinkUnsupportedReason::ReparsePoint,
                    ))
                }
                Ok(_) => {}
                Err(e) if e.kind() == io::ErrorKind::NotFound => return Err(LinkFailure::NotFound),
                Err(e) => match e.raw_os_error() {
                    Some(3) | Some(123) => return Err(LinkFailure::NotFound),
                    _ => return Err(LinkFailure::Io(e.to_string())),
                },
            }
            continue;
        }
        // 実在の長い名前で確かめる（8.3 形式の短い名前で `.obsidian` を指されないように。候補が無い・2 つ以上なら
        // 断る）。フォルダの名前の列挙だけで、中身は読まない
        let long = match crate::vault::long_name(&current, part) {
            Ok(Some(long)) => long,
            Ok(None) => return Err(LinkFailure::NotFound),
            Err(e) => {
                return match e.raw_os_error() {
                    Some(2) | Some(3) | Some(123) => Err(LinkFailure::NotFound),
                    _ if e.kind() == io::ErrorKind::NotFound => Err(LinkFailure::NotFound),
                    _ => Err(LinkFailure::Io(e.to_string())),
                }
            }
        };
        if crate::vault::is_obsidian(&long) {
            return Err(LinkFailure::Unsupported(
                LinkUnsupportedReason::ObsidianFolder,
            ));
        }
        current.push(&long);
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(LinkFailure::Unsupported(
                    LinkUnsupportedReason::ReparsePoint,
                ))
            }
            Ok(_) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Err(LinkFailure::NotFound),
            Err(e) => match e.raw_os_error() {
                Some(3) | Some(123) => return Err(LinkFailure::NotFound),
                _ => return Err(LinkFailure::Io(e.to_string())),
            },
        }
    }
    Ok(current)
}

/// リンク元の親フォルダ `base`（実体のパス）からリンクを解決する。
/// `try_md`：Markdown リンクの規則（`.md` で終わらなければ `.md` を付けて探し、無ければそのままの名前。L-07・11.3）
pub fn resolve(base: &Path, target: &str, try_md: bool) -> Result<ResolvedTarget, LinkFailure> {
    let (raw, heading) = split_heading(target);
    let (root, parts) = lexical_target(base, raw)?;
    if parts.is_empty() {
        return Err(LinkFailure::Unsupported(LinkUnsupportedReason::WrongKind));
    }
    if parts.iter().any(|p| crate::vault::is_obsidian(p)) {
        return Err(LinkFailure::Unsupported(
            LinkUnsupportedReason::ObsidianFolder,
        ));
    }
    let (_, base_parts) = split_root(base)?;
    let mut candidates = Vec::new();
    if try_md {
        let last = parts.last().map(String::as_str).unwrap_or_default();
        if !super::check::is_md_name(last) {
            let mut with_md = parts.clone();
            if let Some(l) = with_md.last_mut() {
                l.push_str(".md");
            }
            candidates.push(with_md);
        }
    }
    candidates.push(parts);
    let mut last_err = LinkFailure::NotFound;
    for cand in candidates {
        match walk_without_reparse(&root, &base_parts, &cand) {
            Ok(path) => {
                // 範囲（リンク元の親フォルダとその下）にあるかは、実在の長い名前にそろえた後の実体で、検証済みの
                // 親フォルダと綴りの完全一致で比べる（`../docs/p.png` を同じ `Docs` として扱う）
                let (_, resolved_parts) = split_root(&path)?;
                let within_scope = resolved_parts.len() > base_parts.len()
                    && base_parts.iter().zip(&resolved_parts).all(|(a, b)| a == b);
                return Ok(ResolvedTarget {
                    path,
                    within_scope,
                    heading,
                });
            }
            Err(LinkFailure::NotFound) => continue,
            Err(e) => last_err = e,
        }
    }
    Err(last_err)
}

/// asset の要求のパス `requested`（絶対パス）が、範囲 `scope`（親フォルダの実体のパス）の下にあれば、たどらずに確かめた
/// 実体のパスを返す
pub fn within(scope: &Path, requested: &Path) -> Result<PathBuf, LinkFailure> {
    let (root_s, scope_parts) = split_root(scope)?;
    let (root_r, req_parts) = split_root(requested)?;
    // 最上位（ドライブ・UNC の共有）は ASCII の大文字・小文字だけを区別しない。その下は綴りの完全一致
    let plain = |p: &Path| super::check::display_of(p);
    let same_root = match (plain(&root_s), plain(&root_r)) {
        (Some(a), Some(b)) => a.eq_ignore_ascii_case(&b),
        _ => false,
    };
    if !same_root {
        return Err(LinkFailure::Unsupported(LinkUnsupportedReason::Outside));
    }
    let inside = req_parts.len() > scope_parts.len()
        && scope_parts.iter().zip(&req_parts).all(|(a, b)| a == b);
    if !inside
        || req_parts
            .iter()
            .any(|p| crate::vault::is_obsidian(p) || p == "..")
    {
        return Err(LinkFailure::Unsupported(LinkUnsupportedReason::Outside));
    }
    walk_without_reparse(&root_s, &scope_parts, &req_parts)
}
