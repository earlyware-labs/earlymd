//! WebView の通信遮断（設計書 6.1 の (2) と (4)）
//!
//! - アプリ自身のページ以外へのページ移動を取り消す（`on_navigation`）
//! - 新しいウィンドウを開く要求をすべて拒否する（`on_new_window`）
//! - WebView2 の SmartScreen（`IsReputationCheckingRequired`）を無効にする
//!
//! - ダウンロードと、WebView の権限要求（カメラ・マイクなど）を拒否する（クリップボードの読み取りだけは許す。CM1）
//! - WebView2 の標準の右クリックのメニュー（`AreDefaultContextMenusEnabled`）を止める（CM1。設計書 12.7.2）
//!
//! S4 の試作を C2 で本番の構成として使う。C2 で権限要求をすべて拒否にした。
//! CM1 で、メニューの「貼り付け」のためにクリップボードの読み取り（`ClipboardRead`）だけを許した（設計書 12.7.5）。

use std::sync::{Arc, Mutex, PoisonError};
use tauri::utils::config::WindowConfig;
use tauri::webview::{DownloadEvent, NewWindowResponse, PermissionKind, PermissionResponse};
use tauri::{Manager, Runtime, Url, WebviewWindow, WebviewWindowBuilder};

/// メインウィンドウのラベル（tauri.conf.json と capabilities/default.json と同じ）
pub const MAIN_WINDOW_LABEL: &str = "main";

/// 製品ビルドで画面を配信するホスト（Windows の Tauri 2 の既定）
const APP_HOST: &str = "tauri.localhost";

/// メインウィンドウを作るときのエラー
#[derive(Debug)]
pub enum GuardError {
    /// tauri.conf.json にメインウィンドウの設定が無い
    MissingWindowConfig,
    /// アプリのページの URL を組み立てられない
    InvalidAppUrl(String),
    /// Tauri のエラー
    Tauri(tauri::Error),
}

impl std::fmt::Display for GuardError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::MissingWindowConfig => write!(
                f,
                "tauri.conf.json にウィンドウ「{MAIN_WINDOW_LABEL}」の設定が無い"
            ),
            Self::InvalidAppUrl(url) => write!(f, "アプリのページの URL が不正: {url}"),
            Self::Tauri(err) => write!(f, "{err}"),
        }
    }
}

impl std::error::Error for GuardError {}

impl From<tauri::Error> for GuardError {
    fn from(err: tauri::Error) -> Self {
        Self::Tauri(err)
    }
}

/// アプリ自身のページの起点 URL を求める。
///
/// - 開発時（`tauri dev`）で `devUrl` があれば、それ（例：`http://localhost:1420/`）
/// - それ以外は `http://tauri.localhost/`（`useHttpsScheme` が true なら https）
pub fn app_base_url(
    is_dev: bool,
    dev_url: Option<&Url>,
    use_https_scheme: bool,
) -> Result<Url, GuardError> {
    if is_dev {
        if let Some(url) = dev_url {
            return Ok(url.clone());
        }
    }
    let scheme = if use_https_scheme { "https" } else { "http" };
    let text = format!("{scheme}://{APP_HOST}/");
    Url::parse(&text).map_err(|_| GuardError::InvalidAppUrl(text))
}

/// ページ移動を許すかどうか。アプリ自身のページ（スキーム・ホスト・ポートが一致）だけを許す。
///
/// `file:`・`data:`・`about:`・`javascript:` などは、オリジンが一致しないので常に拒否する。
pub fn is_allowed_navigation(url: &Url, app_base: &Url) -> bool {
    matches!(url.scheme(), "http" | "https") && url.origin() == app_base.origin()
}

/// Vault のウィンドウを作る処理を 1 つずつにするロック（[`create_main_window`]）
static MAIN_CREATION: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// メインウィンドウを、ナビゲーション制御と新しいウィンドウの拒否を付けて作り、
/// SmartScreen を無効にする。
///
/// tauri.conf.json のメインウィンドウは `"create": false` にしておき、ここで作る
/// （`on_navigation`・`on_new_window` は作る前のビルダーにしか付けられないため）。
/// 既にあれば作らずにそれを返す。
pub fn create_main_window<R: Runtime, M: Manager<R>>(
    manager: &M,
) -> Result<WebviewWindow<R>, GuardError> {
    // 「無ければ作る」を 1 つずつ行う（パスなしの 2 つ目の起動と「このフォルダを Vault として開く」が同時に作ろうとして、
    // 失敗した側が、できたウィンドウの Gate を閉じないように）。このロックは Gate を持たないので、
    // 作る間に画面のスレッドを待っても、閉じる処理（Gate だけを取る）と待ち合わない
    let _creating = MAIN_CREATION
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(window) = manager.get_webview_window(MAIN_WINDOW_LABEL) {
        return Ok(window);
    }
    // Vault のウィンドウの世代を進めて「開いている」にしてから作る（作ったページの最初の open_vault が、開く前の Gate に
    // 断られないように。作れなければ閉じる。閉じたときは handoff が閉じる。設計書 12.6.1）
    let gate = manager.try_state::<crate::vault::MainGate>();
    if let Some(gate) = &gate {
        gate.opened();
    }
    match create_window(manager, MAIN_WINDOW_LABEL) {
        Ok(window) => Ok(window),
        Err(err) => {
            if let Some(gate) = &gate {
                drop(gate.close());
            }
            Err(err)
        }
    }
}

