//! asset プロトコルの単体テスト（C2）。
//!
//! ファイルはテスト用の一時フォルダ（`%TEMP%\earlymd-c2-asset-*`）に作り、終わったら消す。
//! ジャンクションは権限なしで作れるので、作れなければ失敗にする。

use super::*;
use crate::vault::open_into_for_test;
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};

static COUNTER: AtomicUsize = AtomicUsize::new(0);

/// PNG の先頭 8 バイト（中身はテストで比べるだけ）
const PNG: &[u8] = b"\x89PNG\r\n\x1a\nimage";

/// 一時フォルダ。`vault_a`・`vault_b`（Vault）と `outside`（Vault の外）を作る。落とすと全体を消す
struct Sandbox {
    base: PathBuf,
}

impl Sandbox {
    fn new() -> Self {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let base = std::env::temp_dir().join(format!(
            "earlymd-c2-asset-{}-{}-{nanos}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::SeqCst)
        ));
        for dir in ["vault_a", "vault_b", "outside"] {
            fs::create_dir_all(base.join(dir)).unwrap();
        }
        Sandbox { base }
    }

    fn path(&self, rel: &str) -> PathBuf {
        self.base.join(rel.replace('/', "\\"))
    }

    fn write(&self, rel: &str, bytes: &[u8]) {
        let path = self.path(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    fn junction(&self, link: &str, target: &str) {
        let out = Command::new("cmd")
            .arg("/C")
            .arg("mklink")
            .arg("/J")
            .arg(self.path(link))
            .arg(self.path(target))
            .output()
            .expect("mklink を実行できる");
        assert!(
            out.status.success(),
            "ジャンクションを作れない：{}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    /// Vault を開いて今の Vault にする
    fn open(&self, rel: &str, current: &CurrentVault) {
        open_into_for_test(self.path(rel).to_str().unwrap(), current).unwrap();
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}

/// 画面の `convertFileSrc` と同じく、絶対パスを encodeURIComponent した URL のパス部分を作る
fn url_path(path: &Path) -> String {
    let mut out = String::from("/");
    for b in path.to_str().unwrap().bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn get(current: &CurrentVault, path: &Path) -> Response<Cow<'static, [u8]>> {
    respond(current, &Method::GET, &url_path(path))
}

#[test]
fn serves_image_inside_vault() {
    let sb = Sandbox::new();
    sb.write("vault_a/attachments/画像 1.png", PNG);
    let current = CurrentVault::default();
    sb.open("vault_a", &current);

    let res = get(&current, &sb.path("vault_a/attachments/画像 1.png"));
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.body().as_ref(), PNG);
    assert_eq!(res.headers()[header::CONTENT_TYPE], "image/png");
    assert_eq!(res.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
    assert!(res.headers().contains_key(header::CONTENT_SECURITY_POLICY));

    // 拡張子の大文字・小文字は問わない。SVG も画像として返す
    sb.write("vault_a/b.SVG", b"<svg/>");
    let res = get(&current, &sb.path("vault_a/b.SVG"));
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.headers()[header::CONTENT_TYPE], "image/svg+xml");

    // HEAD は本文なし
    let res = respond(
        &current,
        &Method::HEAD,
        &url_path(&sb.path("vault_a/b.SVG")),
    );
    assert_eq!(res.status(), StatusCode::OK);
    assert!(res.body().is_empty());
}

#[test]
fn rejects_without_vault() {
    let sb = Sandbox::new();
    sb.write("vault_a/a.png", PNG);
    let current = CurrentVault::default();
    assert_eq!(
        get(&current, &sb.path("vault_a/a.png")).status(),
        StatusCode::FORBIDDEN
    );
}

#[test]
fn rejects_outside_vault() {
    let sb = Sandbox::new();
    sb.write("vault_a/a.png", PNG);
    sb.write("outside/secret.png", PNG);
    let current = CurrentVault::default();
    sb.open("vault_a", &current);

    // Vault の外の絶対パス
    let res = get(&current, &sb.path("outside/secret.png"));
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    assert!(res.body().is_empty(), "本文に中身や理由を載せない");
    // `..` で外に出る
    let dotted = sb
        .path("vault_a")
        .join("..")
        .join("outside")
        .join("secret.png");
    assert_eq!(get(&current, &dotted).status(), StatusCode::FORBIDDEN);
    // `/` 区切りで `..` を書いても同じ
    let slashed = format!(
        "{}/../outside/secret.png",
        sb.path("vault_a").to_str().unwrap()
    );
    assert_eq!(
        get(&current, Path::new(&slashed)).status(),
        StatusCode::FORBIDDEN
    );
    // 相対パス・空のパス
    assert_eq!(
        respond(&current, &Method::GET, "/a.png").status(),
        StatusCode::FORBIDDEN
    );
    assert_ne!(
        respond(&current, &Method::GET, "/").status(),
        StatusCode::OK
    );
}

#[test]
fn rejects_obsidian_folder() {
    let sb = Sandbox::new();
    sb.write("vault_a/.obsidian/icon.png", PNG);
    sb.write("vault_a/sub/.Obsidian/x.png", PNG);
    let current = CurrentVault::default();
    sb.open("vault_a", &current);
    for rel in ["vault_a/.obsidian/icon.png", "vault_a/sub/.Obsidian/x.png"] {
        assert_eq!(
            get(&current, &sb.path(rel)).status(),
            StatusCode::FORBIDDEN,
            "{rel}"
        );
    }
}

#[test]
fn rejects_through_junction() {
    let sb = Sandbox::new();
    sb.write("outside/secret.png", PNG);
    sb.write("vault_a/.obsidian/icon.png", PNG);
    sb.write("vault_a/real/ok.png", PNG);
    // Vault の外を指すジャンクションと、.obsidian を指すジャンクション
    sb.junction("vault_a/to_outside", "outside");
    sb.junction("vault_a/to_obsidian", "vault_a/.obsidian");
    // Vault の中を指すジャンクションは許可する（A1 の規則）
    sb.junction("vault_a/to_real", "vault_a/real");
    let current = CurrentVault::default();
    sb.open("vault_a", &current);

    for rel in [
        "vault_a/to_outside/secret.png",
        "vault_a/to_obsidian/icon.png",
    ] {
        assert_eq!(
            get(&current, &sb.path(rel)).status(),
            StatusCode::FORBIDDEN,
            "{rel}"
        );
    }
    assert_eq!(
        get(&current, &sb.path("vault_a/to_real/ok.png")).status(),
        StatusCode::OK
    );
}

#[test]
fn rejects_non_images() {
    let sb = Sandbox::new();
    sb.write("vault_a/note.md", b"# note");
    sb.write("vault_a/tool.exe", b"MZ");
    sb.write("vault_a/noext", b"x");
    let current = CurrentVault::default();
    sb.open("vault_a", &current);
    for rel in ["vault_a/note.md", "vault_a/tool.exe", "vault_a/noext"] {
        assert_eq!(
            get(&current, &sb.path(rel)).status(),
            StatusCode::FORBIDDEN,
            "{rel}"
        );
    }
}

#[test]
fn missing_image_is_not_found() {
    let sb = Sandbox::new();
    let current = CurrentVault::default();
    sb.open("vault_a", &current);
    assert_eq!(
        get(&current, &sb.path("vault_a/none.png")).status(),
        StatusCode::NOT_FOUND
    );
}

/// Vault を切り替えると、前の Vault の画像は拒否され、新しい Vault の画像だけ読める
#[test]
fn scope_follows_vault_switch() {
    let sb = Sandbox::new();
    sb.write("vault_a/a.png", PNG);
    sb.write("vault_b/b.png", PNG);
    let current = CurrentVault::default();

    sb.open("vault_a", &current);
    assert_eq!(
        get(&current, &sb.path("vault_a/a.png")).status(),
        StatusCode::OK
    );
    assert_eq!(
        get(&current, &sb.path("vault_b/b.png")).status(),
        StatusCode::FORBIDDEN
    );

    sb.open("vault_b", &current);
    assert_eq!(
        get(&current, &sb.path("vault_a/a.png")).status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        get(&current, &sb.path("vault_b/b.png")).status(),
        StatusCode::OK
    );
}

#[test]
fn rejects_other_methods_and_bad_encoding() {
    let sb = Sandbox::new();
    sb.write("vault_a/a.png", PNG);
    let current = CurrentVault::default();
    sb.open("vault_a", &current);
    let path = url_path(&sb.path("vault_a/a.png"));
    assert_eq!(
        respond(&current, &Method::POST, &path).status(),
        StatusCode::METHOD_NOT_ALLOWED
    );
    assert_eq!(
        respond(&current, &Method::GET, "/%E3%8").status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        respond(&current, &Method::GET, "/%FF.png").status(),
        StatusCode::BAD_REQUEST
    );
}

#[test]
fn percent_decode_handles_utf8() {
    assert_eq!(
        percent_decode("C%3A%5C%E7%94%BB%E5%83%8F.png").as_deref(),
        Some("C:\\画像.png")
    );
    assert_eq!(percent_decode("%2"), None);
    assert_eq!(percent_decode("%zz"), None);
}

// ───────────── 生の URL のパス（エンコードの境界値） ─────────────

/// 文字列を encodeURIComponent と同じ規則でエンコードする（`lower` なら 16 進を小文字にする）
fn encode(text: &str, lower: bool) -> String {
    let mut out = String::new();
    for b in text.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else if lower {
            out.push_str(&format!("%{b:02x}"));
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// 生の URL のパス（先頭の `/` の後ろをそのまま）で要求する
fn raw(current: &CurrentVault, rest: &str) -> StatusCode {
    respond(current, &Method::GET, &format!("/{rest}")).status()
}

/// `vault_a`・画像・Vault の外の画像・`.obsidian` を用意して Vault A を開き、Vault A のエンコード済みパスを返す
fn encoded_fixture(sb: &Sandbox, current: &CurrentVault) -> String {
    sb.write("vault_a/img/ok.png", PNG);
    sb.write("vault_a/.obsidian/icon.png", PNG);
    sb.write("outside/secret.png", PNG);
    sb.open("vault_a", current);
    encode(sb.path("vault_a").to_str().unwrap(), false)
}

/// 画面の convertFileSrc が作るエンコード済みの区切り（`%3A`・`%5C`。小文字の 16 進・`%2F` も含む）は通す
#[test]
fn encoded_separators_from_convert_file_src_are_accepted() {
    let sb = Sandbox::new();
    let current = CurrentVault::default();
    encoded_fixture(&sb, &current);
    let path = sb.path("vault_a/img/ok.png");
    let text = path.to_str().unwrap();
    let slashed = text.replace('\\', "/");
    let mixed = format!("{}/img\\ok.png", sb.path("vault_a").to_str().unwrap());
    for (name, rest) in [
        ("大文字の %5C", encode(text, false)),
        ("小文字の %5c", encode(text, true)),
        ("%2F の区切り", encode(&slashed, false)),
        ("%2f の区切り", encode(&slashed, true)),
        ("%2F と %5C の混在", encode(&mixed, false)),
    ] {
        assert_eq!(raw(&current, &rest), StatusCode::OK, "{name}: {rest}");
    }
}

/// エンコードした `..`（`%2e%2e`）と区切り（`%2f`・`%5c`）は、大文字・小文字・混在のどれでも Vault の外に出られない
#[test]
fn encoded_dot_dot_cannot_escape() {
    let sb = Sandbox::new();
    let current = CurrentVault::default();
    let vault = encoded_fixture(&sb, &current);
    for tail in [
        "%5c%2e%2e%5coutside%5csecret.png",
        "%5C%2E%2E%5Coutside%5Csecret.png",
        "%5c%2E%2e%5Coutside%5csecret.png",
        "%2f%2e%2e%2foutside%2fsecret.png",
        "%2F%2E%2E%2Foutside%2Fsecret.png",
        "%2F%2e%2E%5coutside%2Fsecret.png",
        "%5C..%2Foutside%5Csecret.png",
        "/../outside/secret.png",
        "%5Cimg%5C%2E%2E%5C%2E%2E%5Coutside%5Csecret.png",
    ] {
        assert_eq!(
            raw(&current, &format!("{vault}{tail}")),
            StatusCode::FORBIDDEN,
            "{tail}"
        );
    }
}

/// 二重エンコード（`%252e` など）は 1 回だけ戻すので、`..` や区切りにならず、外の画像は読めない
#[test]
fn double_encoding_is_not_decoded_twice() {
    let sb = Sandbox::new();
    let current = CurrentVault::default();
    let vault = encoded_fixture(&sb, &current);
    for tail in [
        // 区切りまで二重：Vault のフォルダ名の一部になり、親（Vault の外）にある名前とみなされる
        "%255c%252e%252e%255coutside%255csecret.png",
        // 区切りは本物、`..` と後ろが二重：Vault の中の `%2e%2e%5coutside%5csecret.png` という名前（無い）
        "%5C%252e%252e%255Coutside%255Csecret.png",
        "%5C%252E%252E%252Foutside%252Fsecret.png",
        // .obsidian の二重エンコード：`%2eobsidian` という名前（無い）
        "%5C%252eobsidian%5Cicon.png",
    ] {
        let status = raw(&current, &format!("{vault}{tail}"));
        assert!(
            status == StatusCode::FORBIDDEN || status == StatusCode::NOT_FOUND,
            "{tail}: {status}"
        );
    }
}

/// エンコードした `.obsidian`（`%2e`・各文字のエンコード・大文字・小文字）も拒否する
#[test]
fn encoded_obsidian_is_rejected() {
    let sb = Sandbox::new();
    let current = CurrentVault::default();
    let vault = encoded_fixture(&sb, &current);
    for tail in [
        "%5C%2eobsidian%5Cicon.png",
        "%5C%2Eobsidian%5Cicon.png",
        "%5C%2E%4F%42%53%49%44%49%41%4E%5Cicon.png",
        "%5c%2e%6f%62%73%69%64%69%61%6e%5cicon.png",
        "%2F.obsidian%2Ficon.png",
        "%5Cimg%5C%2E%2E%5C%2eObsidian%5Cicon.png",
    ] {
        assert_eq!(
            raw(&current, &format!("{vault}{tail}")),
            StatusCode::FORBIDDEN,
            "{tail}"
        );
    }
}

/// 8.3 形式の短い名前（`OBSIDI~1`）で `.obsidian` を指しても拒否する。短い名前が作られない環境ではスキップする
#[test]
fn short_name_cannot_reach_obsidian() {
    let sb = Sandbox::new();
    let current = CurrentVault::default();
    let vault = encoded_fixture(&sb, &current);
    let Some(short) = short_name(&sb.path("vault_a/.obsidian")) else {
        eprintln!("スキップ（asset の 8.3 形式）：このドライブでは 8.3 形式の短い名前が作られない");
        return;
    };
    for rest in [
        format!("{vault}%5C{}%5Cicon.png", encode(&short, false)),
        format!(
            "{vault}%5C{}%5Cicon.png",
            encode(&short.to_lowercase(), true)
        ),
        format!("{vault}%2F{}%2Ficon.png", encode(&short, false)),
    ] {
        assert_eq!(
            raw(&current, &rest),
            StatusCode::FORBIDDEN,
            "{short}: {rest}"
        );
    }
}

/// 8.3 形式の短い名前を得る（作られない環境なら None。vault のテストと同じ方法）
fn short_name(dir: &Path) -> Option<String> {
    let out = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command"])
        .arg(format!(
            "(New-Object -ComObject Scripting.FileSystemObject).GetFolder('{}').ShortName",
            dir.display()
        ))
        .output()
        .ok()?;
    let short = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let long = dir.file_name()?.to_str()?;
    (out.status.success() && !short.is_empty() && short != long).then_some(short)
}
