//! 画像の表示用の asset プロトコル（C2、設計書 6.2・10 章）
//!
//! Tauri 組み込みの asset プロトコル（`assetProtocol`）は、許可範囲を glob で決めるだけで、
//! A1 の共通のパス検証（ジャンクション・シンボリックリンクで Vault の外に出ない、`.obsidian` の
//! ゆるい比較など）を通せない。そこで同じ名前 `asset` のプロトコルを自前で登録し、
//! **読み込みのたびに** [`Vault::resolve_absolute`] を通してから、検証済みの実体のパスを読む。
//!
//! - 許可範囲：開いている Vault（`CurrentVault`）の中だけ。要求のたびに今の Vault を読むので、
//!   `open_vault` で Vault を切り替えると許可範囲も同時に切り替わる。Vault を開いていなければすべて拒否する。
//! - 形式：設計書 10 章の画像（PNG・JPEG・GIF・WebP・SVG・BMP）だけ。拡張子は要求した名前と実体の両方で見る。
//! - URL：画面は `@tauri-apps/api/core` の `convertFileSrc(絶対パス)`（既定のプロトコル名が `asset`）で作る。
//!   Windows では `http://asset.localhost/<URI エンコードした絶対パス>` になり、CSP の `img-src` の
//!   `http://asset.localhost` に当たる（設計書 6.1 (1)）。
//! - 応答：拒否・Vault の外・`.obsidian`・形式違いは 403、無いものは 404。本文には理由を書かない。

use std::borrow::Cow;
use std::path::Path;

use tauri::http::{header, Method, Request, Response, StatusCode};
use tauri::{Manager, Runtime, UriSchemeContext, UriSchemeResponder};

use crate::ipc::IpcError;
use crate::vault::{CurrentVault, PathUse};

/// プロトコルの名前（`convertFileSrc` の既定と同じ）
pub const SCHEME: &str = "asset";

/// 表示を許す画像の拡張子（小文字）と Content-Type（設計書 10 章）
const IMAGE_TYPES: &[(&str, &str)] = &[
    ("png", "image/png"),
    ("jpg", "image/jpeg"),
    ("jpeg", "image/jpeg"),
    ("gif", "image/gif"),
    ("webp", "image/webp"),
    ("svg", "image/svg+xml"),
    ("bmp", "image/bmp"),
];

/// 画像に付ける CSP。`<img>` の SVG はスクリプトを実行しないが、念のため何も読み込ませない
const IMAGE_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";

/// Tauri に登録するプロトコルの処理。ファイルの読み込みは画面の処理を止めないよう別のスレッドで行う
pub fn handle<R: Runtime>(
    ctx: UriSchemeContext<'_, R>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let app = ctx.app_handle().clone();
    let label = ctx.webview_label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        // 要求した WebView のラベルごとに許可範囲を別々に判定する（設計書 12.6.5）
        let response = if label == crate::file_mode::FILE_WINDOW_LABEL {
            let file_mode = app.state::<crate::file_mode::FileMode>();
            respond_file(&file_mode, request.method(), request.uri().path())
        } else if label == crate::webview_guard::MAIN_WINDOW_LABEL {
            let current = app.state::<CurrentVault>();
            respond(&current, request.method(), request.uri().path())
        } else {
            status_only(StatusCode::FORBIDDEN)
        };
        responder.respond(response);
    });
}

/// ファイルモードのウィンドウの要求 1 件に応える：登録したファイルの範囲（親フォルダとその下）の画像だけ。
/// 範囲の下のシンボリックリンク・ジャンクションはたどらない（設計書 12.6.5）
pub fn respond_file(
    file_mode: &crate::file_mode::FileMode,
    method: &Method,
    path: &str,
) -> Response<Cow<'static, [u8]>> {
    if method != Method::GET && method != Method::HEAD {
        return status_only(StatusCode::METHOD_NOT_ALLOWED);
    }
    let load = || -> Result<(Vec<u8>, &'static str), StatusCode> {
        let raw = path.strip_prefix('/').unwrap_or(path);
        let decoded = percent_decode(raw).ok_or(StatusCode::BAD_REQUEST)?;
        let requested = Path::new(&decoded);
        let mime = image_type(requested).ok_or(StatusCode::FORBIDDEN)?;
        let real = file_mode.asset_path(requested).ok_or_else(|| {
            log_debug(&format!(
                "ファイルモードの範囲の外なので拒否した: {decoded}"
            ));
            StatusCode::FORBIDDEN
        })?;
        if !real.is_file() {
            return Err(StatusCode::NOT_FOUND);
        }
        let bytes = std::fs::read(&real).map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => StatusCode::NOT_FOUND,
            std::io::ErrorKind::PermissionDenied => StatusCode::FORBIDDEN,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        })?;
        Ok((bytes, mime))
    };
    match load() {
        Ok(found) => image_response(method, found),
        Err(status) => status_only(status),
    }
}