/// ファイルモードのウィンドウの大きさ（設計書 12.6.1）
const FILE_WINDOW_SIZE: (f64, f64) = (1000.0, 760.0);

/// ラベルを付けてウィンドウを作る（設計書 12.6.1）。設定はメインウィンドウのもの（tauri.conf.json）を元にし、
/// `main` 以外ならラベルと大きさを替える。どのウィンドウにも同じナビゲーション制御・新しいウィンドウとダウンロードの
/// 拒否・SmartScreen の無効化を付ける（設計書 6.1）
pub fn create_window<R: Runtime, M: Manager<R>>(
    manager: &M,
    label: &str,
) -> Result<WebviewWindow<R>, GuardError> {
    let config = manager.config();
    let main_config: &WindowConfig = config
        .app
        .windows
        .iter()
        .find(|w| w.label == MAIN_WINDOW_LABEL)
        .ok_or(GuardError::MissingWindowConfig)?;
    let mut window_config = main_config.clone();
    if label != MAIN_WINDOW_LABEL {
        window_config.label = label.to_string();
        window_config.width = FILE_WINDOW_SIZE.0;
        window_config.height = FILE_WINDOW_SIZE.1;
    }
    // 隠した状態で作り、タイトルバーの文字を描かない指定を当ててから出す（作った直後の一瞬に文字が見えないように。
    // 設計書 12.10.3。TT1。出すのは hide_caption_text）
    let visible = window_config.visible;
    window_config.visible = false;
    let app_base = app_base_url(
        tauri::is_dev(),
        config.build.dev_url.as_ref(),
        window_config.use_https_scheme,
    )?;

    // SmartScreen の無効化の結果を、後から確認できるようにアプリの状態として持つ（ウィンドウを作り直しても同じ状態）
    let smartscreen = match manager.try_state::<SmartScreenState>() {
        Some(state) => state.inner().clone(),
        None => {
            let state = SmartScreenState::default();
            manager.manage(state.clone());
            state
        }
    };

    let mut builder = WebviewWindowBuilder::from_config(manager, &window_config)?;
    // 開発ビルドの確認用：WebView2 のデータも差し替えたフォルダに置く（config::dev_data_dir。製品ビルドでは None）
    if let Some(dir) = crate::config::dev_data_dir() {
        builder = builder.data_directory(dir.join("EBWebView"));
    }
    let window = builder
        .on_navigation(move |url| {
            let allowed = is_allowed_navigation(url, &app_base);
            if !allowed {
                log_debug(&format!("ページ移動を取り消した: {url}"));
            }
            allowed
        })
        .on_new_window(|url, _features| {
            log_debug(&format!("新しいウィンドウを開く要求を拒否した: {url}"));
            NewWindowResponse::Deny
        })
        // ノートアプリにダウンロードは不要なので、すべて拒否する（false で WebView2 が取り消す）
        .on_download(|_webview, event| decide_download(&event))
        // 2 回目以降のダウンロードでは、on_download より前に「複数ファイルの自動ダウンロード」の
        // 許可を求めるプロンプトが出るので、これも拒否してプロンプトを出さない
        // それ以外の権限（カメラ・マイク・位置情報・通知など）も、ノートアプリには不要なのですべて拒否する
        .on_permission_request(|_webview, kind| decide_permission(kind))
        .build()?;

    // 失敗しても起動は止めない（主な防御は wry の既定の起動引数）
    disable_reputation_checking(&window, smartscreen);
    // 失敗しても起動は止めない（画面でも contextmenu を取り消している。設計書 12.7.2 の B）
    disable_default_context_menus(&window);
    // 指定を当ててから、設定のとおりなら出す。指定に失敗しても起動は止めず、ウィンドウは出す（タイトルバーに文字が出るだけ。
    // 設計書 12.10.3。TT1）
    hide_caption_text(&window, visible);
    Ok(window)
}

/// SmartScreen の無効化のどの段階で失敗したか
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SmartScreenStep {
    /// `with_webview` で WebView のスレッドに処理を送る
    Dispatch,
    /// `ICoreWebView2Controller::CoreWebView2`
    GetCoreWebView2,
    /// `ICoreWebView2::Settings`
    GetSettings,
    /// `ICoreWebView2Settings8` への `cast`（古い WebView2 ランタイムでは失敗する）
    QuerySettings8,
    /// `SetIsReputationCheckingRequired(false)`
    SetValue,
    /// `IsReputationCheckingRequired` の読み戻し
    ReadBack,
}

/// SmartScreen の無効化に失敗したときの詳細
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SmartScreenError {
    pub step: SmartScreenStep,
    /// HRESULT（`with_webview` の失敗など COM 以外では 0）
    pub code: i32,
    pub message: String,
}

/// SmartScreen（`IsReputationCheckingRequired`）の無効化の結果
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SmartScreenStatus {
    /// まだ結果が出ていない（`with_webview` の処理が実行される前）
    Pending,
    /// 無効にでき、読み戻した値が false だった
    Disabled,
    /// 設定の呼び出しは成功したが、読み戻した値が true だった（無効化できなかった）
    StillRequired,
    /// 取得・設定・読み戻しのどこかで失敗した（無効化できなかった）
    Failed(SmartScreenError),
    /// Windows 以外（WebView2 が無い）
    NotApplicable,
}

