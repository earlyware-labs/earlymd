//! 多重起動の防止と 2 つ目の起動からの引き渡し（設計書 12.3 の 1・12.6.3、F-10・FM-02）
//!
//! - 判定：名前付きのミューテックス。名前は `Local\`（ログオンのセッションごと）の名前空間に、
//!   ユーザーの SID を含めて作る（ユーザーごと・セッションごと。管理者権限は要らない）。
//!   既にあれば 2 つ目の起動の候補。最初の起動が異常終了すれば、OS がハンドルを閉じてミューテックスは消える。
//! - 引き渡し：名前付きパイプ（FM1 で名前付きイベントから替えた。開くファイルのパスを運ぶため）。
//!   - 名前：`\\.\pipe\local.earlymd.app.<SID>.<ログオンセッションの番号>[.<開発ビルドの区別>].open`。
//!     パイプには名前空間が無いので、セッションの番号を名前に入れてミューテックスと同じ範囲にする。
//!   - 最初の起動は、ミューテックスを取った直後（ウィンドウを作る前）に `FILE_FLAG_FIRST_PIPE_INSTANCE` で受け口を作る。
//!     先に作られていれば（名前の先取り）引き渡しを受けずに普通に動く。セキュリティ記述子は今のログオンセッションの
//!     ログオン SID（取れなければユーザーの SID）だけに読み書きを許す。`PIPE_REJECT_REMOTE_CLIENTS` を付ける。
//!   - 2 つ目は `AllowSetForegroundWindow(ASFW_ANY)` で前面の権利を譲ってから、頼み
//!     `{"v":1,"paths":[…]}`（UTF-8 の JSON。64 KiB まで）を送り、応答 `{"v":1,"ok":true}` を待つ。合わせて最大 3 秒で、
//!     応答が来たときだけ終了する。来なければ**終了せずに普通に起動する**（名前を先に取られても起動できなくならないことを
//!     優先し、まれに 2 つ起動することは受け入れる。設計書 12.3）。
//!   - 最初の起動の待ち受けは、正しい形の頼みを読んだらすぐ応答を返し（振り分けの前）、頼みを処理役に渡す。処理役を
//!     設定する前（ウィンドウを作る前）に届いた頼みも失わない。受け取った頼みは信用せず形を確かめる（絶対パスでない・
//!     NUL を含む・長すぎるパスは捨てる）。
//!
//! 設計書 2 章のとおり `tauri-plugin-single-instance` は使わない（名前の規則と判定を自分で決めてテストできるよう、
//! Win32 の API で直接作る。windows-sys の機能を足しただけで新しいクレートは増えない）。

use std::io;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

/// 名前の共通の頭（アプリの識別子。tauri.conf.json の identifier）
const NAME_PREFIX: &str = "local.earlymd.app";

/// 2 つ目が応答を待つ時間（1 回分）
pub const HANDOFF_WAIT: Duration = Duration::from_millis(1500);
/// 2 つ目が頼む回数（合わせて最大 3 秒待つ）
pub const HANDOFF_ATTEMPTS: u32 = 2;
/// 頼みの大きさの上限（バイト）
pub const MAX_REQUEST_BYTES: usize = 64 * 1024;
/// パス 1 つの長さの上限（UTF-16 の単位）
const MAX_PATH_UTF16: usize = 32_767;

/// 判定と引き渡しに使う名前
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstanceNames {
    pub mutex: String,
    /// 2 つ目 → 最初の起動の頼みのパイプ
    pub pipe: String,
}

/// 名前を作る。
///
/// - `user_sid`：ユーザーの SID の文字列（`S-1-5-21-…`）
/// - `session`：ログオンセッションの番号（パイプの名前に入れる）
/// - `variant`：開発ビルドでアプリのデータの置き場所を差し替えているとき（`EARLYMD_DEV_DATA_DIR`）の区別
pub fn instance_names(user_sid: &str, session: u32, variant: Option<&str>) -> InstanceNames {
    let base = match variant {
        Some(v) => format!("{NAME_PREFIX}.{user_sid}.{v}"),
        None => format!("{NAME_PREFIX}.{user_sid}"),
    };
    let pipe = match variant {
        Some(v) => format!(r"\\.\pipe\{NAME_PREFIX}.{user_sid}.{session}.{v}.open"),
        None => format!(r"\\.\pipe\{NAME_PREFIX}.{user_sid}.{session}.open"),
    };
    InstanceNames {
        mutex: format!("Local\\{base}.instance"),
        pipe,
    }
}

