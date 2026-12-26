// 表示用の版（版の番号-候補の名前。例：1.0.0-rc2。正式版は 1.0.0）を package.json から作る（R1d、設計書 14 章）。
//
// build.rs が `#[path]` でこのファイルを読み込み、exe に平文の目印 `\0EARLYMD_DISPLAY_VERSION=<表示用の版>\0` を残す。
// 画面を exe に取り込むビルドでは、取り込む画面の出力（frontendDist）の目印も同じ版か確かめる（check_frontend_dist）
// （main.rs の DISPLAY_VERSION_MARKER）。梱包のスクリプト（scripts/release/package.ps1）は exe を起動せずにバイト列から
// この目印を読み、package.json の表示用の版と同じか確かめる（違う候補の exe を取り違えて梱包しない）。
// 規則は scripts/release/version.ts（画面）・scripts/release/release-version.ps1（梱包）と同じで、
// 境界値は scripts/release/release-version-cases.json の共通の表で確かめる。

/// 版の番号の各数：数字だけで、0 以外は先頭に 0 を付けない
fn is_numeric_identifier(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) && (s == "0" || !s.starts_with('0'))
}

/// 版の番号が x.y.z の形か
pub fn is_valid_version(version: &str) -> bool {
    let parts: Vec<&str> = version.split('.').collect();
    parts.len() == 3 && parts.iter().all(|p| is_numeric_identifier(p))
}

/// 候補の名前の識別子：数字だけ（0 以外は先頭に 0 を付けない）か、英字で始まり英数字とハイフンが続くもの
fn is_candidate_identifier(id: &str) -> bool {
    if is_numeric_identifier(id) {
        return true;
    }
    let mut bytes = id.bytes();
    match bytes.next() {
        Some(first) if first.is_ascii_alphabetic() => {
            bytes.all(|b| b.is_ascii_alphanumeric() || b == b'-')
        }
        _ => false,
    }
}

/// 候補の名前が規則に合うか（空は正式版として合う）
pub fn is_valid_candidate(candidate: &str) -> bool {
    candidate.is_empty() || candidate.split('.').all(is_candidate_identifier)
}

/// 表示用の版を作る。形が違えば理由を返す
pub fn display_version(version: &str, candidate: &str) -> Result<String, String> {
    if !is_valid_version(version) {
        return Err(format!("版の番号の形が違う（x.y.z にする）：{version:?}"));
    }
    if !is_valid_candidate(candidate) {
        return Err(format!(
            "候補の名前（package.json の releaseCandidate）の形が違う（例：rc2。正式版は空）：{candidate:?}"
        ));
    }
    Ok(if candidate.is_empty() {
        version.to_string()
    } else {
        format!("{version}-{candidate}")
    })
}

/// package.json の本文から表示用の版を作る。releaseCandidate が無い・文字列でなければ失敗（キーは大文字・小文字を区別する）
pub fn display_version_from_package_json(text: &str) -> Result<String, String> {
    let value: serde_json::Value = serde_json::from_str(text)
        .map_err(|e| format!("package.json を JSON として読めない：{e}"))?;
    let object = value
        .as_object()
        .ok_or_else(|| "package.json がオブジェクトでない".to_string())?;
    let version = object
        .get("version")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "package.json の version が文字列でない".to_string())?;
    let candidate = object
        .get("releaseCandidate")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| {
            "package.json の releaseCandidate が無い、または文字列でない（正式版でも \"\" を書く）"
                .to_string()
        })?;
    display_version(version, candidate)
}

/// 目印の前置き
pub const MARKER_PREFIX: &str = "EARLYMD_DISPLAY_VERSION=";