impl SmartScreenStatus {
    /// 無効化できたと確認できたか。読み戻した値が false のときだけ true
    pub fn is_disabled(&self) -> bool {
        matches!(self, Self::Disabled)
    }
}

impl std::fmt::Display for SmartScreenStatus {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Pending => write!(f, "未確定（設定の処理がまだ実行されていない）"),
            Self::Disabled => write!(f, "無効（読み戻した値 false）"),
            Self::StillRequired => write!(f, "無効化できなかった（読み戻した値 true）"),
            Self::Failed(err) => write!(
                f,
                "無効化できなかった（段階 {:?}、HRESULT 0x{:08X}）: {}",
                err.step, err.code, err.message
            ),
            Self::NotApplicable => write!(f, "対象外（WebView2 ではない）"),
        }
    }
}

/// 取得・設定・読み戻しの結果から状態を判定する。読み戻した値が false のときだけ「無効」
pub fn judge_smartscreen(result: Result<bool, SmartScreenError>) -> SmartScreenStatus {
    match result {
        Ok(false) => SmartScreenStatus::Disabled,
        Ok(true) => SmartScreenStatus::StillRequired,
        Err(err) => SmartScreenStatus::Failed(err),
    }
}

/// SmartScreen の無効化の結果を保持するアプリの状態（`app.state::<SmartScreenState>()` で読める）。
/// 後で「このアプリについて」画面などに出すときは、これを読む IPC コマンドを足す。
#[derive(Debug, Clone)]
pub struct SmartScreenState(Arc<Mutex<SmartScreenStatus>>);

impl Default for SmartScreenState {
    fn default() -> Self {
        Self(Arc::new(Mutex::new(SmartScreenStatus::Pending)))
    }
}

impl SmartScreenState {
    /// 今の状態を返す
    #[cfg_attr(
        not(test),
        expect(
            dead_code,
            reason = "「このアプリについて」画面などに出す IPC コマンド（C2 以降）から使う"
        )
    )]
    pub fn get(&self) -> SmartScreenStatus {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// 状態を記録し、ログに出す。無効化できなかったときは製品ビルドでも標準エラーに出す
    fn record(&self, status: SmartScreenStatus) {
        if status.is_disabled() || status == SmartScreenStatus::NotApplicable {
            log_debug(&format!("SmartScreen: {status}"));
        } else {
            eprintln!("[webview_guard] SmartScreen: {status}");
        }
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = status;
    }
}

/// WebView2 の SmartScreen（URL の評判確認）を無効にし、結果を `state` に記録する。
///
/// `with_webview` は WebView のスレッドで後から実行され、Microsoft の仕様でも設定は
/// 次のページ移動から適用される。したがって最初のページ読み込みには間に合わない場合がある。
/// 主な防御は wry の既定の起動引数 `--disable-features=...,msSmartScreenProtection` で、
/// これは補助である。
#[cfg(windows)]
fn disable_reputation_checking<R: Runtime>(window: &WebviewWindow<R>, state: SmartScreenState) {
    let in_webview = state.clone();
    let dispatched = window.with_webview(move |webview| {
        let result = set_reputation_checking_disabled(&webview.controller());
        in_webview.record(judge_smartscreen(result));
    });
    if let Err(err) = dispatched {
        state.record(SmartScreenStatus::Failed(SmartScreenError {
            step: SmartScreenStep::Dispatch,
            code: 0,
            message: err.to_string(),
        }));
    }
}

#[cfg(not(windows))]
fn disable_reputation_checking<R: Runtime>(_window: &WebviewWindow<R>, state: SmartScreenState) {
    state.record(SmartScreenStatus::NotApplicable);
}

/// `ICoreWebView2Settings8::IsReputationCheckingRequired` を false にし、読み戻した値を返す。
#[cfg(windows)]
fn set_reputation_checking_disabled(
    controller: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller,
) -> Result<bool, SmartScreenError> {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings8;
    use windows_core::Interface;

    let at = |step: SmartScreenStep| {
        move |err: windows_core::Error| SmartScreenError {
            step,
            code: err.code().0,
            message: err.message(),
        }
    };
    // SAFETY: WebView2 の COM 呼び出し。with_webview のコールバック内（WebView のスレッド）で、
    // 有効なコントローラーに対してだけ呼ぶ。
    unsafe {
        let core = controller
            .CoreWebView2()
            .map_err(at(SmartScreenStep::GetCoreWebView2))?;
        let settings = core.Settings().map_err(at(SmartScreenStep::GetSettings))?;
        let settings8: ICoreWebView2Settings8 = settings
            .cast()
            .map_err(at(SmartScreenStep::QuerySettings8))?;
        settings8
            .SetIsReputationCheckingRequired(false)
            .map_err(at(SmartScreenStep::SetValue))?;
        let mut value = windows_core::BOOL::default();
        settings8
            .IsReputationCheckingRequired(&mut value)
            .map_err(at(SmartScreenStep::ReadBack))?;
        Ok(value.as_bool())
    }
}