/// アプリの名前（今のユーザー・セッション・開発ビルドの差し替え）を求める
pub fn app_instance_names() -> io::Result<InstanceNames> {
    let sid = sys::current_user_sid()?;
    let session = sys::current_session_id();
    let variant = crate::config::dev_data_dir().map(|dir| {
        use sha2::{Digest, Sha256};
        let digest = Sha256::digest(dir.to_string_lossy().to_lowercase().as_bytes());
        digest[..8]
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    });
    Ok(instance_names(&sid, session, variant.as_deref()))
}

/// 判定の結果
#[derive(Debug)]
pub enum Decision {
    /// 最初の起動。ロックはアプリが終わるまで持つ
    Primary(InstanceLock),
    /// 2 つ目の起動で、最初の起動が頼みを受けた。終了してよい
    HandedOff,
    /// 防止なしで普通に起動する（判定できない・相手が応答しない）。理由はログ用
    Unprotected(String),
}

/// 多重起動を判定し、2 つ目なら最初の起動に `paths`（空なら「Vault のウィンドウを前面に」）を渡す。
///
/// 終了してよいのは、最初の起動から応答が届いたときだけ。それ以外は起動を止めない。
pub fn decide(names: &InstanceNames, paths: &[String], wait: Duration, attempts: u32) -> Decision {
    match sys::create_mutex(&names.mutex) {
        Ok(Some(mutex)) => match InstanceLock::start(names, mutex) {
            Ok(lock) => Decision::Primary(lock),
            Err(err) => Decision::Unprotected(format!("引き渡しの受け口を作れない: {err}")),
        },
        Ok(None) => match activate_existing(names, paths, wait * attempts.max(1)) {
            Ok(true) => Decision::HandedOff,
            Ok(false) => Decision::Unprotected(
                "既存の起動から応答が無い（名前が先に取られている可能性）".into(),
            ),
            Err(err) => Decision::Unprotected(format!("既存の起動に頼めない: {err}")),
        },
        Err(err) => Decision::Unprotected(format!("多重起動を判定できない: {err}")),
    }
}

/// 頼みの JSON を作る（大きさの上限を超える分のパスは入れない）。（本文、入れなかったパス）
pub fn encode_request(paths: &[String]) -> (Vec<u8>, Vec<String>) {
    let mut kept: Vec<&String> = Vec::new();
    let mut dropped = Vec::new();
    for p in paths {
        kept.push(p);
        let body = serde_json::json!({ "v": 1, "paths": kept });
        if body.to_string().len() > MAX_REQUEST_BYTES {
            kept.pop();
            dropped.push(p.clone());
        }
    }
    let body = serde_json::json!({ "v": 1, "paths": kept });
    (body.to_string().into_bytes(), dropped)
}

/// 受け取った頼みを確かめる。形が違えば None。パスは絶対パスでない・NUL を含む・長すぎるものを捨てる
pub fn decode_request(bytes: &[u8]) -> Option<Vec<String>> {
    if bytes.len() > MAX_REQUEST_BYTES {
        return None;
    }
    let value: serde_json::Value = serde_json::from_slice(bytes).ok()?;
    if value.get("v")?.as_u64()? != 1 {
        return None;
    }
    let paths = value.get("paths")?.as_array()?;
    Some(
        paths
            .iter()
            .filter_map(|p| p.as_str())
            .filter(|p| {
                !p.contains('\0')
                    && p.encode_utf16().count() <= MAX_PATH_UTF16
                    && std::path::Path::new(p).is_absolute()
            })
            .map(str::to_string)
            .collect(),
    )
}

/// 応答の本文
const ACK: &[u8] = br#"{"v":1,"ok":true}"#;

/// 最初の起動に頼みを送り、応答を期限つきで待つ（2 つ目の起動が呼ぶ）。応答が来たら true
fn activate_existing(names: &InstanceNames, paths: &[String], total: Duration) -> io::Result<bool> {
    sys::allow_any_foreground();
    let (body, dropped) = encode_request(paths);
    if !dropped.is_empty() {
        eprintln!("頼みに入りきらないパスを送らなかった: {dropped:?}");
    }
    let pipe = names.pipe.clone();
    let deadline = Instant::now() + total;
    let (tx, rx) = std::sync::mpsc::channel();
    // パイプの読み書きは期限で止められないので、別のスレッドで行い、期限を過ぎたら待たずに進む
    std::thread::Builder::new()
        .name("single-instance-client".into())
        .spawn(move || {
            let _ = tx.send(sys::send_request(&pipe, &body, deadline));
        })?;
    match rx.recv_timeout(total + Duration::from_millis(200)) {
        Ok(Ok(reply)) => Ok(reply == ACK),
        Ok(Err(err)) => Err(err),
        Err(_) => Ok(false),
    }
}