/// 画面の出力（JS）の中の目印を調べ、（正しい形の目印の値、形の違う箇所の数）を返す。
/// 前置きが現れる箇所はすべて「引用符 + 前置き + 値 + 同じ引用符」の文字列リテラル全体で、値は英数字・ドット・ハイフンだけ。
/// 規則は scripts/release/version.ts の scanDisplayVersionMarkers と同じ（共通の表 jsMarkerCases）
pub fn scan_js_markers(code: &str) -> (Vec<String>, usize) {
    let bytes = code.as_bytes();
    let mut values = Vec::new();
    let mut malformed = 0;
    for (at, _) in code.match_indices(MARKER_PREFIX) {
        let value_start = at + MARKER_PREFIX.len();
        let quote = at.checked_sub(1).map(|i| bytes[i]);
        let value = match quote {
            Some(q @ (b'"' | b'\'' | b'`')) => bytes[value_start..]
                .iter()
                .position(|&b| b == q)
                .map(|len| &bytes[value_start..value_start + len]),
            _ => None,
        };
        match value {
            Some(v)
                if !v.is_empty()
                    && v.iter()
                        .all(|&b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-') =>
            {
                values.push(String::from_utf8_lossy(v).into_owned());
            }
            _ => malformed += 1,
        }
    }
    (values, malformed)
}

/// Tauri が exe に取り込む画面の出力（frontendDist）の中の .js をすべて調べ、目印がちょうど 1 つで
/// 表示用の版と同じか確かめる（違う候補の画面を取り込んだ exe を作らない）。問題があれば理由を返す
pub fn check_frontend_dist(dir: &std::path::Path, display: &str) -> Result<(), String> {
    fn collect_js(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) -> Result<(), String> {
        let entries =
            std::fs::read_dir(dir).map_err(|e| format!("{} を読めない：{e}", dir.display()))?;
        for entry in entries {
            let path = entry
                .map_err(|e| format!("{} を読めない：{e}", dir.display()))?
                .path();
            if path.is_dir() {
                collect_js(&path, out)?;
            } else if path.extension().is_some_and(|ext| ext == "js") {
                out.push(path);
            }
        }
        Ok(())
    }
    let mut files = Vec::new();
    collect_js(dir, &mut files)?;
    let mut values = Vec::new();
    let mut malformed = 0;
    for file in &files {
        let code = std::fs::read_to_string(file)
            .map_err(|e| format!("{} を読めない：{e}", file.display()))?;
        let (v, m) = scan_js_markers(&code);
        values.extend(v);
        malformed += m;
    }
    if malformed > 0 {
        return Err(format!(
            "画面の出力（{}）に形の違う表示用の版の目印が {malformed} 個ある",
            dir.display()
        ));
    }
    match values.as_slice() {
        [only] if only == display => Ok(()),
        [only] => Err(format!(
            "画面の出力（{}）の表示用の版（{only}）が package.json の {display} と違う。npm run build をやり直す",
            dir.display()
        )),
        [] => Err(format!("画面の出力（{}）に表示用の版の目印が無い。npm run build をやり直す", dir.display())),
        many => Err(format!("画面の出力（{}）に表示用の版の目印が {} 個ある", dir.display(), many.len())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_js_marker_cases() {
        for case in cases()["jsMarkerCases"].as_array().unwrap() {
            let code = case["code"].as_str().unwrap();
            let (values, malformed) = scan_js_markers(code);
            let want: Vec<String> = strings(case, "values");
            assert_eq!(values, want, "{code}");
            assert_eq!(
                malformed as u64,
                case["malformed"].as_u64().unwrap(),
                "{code}"
            );
        }
    }

    /// 古い（違う候補の）画面の出力を取り込むビルドを拒む（build.rs の確かめ）
    #[test]
    fn frontend_dist_must_match_package_json() {
        let dir = std::env::temp_dir().join(format!("earlymd-r1d-dist-{}", std::process::id()));
        let assets = dir.join("assets");
        std::fs::create_dir_all(&assets).unwrap();
        std::fs::write(
            assets.join("licenses.js"),
            "var t=\"EarlyMD 1.0.0 dep 1.0.0-beta.1\";",
        )
        .unwrap();
        let app = assets.join("index.js");
        std::fs::write(&app, "var m=\"EARLYMD_DISPLAY_VERSION=1.0.0-rc2\";").unwrap();
        assert_eq!(check_frontend_dist(&dir, "1.0.0-rc2"), Ok(()));
        assert!(check_frontend_dist(&dir, "1.0.0-rc3").is_err());
        assert!(check_frontend_dist(&dir, "1.0.0").is_err());
        std::fs::write(&app, "var m=\"EARLYMD_DISPLAY_VERSION=1.0.0-rc2+local\";").unwrap();
        assert!(check_frontend_dist(&dir, "1.0.0-rc2").is_err());
        std::fs::write(&app, "var m=\"1.0.0-rc2\";").unwrap();
        assert!(check_frontend_dist(&dir, "1.0.0-rc2").is_err());
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(check_frontend_dist(&dir, "1.0.0-rc2").is_err());
    }

    fn cases() -> serde_json::Value {
        serde_json::from_str(include_str!(
            "../../scripts/release/release-version-cases.json"
        ))
        .unwrap()
    }

    fn strings(v: &serde_json::Value, key: &str) -> Vec<String> {
        v[key]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s.as_str().unwrap().to_string())
            .collect()
    }

    #[test]
    fn shared_boundary_cases() {
        let c = cases();
        for s in strings(&c, "validCandidates") {
            assert!(is_valid_candidate(&s), "受け付けるはず：{s:?}");
        }
        for s in strings(&c, "invalidCandidates") {
            assert!(!is_valid_candidate(&s), "拒むはず：{s:?}");
            assert!(display_version("1.0.0", &s).is_err());
        }
        for s in strings(&c, "validVersions") {
            assert!(is_valid_version(&s), "受け付けるはず：{s:?}");
        }
        for s in strings(&c, "invalidVersions") {
            assert!(!is_valid_version(&s), "拒むはず：{s:?}");
            assert!(display_version(&s, "rc2").is_err());
        }
        for d in c["displays"].as_array().unwrap() {
            let got = display_version(
                d["version"].as_str().unwrap(),
                d["candidate"].as_str().unwrap(),
            );
            assert_eq!(got.as_deref(), Ok(d["display"].as_str().unwrap()));
        }
    }

    #[test]
    fn from_package_json() {
        assert_eq!(
            display_version_from_package_json(r#"{"version":"1.0.0","releaseCandidate":"rc2"}"#)
                .as_deref(),
            Ok("1.0.0-rc2")
        );
        assert_eq!(
            display_version_from_package_json(r#"{"version":"1.0.0","releaseCandidate":""}"#)
                .as_deref(),
            Ok("1.0.0")
        );
        for bad in [
            r#"{"version":"1.0.0"}"#,
            r#"{"version":"1.0.0","ReleaseCandidate":"rc2"}"#,
            r#"{"version":"1.0.0","releaseCandidate":2}"#,
            r#"{"version":"1.0.0","releaseCandidate":null}"#,
            r#"{"releaseCandidate":"rc2"}"#,
            r#"["1.0.0"]"#,
            "not json",
        ] {
            assert!(
                display_version_from_package_json(bad).is_err(),
                "拒むはず：{bad}"
            );
        }
    }

    /// リポジトリの package.json から、exe に埋め込んだのと同じ表示用の版ができる
    #[test]
    fn repository_package_json_matches_embedded_marker() {
        let display =
            display_version_from_package_json(include_str!("../../package.json")).unwrap();
        assert_eq!(
            crate::DISPLAY_VERSION_MARKER,
            format!("\0EARLYMD_DISPLAY_VERSION={display}\0")
        );
    }
}