/// WebView2 の標準の右クリックのメニューを止める（設計書 12.7.2 の A。CM1）。
///
/// Tauri 2.12 の `WebviewWindowBuilder` には設定する口が無い（wry 0.57 の `with_default_context_menus` を渡せない）ので、
/// SmartScreen の補助と同じく `with_webview` から COM を呼ぶ。画面の `contextmenu` イベントは今までどおり届く
/// （EarlyMD のメニューは画面が出す）。最初のページに当たることは CM1a で実物で確かめた。
/// 失敗しても起動は止めない（画面の取り消し（`src/lib/contextMenu/guard.ts`）が補う）。
#[cfg(windows)]
fn disable_default_context_menus<R: Runtime>(window: &WebviewWindow<R>) {
    if skip_context_menu_setting_for_dev() {
        eprintln!(
            "[webview_guard] 標準の右クリックのメニュー: 開発用の環境変数 {DEV_SKIP_CONTEXT_MENU_SETTING_ENV} により止めない（A の失敗を模す）"
        );
        return;
    }
    let dispatched = window.with_webview(|webview| {
        match set_default_context_menus_disabled(&webview.controller()) {
            Ok(false) => log_debug("標準の右クリックのメニュー: 止めた（読み戻した値 false）"),
            Ok(true) => eprintln!(
                "[webview_guard] 標準の右クリックのメニュー: 止められなかった（読み戻した値 true）"
            ),
            Err(err) => {
                eprintln!("[webview_guard] 標準の右クリックのメニュー: 止められなかった: {err}")
            }
        }
    });
    if let Err(err) = dispatched {
        eprintln!("[webview_guard] 標準の右クリックのメニュー: 止める処理を送れなかった: {err}");
    }
}

#[cfg(not(windows))]
fn disable_default_context_menus<R: Runtime>(_window: &WebviewWindow<R>) {}

/// タイトルバー（Windows の標準の枠）に文字を描かない指定（設計書 12.10.3。U-09、TT1）。
///
/// 文字（`WTNCA_NODRAWCAPTION`）だけを描かず、アイコン（`WTNCA_NODRAWICON`）とウィンドウのメニュー
/// （`WTNCA_NOSYSMENU`）は残す。ウィンドウのタイトルの文字列は変えないので、タスクバー・Alt+Tab には名前が出る
#[cfg(windows)]
fn caption_options() -> windows_sys::Win32::UI::Controls::WTA_OPTIONS {
    use windows_sys::Win32::UI::Controls::{WTA_OPTIONS, WTNCA_NODRAWCAPTION};
    WTA_OPTIONS {
        dwFlags: WTNCA_NODRAWCAPTION,
        dwMask: WTNCA_NODRAWCAPTION,
    }
}

/// ウィンドウ（HWND）に [`caption_options`] を当てる。戻り値は `SetWindowThemeAttribute` の HRESULT が失敗のときの値
#[cfg(windows)]
fn set_caption_text_hidden(hwnd: windows_sys::Win32::Foundation::HWND) -> Result<(), i32> {
    use windows_sys::Win32::UI::Controls::{SetWindowThemeAttribute, WTA_NONCLIENT, WTA_OPTIONS};
    let options = caption_options();
    // SAFETY: options はこの関数の中で生きている値で、大きさは WTA_OPTIONS のもの。
    // hwnd が無効なら API が失敗の HRESULT を返すだけ
    let hr = unsafe {
        SetWindowThemeAttribute(
            hwnd,
            WTA_NONCLIENT,
            std::ptr::from_ref(&options).cast(),
            std::mem::size_of::<WTA_OPTIONS>() as u32,
        )
    };
    if hr < 0 {
        Err(hr)
    } else {
        Ok(())
    }
}

/// タイトルバーにアプリ名を出さない（設計書 12.10.3。U-09、TT1）。
///
/// ウィンドウは隠した状態で作られている（`create_window`）。枠の指定はウィンドウのスレッドで扱うのが安全なので、
/// メインスレッドへ送って指定を当て、続けて `show` が true ならウィンドウを出す（`create_window` はメインスレッド以外からも
/// 呼ばれる。後から前面に出す処理（`show`・`set_focus`）も同じメインスレッドの順番で動くので、指定より先には出ない）。
/// 指定に失敗しても起動は止めない（文字が出るだけ）。メインスレッドへ送れなければ、指定をあきらめてその場で出す
#[cfg(windows)]
fn hide_caption_text<R: Runtime>(window: &WebviewWindow<R>, show: bool) {
    let target = window.clone();
    let dispatched = window.run_on_main_thread(move || {
        match target.hwnd() {
            Ok(hwnd) => match set_caption_text_hidden(hwnd.0) {
                Ok(()) => log_debug("タイトルバーの文字: 描かない指定を当てた"),
                Err(hr) => eprintln!(
                    "[webview_guard] タイトルバーの文字: 描かない指定を当てられなかった: HRESULT {hr:#010x}"
                ),
            },
            Err(err) => eprintln!(
                "[webview_guard] タイトルバーの文字: ウィンドウのハンドルを取れなかった: {err}"
            ),
        }
        if show {
            show_window(&target);
        }
    });
    if let Err(err) = dispatched {
        eprintln!("[webview_guard] タイトルバーの文字: 描かない指定を送れなかった: {err}");
        if show {
            show_window(window);
        }
    }
}

#[cfg(not(windows))]
fn hide_caption_text<R: Runtime>(window: &WebviewWindow<R>, show: bool) {
    if show {
        show_window(window);
    }
}

/// 隠して作ったウィンドウを出す（設計書 12.10.3）
fn show_window<R: Runtime>(window: &WebviewWindow<R>) {
    if let Err(err) = window.show() {
        eprintln!("[webview_guard] ウィンドウを出せなかった: {err}");
    }
}