type Callback = Arc<dyn Fn(Vec<String>) + Send + Sync>;

/// 待ち受けのスレッドと `listen` が共有する状態
#[derive(Default)]
struct Shared {
    /// 頼みを渡す処理（ウィンドウを作れるようになってから設定される）
    callback: Option<Callback>,
    /// 処理が設定される前に届いた頼み
    pending: Vec<Vec<String>>,
}

/// 最初の起動が持つロック。落とすと待ち受けを止め、ミューテックスを閉じる
pub struct InstanceLock {
    _mutex: sys::Handle,
    pipe: String,
    stop: Arc<AtomicBool>,
    shared: Arc<Mutex<Shared>>,
    listener: Option<std::thread::JoinHandle<()>>,
}

impl std::fmt::Debug for InstanceLock {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("InstanceLock").finish_non_exhaustive()
    }
}

fn lock_shared(shared: &Mutex<Shared>) -> std::sync::MutexGuard<'_, Shared> {
    shared.lock().unwrap_or_else(PoisonError::into_inner)
}

impl InstanceLock {
    /// ミューテックスを取った後に、パイプの最初の受け口を作って待ち受けのスレッドを始める
    fn start(names: &InstanceNames, mutex: sys::Handle) -> io::Result<Self> {
        let security = sys::PipeSecurity::for_current_logon()?;
        let first = sys::create_pipe(&names.pipe, &security, true)?;
        let stop = Arc::new(AtomicBool::new(false));
        let shared = Arc::new(Mutex::new(Shared::default()));
        let (thread_stop, thread_shared, pipe) =
            (Arc::clone(&stop), Arc::clone(&shared), names.pipe.clone());
        let listener = std::thread::Builder::new()
            .name("single-instance".into())
            .spawn(move || {
                let mut current = first;
                loop {
                    let connected = sys::connect(&current);
                    if thread_stop.load(Ordering::SeqCst) {
                        break;
                    }
                    // 次の接続のための受け口を、この頼みを処理する前に用意する（2 つ目が隙間に当たらないように）
                    let next = match sys::create_pipe(&pipe, &security, false) {
                        Ok(next) => next,
                        Err(err) => {
                            eprintln!("引き渡しの受け口を作り直せない（待ち受けを止める）: {err}");
                            break;
                        }
                    };
                    if connected.is_ok() {
                        if let Some(bytes) = sys::read_message(&current, MAX_REQUEST_BYTES) {
                            if let Some(paths) = decode_request(&bytes) {
                                // 振り分けの前に応答する（2 つ目をすぐ終了させる）
                                sys::write_and_disconnect(&current, ACK);
                                let callback = {
                                    let mut shared = lock_shared(&thread_shared);
                                    match shared.callback.clone() {
                                        Some(cb) => Some(cb),
                                        None => {
                                            shared.pending.push(paths.clone());
                                            None
                                        }
                                    }
                                };
                                if let Some(cb) = callback {
                                    cb(paths);
                                }
                            }
                        }
                    }
                    drop(current);
                    current = next;
                }
            })?;
        Ok(InstanceLock {
            _mutex: mutex,
            pipe: names.pipe.clone(),
            stop,
            shared,
            listener: Some(listener),
        })
    }

    /// 2 つ目の起動から頼まれたら呼ぶ処理を設定する（待ち受けのスレッドで呼ぶ）。
    /// 設定する前に届いていた頼みも、届いた順に渡す（後から届く頼みより先に渡すよう、共有の状態のロックの中で渡す。
    /// そのため `on_request` は頼みを処理の列に積むだけの短い処理にする）。
    /// 2 回目以降の呼び出しは何もしない
    pub fn listen(
        &self,
        on_request: impl Fn(Vec<String>) + Send + Sync + 'static,
    ) -> io::Result<()> {
        let callback: Callback = Arc::new(on_request);
        let mut shared = lock_shared(&self.shared);
        if shared.callback.is_some() {
            return Ok(());
        }
        for paths in std::mem::take(&mut shared.pending) {
            callback(paths);
        }
        shared.callback = Some(callback);
        Ok(())
    }
}

