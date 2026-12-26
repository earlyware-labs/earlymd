// アプリのコマンドを AppManifest で宣言し、コマンドごとの権限（allow-<名前>・deny-<名前>）を生成する（C2、設計書 6.2）。
// 宣言すると、capabilities/ で許可したウィンドウからしかコマンドを呼べなくなる。
include!("src/ipc/command_names.rs");

// 表示用の版（R1d）：package.json の version と releaseCandidate から作り、main.rs の目印 DISPLAY_VERSION_MARKER に渡す。
// 規則は画面（scripts/release/version.ts）・梱包（scripts/release/release-version.ps1）と同じ
#[path = "src/release_version.rs"]
mod release_version;

fn main() {
    println!("cargo:rerun-if-changed=src/ipc/command_names.rs");
    println!("cargo:rerun-if-changed=src/release_version.rs");
    // exe に埋め込むアイコン（icons/icon.ico）。tauri-build は tauri.conf.json だけを見るので、アイコンを作り直しても
    // exe が作り直されず、前のアイコンのままになる（RN2 で見つけた）
    println!("cargo:rerun-if-changed=icons");
    // build.rs を実行するときに Cargo が渡す場所を読む（env! だと build.rs をコンパイルした作業コピーの場所に固定され、
    // 出力先を共有する別の作業コピーの package.json を読んでしまう）
    let manifest_dir = match std::env::var_os("CARGO_MANIFEST_DIR") {
        Some(dir) => std::path::PathBuf::from(dir),
        None => panic!("CARGO_MANIFEST_DIR が無い"),
    };
    let package_json = manifest_dir.join("../package.json");
    println!("cargo:rerun-if-changed={}", package_json.display());
    let display = match std::fs::read_to_string(&package_json)
        .map_err(|e| format!("{} を読めない：{e}", package_json.display()))
        .and_then(|text| release_version::display_version_from_package_json(&text))
    {
        Ok(display) => display,
        Err(err) => panic!("表示用の版を作れない: {err}"),
    };
    // 画面を exe に取り込むビルド（tauri の custom-protocol。npm run tauri build）だけ、取り込む画面の出力（frontendDist）の
    // 目印が同じ版か確かめる。cargo test・clippy・tauri dev は画面を取り込まない（開発サーバーから読む）ので、
    // 画面の出力が無くても通す。判定は tauri-build が使うのと同じ is_dev（tauri の build.rs が渡す DEP_TAURI_DEV）
    if !tauri_build::is_dev() {
        let frontend_dist = match frontend_dist(&manifest_dir) {
            Ok(dir) => dir,
            Err(err) => panic!("画面の出力の場所が分からない: {err}"),
        };
        println!("cargo:rerun-if-changed={}", frontend_dist.display());
        if let Err(err) = release_version::check_frontend_dist(&frontend_dist, &display) {
            panic!("exe に取り込む画面の表示用の版が合わない: {err}");
        }
    }
    println!("cargo:rustc-env=EARLYMD_DISPLAY_VERSION={display}");
    let attributes = tauri_build::Attributes::new()
        .app_manifest(tauri_build::AppManifest::new().commands(APP_COMMANDS));
    if let Err(err) = tauri_build::try_build(attributes) {
        panic!("tauri-build に失敗した: {err:#}");
    }
}

/// tauri.conf.json の build.frontendDist（src-tauri からの相対パス）
fn frontend_dist(manifest_dir: &std::path::Path) -> Result<std::path::PathBuf, String> {
    let conf = manifest_dir.join("tauri.conf.json");
    println!("cargo:rerun-if-changed={}", conf.display());
    let text = std::fs::read_to_string(&conf)
        .map_err(|e| format!("{} を読めない：{e}", conf.display()))?;
    let value: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("{} を読めない：{e}", conf.display()))?;
    let dist = value["build"]["frontendDist"]
        .as_str()
        .ok_or_else(|| "tauri.conf.json の build.frontendDist が文字列でない".to_string())?;
    Ok(manifest_dir.join(dist))
}