/// 開発ビルドだけで見る環境変数：標準の右クリックのメニューを止める設定（設計書 12.7.2 の A）をしない。
///
/// A が失敗したときに画面の取り消し（B）だけで標準のメニューが出ないことを、CM1 の CDP の確認
/// で確かめるために使う。製品ビルドでは見ない（[`crate::config::dev_data_dir`] と同じ）。
pub const DEV_SKIP_CONTEXT_MENU_SETTING_ENV: &str = "EARLYMD_DEV_SKIP_CONTEXT_MENU_SETTING";

/// 開発ビルドで [`DEV_SKIP_CONTEXT_MENU_SETTING_ENV`] があるか。製品ビルドでは常に false
fn skip_context_menu_setting_for_dev() -> bool {
    cfg!(debug_assertions) && std::env::var_os(DEV_SKIP_CONTEXT_MENU_SETTING_ENV).is_some()
}

/// `ICoreWebView2Settings::AreDefaultContextMenusEnabled` を false にし、読み戻した値を返す。
#[cfg(windows)]
fn set_default_context_menus_disabled(
    controller: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller,
) -> windows_core::Result<bool> {
    // SAFETY: WebView2 の COM 呼び出し。with_webview のコールバック内（WebView のスレッド）で、
    // 有効なコントローラーに対してだけ呼ぶ。
    unsafe {
        let settings = controller.CoreWebView2()?.Settings()?;
        settings.SetAreDefaultContextMenusEnabled(false)?;
        let mut value = windows_core::BOOL::default();
        settings.AreDefaultContextMenusEnabled(&mut value)?;
        Ok(value.as_bool())
    }
}

/// ダウンロードを許すかどうか。常に false（拒否）。
///
/// wry は `Requested` で false を受け取ると WebView2 の `DownloadStarting` を
/// `SetCancel(true)` にするので、保存ダイアログもファイルも作られない。
fn decide_download(event: &DownloadEvent<'_>) -> bool {
    match event {
        DownloadEvent::Requested { url, .. } => {
            log_debug(&format!("ダウンロードを拒否した: {url}"));
        }
        DownloadEvent::Finished { url, success, .. } => {
            log_debug(&format!("ダウンロードの終了通知: {url}（成功: {success}）"));
        }
        // DownloadEvent は将来の版で種類が増えうる
        _ => {}
    }
    false
}

/// WebView の権限要求への応答。クリップボードの読み取りだけを許し、ほかはすべて拒否する
/// （C2 の決定。CM1 で変えた：設計書 12.7.5）。
///
/// - クリップボードの読み取り：エディタ・入力欄のメニューの「貼り付け」に要る（Ctrl+V は `paste` イベントのデータを使うので要らない）。
///   ここで答えるので確認の画面は出ない。ページで動くのは同梱したスクリプトだけ（CSP・6.3・移動の制御）で、ノートの内容から
///   読まれることはない。画面で読むのは `src/lib/contextMenu/clipboard.ts` だけ（ESLint で確かめる）。要求元の URL は渡らない。
/// - 複数ファイルの自動ダウンロード：2 回目以降のダウンロードで on_download より前にプロンプトが出るので拒否する。
/// - カメラ・マイク・位置情報・通知など：ノートアプリには不要。プロンプトも出さない。
fn decide_permission(kind: PermissionKind) -> PermissionResponse {
    if matches!(kind, PermissionKind::ClipboardRead) {
        log_debug("権限の要求を許した: ClipboardRead");
        return PermissionResponse::Allow;
    }
    log_debug(&format!("権限の要求を拒否した: {kind:?}"));
    PermissionResponse::Deny
}