impl Drop for InstanceLock {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(thread) = self.listener.take() {
            // 接続を待っている待ち受けを、自分でつないで起こす
            let deadline = Instant::now() + Duration::from_secs(2);
            while !thread.is_finished() && Instant::now() < deadline {
                sys::poke(&self.pipe);
                std::thread::sleep(Duration::from_millis(10));
            }
            if thread.is_finished() {
                let _ = thread.join();
            }
        }
    }
}

#[cfg(windows)]
mod sys {
    use std::fs::{File, OpenOptions};
    use std::io::{self, Read, Write};
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::time::{Duration, Instant};

    use windows_sys::Win32::Foundation::{
        GetLastError, LocalFree, ERROR_ALREADY_EXISTS, ERROR_INSUFFICIENT_BUFFER,
        ERROR_PIPE_CONNECTED, HANDLE, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        SDDL_REVISION_1,
    };
    use windows_sys::Win32::Security::{
        GetTokenInformation, TokenLogonSid, TokenUser, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES,
        TOKEN_GROUPS, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        FlushFileBuffers, FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX,
    };
    use windows_sys::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, WaitNamedPipeW,
        PIPE_READMODE_MESSAGE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_MESSAGE,
        PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
    };
    use windows_sys::Win32::System::RemoteDesktop::ProcessIdToSessionId;
    use windows_sys::Win32::System::Threading::{
        CreateMutexW, GetCurrentProcess, GetCurrentProcessId, OpenProcessToken,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{AllowSetForegroundWindow, ASFW_ANY};

    /// 閉じ忘れないハンドル
    #[derive(Debug)]
    pub struct Handle(OwnedHandle);

    impl Handle {
        /// SAFETY: `raw` は有効で、ほかに閉じる者がいないハンドル
        pub unsafe fn from_raw(raw: HANDLE) -> Self {
            Handle(OwnedHandle::from_raw_handle(raw))
        }

        pub fn handle(&self) -> HANDLE {
            self.0.as_raw_handle()
        }
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// 名前付きのミューテックスを作る。既にあれば None（2 つ目の起動の候補）
    pub fn create_mutex(name: &str) -> io::Result<Option<Handle>> {
        let name = wide(name);
        // SAFETY: 名前は NUL 終端。所有はしない（あるかどうかだけで判定する）
        let raw = unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) };
        // SAFETY: 引数なし（CreateMutexW の直後に読む）
        let last = unsafe { GetLastError() };
        if raw.is_null() {
            return Err(io::Error::from_raw_os_error(last as i32));
        }
        // SAFETY: 成功したハンドルで、ほかに閉じる者はいない
        let handle = unsafe { Handle::from_raw(raw) };
        if last == ERROR_ALREADY_EXISTS {
            return Ok(None);
        }
        Ok(Some(handle))
    }

    /// パイプのセキュリティ記述子（LocalAlloc で確保したもの。落とすと解放する）
    pub struct PipeSecurity(PSECURITY_DESCRIPTOR);

    // SAFETY: 記述子は読むだけで、作った後は変えない
    unsafe impl Send for PipeSecurity {}

    impl PipeSecurity {
        /// 今のログオンセッションのログオン SID（取れなければユーザーの SID）だけに読み書きを許す
        pub fn for_current_logon() -> io::Result<PipeSecurity> {
            let sid = current_logon_sid().or_else(|_| current_user_sid())?;
            Self::for_sid(&sid)
        }

        /// `sid` だけに全権を許す（継承しない）
        pub fn for_sid(sid: &str) -> io::Result<PipeSecurity> {
            let sddl = wide(&format!("D:P(A;;GA;;;{sid})"));
            let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
            // SAFETY: SDDL は NUL 終端。成功すれば sd に LocalAlloc の領域が入る
            let ok = unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    sddl.as_ptr(),
                    SDDL_REVISION_1,
                    &mut sd,
                    std::ptr::null_mut(),
                )
            };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(PipeSecurity(sd))
        }
    }

    impl Drop for PipeSecurity {
        fn drop(&mut self) {
            // SAFETY: ConvertStringSecurityDescriptorToSecurityDescriptorW が確保した領域を一度だけ解放する
            unsafe { LocalFree(self.0) };
        }
    }

    /// パイプの受け口を 1 つ作る（`first` なら同じ名前が既にあれば失敗する）
    pub fn create_pipe(name: &str, security: &PipeSecurity, first: bool) -> io::Result<File> {
        let name = wide(name);
        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: security.0,
            bInheritHandle: 0,
        };
        let open_mode = PIPE_ACCESS_DUPLEX
            | if first {
                FILE_FLAG_FIRST_PIPE_INSTANCE
            } else {
                0
            };
        // SAFETY: 名前は NUL 終端、sa は呼び出しの間生きている
        let raw = unsafe {
            CreateNamedPipeW(
                name.as_ptr(),
                open_mode,
                PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                PIPE_UNLIMITED_INSTANCES,
                4096,
                super::MAX_REQUEST_BYTES as u32 + 1024,
                0,
                &sa,
            )
        };
        if raw == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: 成功したハンドルで、ほかに閉じる者はいない
        Ok(unsafe { File::from_raw_handle(raw) })
    }

    /// 2 つ目がつなぐのを待つ
    pub fn connect(pipe: &File) -> io::Result<()> {
        // SAFETY: 有効なパイプのハンドル。同期で待つ
        let ok = unsafe { ConnectNamedPipe(pipe.as_raw_handle(), std::ptr::null_mut()) };
        if ok != 0 {
            return Ok(());
        }
        // SAFETY: 引数なし
        let last = unsafe { GetLastError() };
        if last == ERROR_PIPE_CONNECTED {
            Ok(())
        } else {
            Err(io::Error::from_raw_os_error(last as i32))
        }
    }

    /// 1 つのメッセージを読む。上限を超える・読めなければ None
    pub fn read_message(pipe: &File, max: usize) -> Option<Vec<u8>> {
        let mut buf = vec![0u8; max + 1];
        let mut reader = pipe;
        match reader.read(&mut buf) {
            Ok(n) if n <= max => {
                buf.truncate(n);
                Some(buf)
            }
            // ERROR_MORE_DATA（上限を超えるメッセージ）・ほかの失敗
            _ => None,
        }
    }

    /// 応答を書いて切る
    pub fn write_and_disconnect(pipe: &File, body: &[u8]) {
        let mut writer = pipe;
        let _ = writer.write(body);
        // SAFETY: 有効なパイプのハンドル
        unsafe {
            FlushFileBuffers(pipe.as_raw_handle());
            DisconnectNamedPipe(pipe.as_raw_handle());
        }
    }

    /// 待ち受けを起こすために、自分でつないですぐ切る
    pub fn poke(pipe: &str) {
        let _ = OpenOptions::new().read(true).write(true).open(pipe);
    }

    /// 2 つ目：つないで頼みを送り、応答を読む（期限まで、受け口が空くのを待つ）
    pub fn send_request(pipe: &str, body: &[u8], deadline: Instant) -> io::Result<Vec<u8>> {
        let file = loop {
            match OpenOptions::new().read(true).write(true).open(pipe) {
                Ok(f) => break f,
                Err(err) => {
                    let now = Instant::now();
                    if now >= deadline {
                        return Err(err);
                    }
                    match err.raw_os_error() {
                        // ERROR_PIPE_BUSY：受け口が空くのを待つ
                        Some(231) => {
                            let ms = (deadline - now).as_millis().min(500) as u32;
                            let name = wide(pipe);
                            // SAFETY: 名前は NUL 終端
                            unsafe { WaitNamedPipeW(name.as_ptr(), ms.max(1)) };
                        }
                        // ERROR_FILE_NOT_FOUND：受け口がまだ無い・作り直している
                        Some(2) => std::thread::sleep(Duration::from_millis(50)),
                        _ => return Err(err),
                    }
                }
            }
        };
        let mut file = file;
        let written = file.write(body)?;
        if written != body.len() {
            return Err(io::Error::other("頼みを書ききれなかった"));
        }
        let mut reply = vec![0u8; 256];
        let n = file.read(&mut reply)?;
        reply.truncate(n);
        Ok(reply)
    }

    /// どのプロセスにも前面に出ることを許す（2 つ目の起動が、自分の前面の権利を最初の起動に譲る）
    pub fn allow_any_foreground() {
        // SAFETY: 引数は定数。失敗しても（前面の権利が無い）前面に出ないだけ
        unsafe { AllowSetForegroundWindow(ASFW_ANY) };
    }

    /// 今のプロセスのログオンセッションの番号（取れなければ 0）
    pub fn current_session_id() -> u32 {
        let mut id = 0u32;
        // SAFETY: 出力先は有効
        if unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut id) } == 0 {
            return 0;
        }
        id
    }

    /// トークンの情報を読む（`class` の構造体のバイト列を u64 の並びで返す）
    fn token_information(class: i32) -> io::Result<Vec<u64>> {
        let mut token: HANDLE = std::ptr::null_mut();
        // SAFETY: 自分のプロセスの擬似ハンドル。出力先は有効
        if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: 成功したトークンのハンドル
        let token = unsafe { Handle::from_raw(token) };
        let mut len = 0u32;
        // SAFETY: 大きさを問い合わせるだけ（ERROR_INSUFFICIENT_BUFFER で失敗する）
        unsafe { GetTokenInformation(token.handle(), class, std::ptr::null_mut(), 0, &mut len) };
        // SAFETY: 引数なし
        let last = unsafe { GetLastError() };
        if last != ERROR_INSUFFICIENT_BUFFER || len == 0 {
            return Err(io::Error::from_raw_os_error(last as i32));
        }
        let mut buf = vec![0u64; (len as usize).div_ceil(8)];
        // SAFETY: buf は len バイト以上
        if unsafe {
            GetTokenInformation(
                token.handle(),
                class,
                buf.as_mut_ptr().cast(),
                len,
                &mut len,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(buf)
    }

    /// SID を文字列にする
    ///
    /// SAFETY: `sid` は有効な SID を指す
    unsafe fn sid_text(sid: *mut core::ffi::c_void) -> io::Result<String> {
        let mut text: *mut u16 = std::ptr::null_mut();
        if ConvertSidToStringSidW(sid, &mut text) == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut n = 0;
        while *text.add(n) != 0 {
            n += 1;
        }
        let s = String::from_utf16_lossy(std::slice::from_raw_parts(text, n));
        LocalFree(text.cast());
        Ok(s)
    }

    /// 今のユーザーの SID の文字列
    pub fn current_user_sid() -> io::Result<String> {
        let buf = token_information(TokenUser)?;
        // SAFETY: GetTokenInformation が TOKEN_USER を書き込んだ（並びは u64 で満たす）。SID は buf の中を指す
        unsafe {
            let user = &*(buf.as_ptr() as *const TOKEN_USER);
            sid_text(user.User.Sid)
        }
    }

    /// 今のログオンセッションのログオン SID の文字列
    pub fn current_logon_sid() -> io::Result<String> {
        let buf = token_information(TokenLogonSid)?;
        // SAFETY: GetTokenInformation が TOKEN_GROUPS を書き込んだ。SID は buf の中を指す
        unsafe {
            let groups = &*(buf.as_ptr() as *const TOKEN_GROUPS);
            if groups.GroupCount == 0 {
                return Err(io::Error::other("ログオン SID が無い"));
            }
            sid_text(groups.Groups[0].Sid)
        }
    }
}

#[cfg(not(windows))]
mod sys {
    use std::fs::File;
    use std::io;
    use std::time::Instant;

    #[derive(Debug)]
    pub struct Handle;
    pub struct PipeSecurity;
    fn unsupported() -> io::Error {
        io::Error::new(io::ErrorKind::Unsupported, "Windows 以外では使えない")
    }
    impl PipeSecurity {
        pub fn for_current_logon() -> io::Result<PipeSecurity> {
            Err(unsupported())
        }
    }
    pub fn create_mutex(_: &str) -> io::Result<Option<Handle>> {
        Err(unsupported())
    }
    pub fn create_pipe(_: &str, _: &PipeSecurity, _: bool) -> io::Result<File> {
        Err(unsupported())
    }
    pub fn connect(_: &File) -> io::Result<()> {
        Err(unsupported())
    }
    pub fn read_message(_: &File, _: usize) -> Option<Vec<u8>> {
        None
    }
    pub fn write_and_disconnect(_: &File, _: &[u8]) {}
    pub fn poke(_: &str) {}
    pub fn send_request(_: &str, _: &[u8], _: Instant) -> io::Result<Vec<u8>> {
        Err(unsupported())
    }
    pub fn allow_any_foreground() {}
    pub fn current_session_id() -> u32 {
        0
    }
    pub fn current_user_sid() -> io::Result<String> {
        Err(unsupported())
    }
}

#[cfg(all(test, windows))]
mod tests;