/// 画像の応答を作る
fn image_response(
    method: &Method,
    (bytes, mime): (Vec<u8>, &'static str),
) -> Response<Cow<'static, [u8]>> {
    let body: Cow<'static, [u8]> = if method == Method::HEAD {
        Cow::Borrowed(&[])
    } else {
        Cow::Owned(bytes)
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CONTENT_SECURITY_POLICY, IMAGE_CSP)
        .header(header::CACHE_CONTROL, "no-store")
        .body(body)
        .unwrap_or_else(|_| status_only(StatusCode::INTERNAL_SERVER_ERROR))
}

/// 要求 1 件に応える（`path` は URL のパスの部分。先頭の `/` の後ろが URI エンコードした絶対パス）
pub fn respond(
    current: &CurrentVault,
    method: &Method,
    path: &str,
) -> Response<Cow<'static, [u8]>> {
    if method != Method::GET && method != Method::HEAD {
        return status_only(StatusCode::METHOD_NOT_ALLOWED);
    }
    match load(current, path) {
        // 外部で書き換えられた画像をすぐ表示し直せるよう、残さない（no-store）
        Ok(found) => image_response(method, found),
        Err(status) => status_only(status),
    }
}

/// 検証を通して画像を読む。拒否・失敗は応答の状態コードで返す
fn load(current: &CurrentVault, path: &str) -> Result<(Vec<u8>, &'static str), StatusCode> {
    let raw = path.strip_prefix('/').unwrap_or(path);
    let decoded = percent_decode(raw).ok_or(StatusCode::BAD_REQUEST)?;
    let vault = current.get().map_err(|e| reject(&decoded, &e))?;
    let requested = Path::new(&decoded);
    // 要求した名前（リンクならリンクの名前）と、辿った先の実体の両方が画像の拡張子であること
    let mime = image_type(requested).ok_or_else(|| {
        log_debug(&format!("画像でないので拒否した: {decoded}"));
        StatusCode::FORBIDDEN
    })?;
    let resolved = vault
        .resolve_absolute(requested, PathUse::Access)
        .map_err(|e| reject(&decoded, &e))?;
    if image_type(&resolved.real).is_none() {
        log_debug(&format!("リンク先が画像でないので拒否した: {decoded}"));
        return Err(StatusCode::FORBIDDEN);
    }
    let bytes = std::fs::read(&resolved.real).map_err(|e| {
        let status = match e.kind() {
            std::io::ErrorKind::NotFound => StatusCode::NOT_FOUND,
            std::io::ErrorKind::PermissionDenied => StatusCode::FORBIDDEN,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        };
        log_debug(&format!("画像を読めなかった: {decoded}: {e}"));
        status
    })?;
    Ok((bytes, mime))
}

/// 契約のエラーを状態コードにする
fn reject(path: &str, err: &IpcError) -> StatusCode {
    log_debug(&format!("asset の要求を拒否した: {path}: {err:?}"));
    match err {
        IpcError::NotFound { .. } => StatusCode::NOT_FOUND,
        IpcError::NoVault | IpcError::InvalidPath { .. } | IpcError::AccessDenied { .. } => {
            StatusCode::FORBIDDEN
        }
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

/// 名前が表示できる画像の拡張子か（設計書 10 章。ファイルモードの画像の保存・解決にも使う）
pub fn is_image_name(name: &str) -> bool {
    image_type(Path::new(name)).is_some()
}

/// 拡張子から画像の Content-Type を求める（画像でなければ None）
fn image_type(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    IMAGE_TYPES
        .iter()
        .find(|(e, _)| *e == ext)
        .map(|(_, mime)| *mime)
}

fn status_only(status: StatusCode) -> Response<Cow<'static, [u8]>> {
    let mut response = Response::new(Cow::Borrowed(&[][..]));
    *response.status_mut() = status;
    response
}

/// URI の `%XX` を戻す（UTF-8 として読めなければ None）
fn percent_decode(text: &str) -> Option<String> {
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

/// 開発時だけ標準エラーに出す（拒否したパスは開発時の確認に使う）
fn log_debug(message: &str) {
    if cfg!(debug_assertions) {
        eprintln!("[asset] {message}");
    }
}

#[cfg(test)]
mod tests;