/// 開発時だけ標準エラーに出す（製品ビルドではコンソールが無い）
fn log_debug(message: &str) {
    if cfg!(debug_assertions) {
        eprintln!("[webview_guard] {message}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(text: &str) -> Url {
        Url::parse(text).expect("テスト用の URL が正しい")
    }

    fn prod_base() -> Url {
        app_base_url(false, None, false).expect("製品の起点 URL")
    }

    #[test]
    fn base_url_in_production_is_tauri_localhost() {
        assert_eq!(prod_base().as_str(), "http://tauri.localhost/");
        assert_eq!(
            app_base_url(false, None, true)
                .expect("https の起点 URL")
                .as_str(),
            "https://tauri.localhost/"
        );
        // 製品ビルドでは devUrl があっても使わない
        let dev = url("http://localhost:1420");
        assert_eq!(
            app_base_url(false, Some(&dev), false)
                .expect("製品の起点 URL")
                .as_str(),
            "http://tauri.localhost/"
        );
    }

    #[test]
    fn base_url_in_dev_is_dev_url() {
        let dev = url("http://localhost:1420");
        assert_eq!(
            app_base_url(true, Some(&dev), false).expect("開発の起点 URL"),
            dev
        );
        // devUrl が無い開発時は製品と同じ
        assert_eq!(
            app_base_url(true, None, false).expect("起点 URL"),
            prod_base()
        );
    }

    #[test]
    fn allows_app_pages() {
        let base = prod_base();
        for allowed in [
            "http://tauri.localhost/",
            "http://tauri.localhost/index.html",
            "http://tauri.localhost/sub/page?x=1#top",
            "http://TAURI.localhost:80/",
        ] {
            assert!(is_allowed_navigation(&url(allowed), &base), "{allowed}");
        }
    }

    #[test]
    fn rejects_other_pages() {
        let base = prod_base();
        for rejected in [
            "https://example.com/",
            "http://example.com/",
            "https://tauri.localhost/",
            "http://tauri.localhost:8080/",
            "http://tauri.localhost.example.com/",
            "http://evil-tauri.localhost/",
            "http://localhost/",
            "http://localhost:1420/",
            "http://asset.localhost/C:/x.png",
            "http://ipc.localhost/",
            "file:///C:/Windows/win.ini",
            "file://tauri.localhost/x",
            "data:text/html,<h1>x</h1>",
            "about:blank",
            "javascript:alert(1)",
            "tauri://localhost/",
            "ms-settings:",
            "mailto:a@example.com",
        ] {
            assert!(!is_allowed_navigation(&url(rejected), &base), "{rejected}");
        }
    }

    #[test]
    fn dev_allows_only_dev_server() {
        let base = app_base_url(true, Some(&url("http://localhost:1420/")), false).expect("起点");
        assert!(is_allowed_navigation(
            &url("http://localhost:1420/src/main.ts"),
            &base
        ));
        assert!(!is_allowed_navigation(
            &url("http://localhost:1421/"),
            &base
        ));
        assert!(!is_allowed_navigation(
            &url("http://127.0.0.1:1420/"),
            &base
        ));
        assert!(!is_allowed_navigation(&url("https://example.com/"), &base));
    }

    fn step_error(step: SmartScreenStep) -> SmartScreenError {
        SmartScreenError {
            step,
            code: 0x8000_4002_u32 as i32, // E_NOINTERFACE
            message: "テスト".into(),
        }
    }

    /// 読み戻した値が false のときだけ「無効」と判定すること
    #[test]
    fn smartscreen_judged_disabled_only_when_read_back_false() {
        assert_eq!(judge_smartscreen(Ok(false)), SmartScreenStatus::Disabled);
        assert!(judge_smartscreen(Ok(false)).is_disabled());

        let still = judge_smartscreen(Ok(true));
        assert_eq!(still, SmartScreenStatus::StillRequired);
        assert!(!still.is_disabled());

        for step in [
            SmartScreenStep::Dispatch,
            SmartScreenStep::GetCoreWebView2,
            SmartScreenStep::GetSettings,
            SmartScreenStep::QuerySettings8,
            SmartScreenStep::SetValue,
            SmartScreenStep::ReadBack,
        ] {
            let status = judge_smartscreen(Err(step_error(step)));
            assert_eq!(status, SmartScreenStatus::Failed(step_error(step)));
            assert!(!status.is_disabled(), "{step:?}");
        }
        assert!(!SmartScreenStatus::Pending.is_disabled());
        assert!(!SmartScreenStatus::NotApplicable.is_disabled());
    }

    /// 状態は最初「未確定」で、記録した結果を（複製した持ち手からも）読めること
    #[test]
    fn smartscreen_state_keeps_result() {
        let state = SmartScreenState::default();
        assert_eq!(state.get(), SmartScreenStatus::Pending);
        let in_webview = state.clone();
        in_webview.record(judge_smartscreen(Err(step_error(
            SmartScreenStep::QuerySettings8,
        ))));
        assert_eq!(
            state.get(),
            SmartScreenStatus::Failed(step_error(SmartScreenStep::QuerySettings8))
        );
        in_webview.record(judge_smartscreen(Ok(false)));
        assert!(state.get().is_disabled());
    }

    #[test]
    fn smartscreen_status_text_shows_failure_detail() {
        let text =
            SmartScreenStatus::Failed(step_error(SmartScreenStep::QuerySettings8)).to_string();
        assert!(text.contains("QuerySettings8"), "{text}");
        assert!(text.contains("0x80004002"), "{text}");
        assert!(SmartScreenStatus::StillRequired
            .to_string()
            .contains("true"));
    }

    /// Rust のコードで起動引数を上書きしていないこと（上書きすると wry の既定の
    /// msSmartScreenProtection の無効化が消える）
    #[test]
    fn code_does_not_override_browser_args() {
        // 製品コード（各ファイルの #[cfg(test)] より前）だけを検査する
        let forbidden = [
            "additional_browser_args",
            "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
        ];
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut stack = vec![src];
        let mut checked = 0;
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(&dir).expect("src を読める") {
                let path = entry.expect("項目を読める").path();
                if path.is_dir() {
                    stack.push(path);
                } else if path.extension().is_some_and(|e| e == "rs") {
                    let text = std::fs::read_to_string(&path).expect("ソースを読める");
                    let product = text.split("#[cfg(test)]").next().unwrap_or_default();
                    for word in forbidden {
                        assert!(
                            !product.contains(word),
                            "{} で {word} を使っている。使う場合は msSmartScreenProtection の無効化を含め、この検査を見直すこと",
                            path.display()
                        );
                    }
                    checked += 1;
                }
            }
        }
        assert!(checked >= 2, "検査したソースが少なすぎる: {checked}");
    }

    /// ダウンロードは、許可したオリジンや blob:・data: でも、すべて拒否すること
    #[test]
    fn downloads_are_always_denied() {
        for target in [
            "http://tauri.localhost/note.md",
            "http://localhost:1420/index.html",
            "blob:http://tauri.localhost/0a1b2c3d-0000-0000-0000-000000000000",
            "data:text/plain,abc",
            "https://example.com/file.zip",
        ] {
            let mut destination = std::path::PathBuf::from(r"C:\Users\x\Downloads\file");
            let requested = DownloadEvent::Requested {
                url: url(target),
                destination: &mut destination,
            };
            assert!(!decide_download(&requested), "{target}");
        }
        let finished = DownloadEvent::Finished {
            url: url("http://tauri.localhost/note.md"),
            path: None,
            success: false,
        };
        assert!(!decide_download(&finished));
    }

    /// 権限の要求は、クリップボードの読み取りだけを許し（CM1）、複数ファイルの自動ダウンロードを含めて
    /// ほかはすべて拒否する（プロンプトを出さない）こと
    #[test]
    fn permission_requests_are_denied() {
        for kind in [
            PermissionKind::AutomaticDownloads,
            PermissionKind::Camera,
            PermissionKind::Microphone,
            PermissionKind::Geolocation,
            PermissionKind::Notifications,
            PermissionKind::DisplayCapture,
            PermissionKind::Midi,
            PermissionKind::Sensors,
            PermissionKind::MediaKeySystemAccess,
            PermissionKind::LocalFonts,
            PermissionKind::WindowManagement,
            PermissionKind::PointerLock,
            PermissionKind::FileSystemAccess,
            PermissionKind::Autoplay,
            PermissionKind::Other,
        ] {
            assert!(
                matches!(decide_permission(kind), PermissionResponse::Deny),
                "{kind:?}"
            );
        }
        assert!(matches!(
            decide_permission(PermissionKind::ClipboardRead),
            PermissionResponse::Allow
        ));
    }

    /// どのウィンドウ（main・file）も作る共通の関数で、標準の右クリックのメニューを止めていること（CM1。設計書 12.7.2）。
    /// COM の呼び出しは実物でしか試せないので、create_window の本体が止める処理を呼ぶこと、止める処理が
    /// Settings の AreDefaultContextMenusEnabled を false にして読み戻すことを、ソースで確かめる
    /// （実物での確かめは CM1 の記録）
    #[test]
    fn create_window_disables_default_context_menus() {
        let text = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/webview_guard.rs"),
        )
        .expect("ソースを読める");
        let product = text.split("#[cfg(test)]").next().unwrap_or_default();
        let body_start = product
            .find("pub fn create_window<")
            .expect("create_window がある");
        let body = &product[body_start..];
        let body = &body[..body.find("\n}\n").expect("create_window の終わり")];
        assert!(body.contains("disable_default_context_menus(&window);"));
        // main も file も create_window を通る
        assert!(product.contains("create_window(manager, MAIN_WINDOW_LABEL)"));
        assert!(product.contains("SetAreDefaultContextMenusEnabled(false)"));
        assert!(product.contains("AreDefaultContextMenusEnabled(&mut value)"));
    }

    /// タイトルバーの指定は文字だけを描かず、アイコン・ウィンドウのメニューは残す（設計書 12.10.3。TT1）
    #[cfg(windows)]
    #[test]
    fn caption_options_hide_only_the_text() {
        use windows_sys::Win32::UI::Controls::{
            WTNCA_NODRAWCAPTION, WTNCA_NODRAWICON, WTNCA_NOMIRRORHELP, WTNCA_NOSYSMENU,
        };
        let options = caption_options();
        assert_eq!(options.dwFlags, WTNCA_NODRAWCAPTION);
        assert_eq!(options.dwMask, WTNCA_NODRAWCAPTION);
        for kept in [WTNCA_NODRAWICON, WTNCA_NOSYSMENU, WTNCA_NOMIRRORHELP] {
            assert_eq!(options.dwFlags & kept, 0);
            assert_eq!(options.dwMask & kept, 0);
        }
    }

    /// どのウィンドウ（main・file）も作る共通の関数で、タイトルバーの文字を描かない指定を当てること（TT1。設計書 12.10.3）。
    /// 描かれ方は実物でしか見られないので、create_window の本体が呼ぶこと、メインスレッドへ送って当てることを
    /// ソースで確かめる（実物での確かめは TT1 の記録）
    #[test]
    fn create_window_hides_caption_text() {
        let text = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/webview_guard.rs"),
        )
        .expect("ソースを読める");
        let product = text.split("#[cfg(test)]").next().unwrap_or_default();
        let body_start = product
            .find("pub fn create_window<")
            .expect("create_window がある");
        let body = &product[body_start..];
        let body = &body[..body.find("\n}\n").expect("create_window の終わり")];
        assert!(body.contains("hide_caption_text(&window, visible);"));
        // 隠して作り、指定を当ててから出す（作った直後の一瞬に文字が見えないように）
        assert!(body.contains("let visible = window_config.visible;"));
        assert!(body.contains("window_config.visible = false;"));
        let hide_start = product
            .find("#[cfg(windows)]\nfn hide_caption_text<")
            .expect("hide_caption_text がある");
        let hide = &product[hide_start..];
        let hide = &hide[..hide.find("\n}\n").expect("hide_caption_text の終わり")];
        assert!(hide.contains("window.run_on_main_thread("));
        assert!(hide.contains("set_caption_text_hidden(hwnd.0)"));
        // 指定の後に出し、送れなかったときもその場で出す
        let applied = hide
            .find("set_caption_text_hidden(hwnd.0)")
            .unwrap_or(usize::MAX);
        let shown = hide.find("show_window(&target);").expect("指定の後に出す");
        assert!(applied < shown);
        assert!(hide.contains("show_window(window);"));
    }

    /// 標準の枠の Win32 のウィンドウに指定を当てると成功し、ウィンドウのタイトルの文字列（タスクバー・Alt+Tab に
    /// 出る名前）は残り、後から変えても読める（設計書 12.10.3。TT1）。見えないウィンドウで確かめる
    #[cfg(windows)]
    #[test]
    fn caption_text_hidden_keeps_window_title() {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, GetWindowTextW, SetWindowTextW, WS_OVERLAPPEDWINDOW,
        };
        fn wide(s: &str) -> Vec<u16> {
            s.encode_utf16().chain(std::iter::once(0)).collect()
        }
        fn title(hwnd: windows_sys::Win32::Foundation::HWND) -> String {
            let mut buf = [0u16; 256];
            // SAFETY: buf はこの関数の中で生きていて、長さを渡している
            let len = unsafe { GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
            String::from_utf16_lossy(&buf[..usize::try_from(len).unwrap_or(0)])
        }
        let class = wide("STATIC");
        let first = wide("EarlyMD");
        // SAFETY: 組み込みのクラス STATIC で、親の無い見えないウィンドウを作る。文字列は呼び出しの間生きている
        let hwnd = unsafe {
            CreateWindowExW(
                0,
                class.as_ptr(),
                first.as_ptr(),
                WS_OVERLAPPEDWINDOW,
                0,
                0,
                400,
                300,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null(),
            )
        };
        assert!(!hwnd.is_null(), "試験のウィンドウを作れる");
        let applied = set_caption_text_hidden(hwnd);
        let kept = title(hwnd);
        let next = wide("メモ - EarlyMD");
        // SAFETY: 上で作ったウィンドウに、生きている文字列を渡す
        let set = unsafe { SetWindowTextW(hwnd, next.as_ptr()) };
        let changed = title(hwnd);
        // SAFETY: 上で作ったウィンドウを壊す
        unsafe { DestroyWindow(hwnd) };
        assert_eq!(applied, Ok(()));
        assert_eq!(kept, "EarlyMD");
        assert_ne!(set, 0);
        assert_eq!(changed, "メモ - EarlyMD");
    }

    /// A を止める開発用の環境変数は、製品ビルドでは見ない（cfg!(debug_assertions) と組で調べる）
    #[test]
    fn dev_skip_of_context_menu_setting_is_debug_only() {
        let text = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/webview_guard.rs"),
        )
        .expect("ソースを読める");
        let product = text.split("#[cfg(test)]").next().unwrap_or_default();
        assert!(product.contains(
            "cfg!(debug_assertions) && std::env::var_os(DEV_SKIP_CONTEXT_MENU_SETTING_ENV).is_some()"
        ));
        // 環境変数が無ければ止める（テストの実行の環境には無い）
        if std::env::var_os(DEV_SKIP_CONTEXT_MENU_SETTING_ENV).is_none() {
            assert!(!skip_context_menu_setting_for_dev());
        }
    }

    /// 旧名の開発の環境変数（EW_NOTES_DEV_SKIP_CONTEXT_MENU_SETTING）は見ない（設計書 14.1。RN2）。
    /// 新しい名前の変数はどの試験も付けないので、旧名だけを付けた状態になる
    #[test]
    fn old_dev_skip_of_context_menu_setting_env_is_ignored() {
        assert!(std::env::var_os(DEV_SKIP_CONTEXT_MENU_SETTING_ENV).is_none());
        std::env::set_var("EW_NOTES_DEV_SKIP_CONTEXT_MENU_SETTING", "1");
        let seen = skip_context_menu_setting_for_dev();
        std::env::remove_var("EW_NOTES_DEV_SKIP_CONTEXT_MENU_SETTING");
        assert!(!seen);
    }

    /// メインウィンドウは設定から自動では作らず、create_main_window で作ること
    #[test]
    fn main_window_is_created_by_code() {
        let context: tauri::Context<tauri::Wry> = tauri::generate_context!();
        let window = context
            .config()
            .app
            .windows
            .iter()
            .find(|w| w.label == MAIN_WINDOW_LABEL)
            .expect("メインウィンドウの設定がある");
        assert!(
            !window.create,
            "\"create\": false にしないと、ナビゲーション制御の無いウィンドウが作られる"
        );
    }

    /// additionalBrowserArgs を設定すると wry の既定の引数（msSmartScreenProtection の無効化）が
    /// 置き換わって消えるため、設定する場合は同じ無効化を含めること
    #[test]
    fn browser_args_keep_smartscreen_disabled() {
        let context: tauri::Context<tauri::Wry> = tauri::generate_context!();
        for window in &context.config().app.windows {
            if let Some(args) = &window.additional_browser_args {
                let disabled = args
                    .split_whitespace()
                    .filter_map(|arg| arg.strip_prefix("--disable-features="))
                    .flat_map(|list| list.split(','))
                    .any(|feature| feature == "msSmartScreenProtection");
                assert!(
                    disabled,
                    "additionalBrowserArgs に msSmartScreenProtection の無効化が無い: {args}"
                );
            }
        }
    }
}
