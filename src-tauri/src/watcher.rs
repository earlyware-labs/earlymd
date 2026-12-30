//! Vault の監視と自分の書き込みの除外（実装計画 A4、設計書 8.5、IPC 契約 6 章）
//!
//! # 仕組み
//!
//! - **読み取り**（[`backend`]）：Vault の最上位を `ReadDirectoryChangesW` で配下ごと監視するスレッド。
//!   受け取った記録を「変更の一覧」「あふれ」「エラー」にして処理役へ送る。
//!   - 記録が捨てられた（`ERROR_NOTIFY_ENUM_DIR`、または成功なのに 0 バイト）ときは「あふれ」。
//!   - 最初の読み取りは [`WatchSession::start`] の中で出す。ここから後の変更が記録される（初回の走査より先に監視を始める）。
//!   - 読み取りを続けられなくなったら（エラーが続く・読み取りを出し直せない・最初から開けない）「エラー」を送り、
//!     間隔を延ばしながら（1 秒から最大 30 秒）フォルダを開き直す。開き直せたら、止まっていた間の変更を拾うため
//!     もう一度「エラー」（監視を再開した）を送る。どちらも処理役が Vault 全体を走査し直す。
//! - **処理役**（`Worker`）：最初の記録から 200 ミリ秒まとめてから処理する。Vault の中身の写し（パス → 種類・
//!   更新日時・大きさ・指紋）を持ち、記録に出てきたパスごとにディスクの今の状態を調べて写しと比べ、
//!   違いを `vault-changed`（`origin: "external"`）で送る。名前変更は「旧名」「新名」の組から `renamed` にする。
//!   - 写しは `open_vault` の走査の直後に作る（[`WatchSession::prepare`]）。それより前に届いた記録は、
//!     写しを処理役に渡した後（[`WatchSession::install`]）に当てはめる。
//!   - **内容の照合**：ノートは写しに指紋（更新日時・大きさ・SHA-256）を持ち、通知・再走査のたびに指紋を求めて
//!     3 つすべてで比べる（同じ大きさで更新日時を戻した書き換えも見つける。IPC 契約 3.2）。ノート以外のファイルは、
//!     一度変更を見つけるまでは更新日時と大きさで比べ、その後は指紋で比べる（大きな添付を開くたびに読まないため）。
//!   - **写しを作るときは内容を読まない**（O2）：`open_vault` の写しも、開いた後に見つけた項目（外部の作成・
//!     再走査で増えたもの）も、ノートを更新日時と大きさだけで写しに入れ、SHA-256 は「未計算」（`fingerprint: None`）
//!     にしておく（OneDrive のクラウドだけのノート（ほかの PC で作られたものはふつうこの状態で届く）を、監視の
//!     スレッドで 1 件ずつ取り込まないため）。SHA-256 は、索引が読んだ内容の指紋で埋める（二度読みしない）：
//!     初めの作成は [`Watchers::fill`]、開いた後は、送った変更を索引に当てはめるときに読んだ指紋
//!     （[`EventSink::changed_and_read`]）。
//!     埋めるのは、写しの更新日時・大きさが索引の読んだ指紋と一致し、そのパスの通知・書き換え・調べ直しが
//!     残っていないときだけ（索引が読む前に変わったものは未計算のまま残す）。
//!     **未計算のノートに通知が来たら**（再走査を含む）、更新日時・大きさが同じでも指紋を求め、`modified` として
//!     送る（比べる基準が無いので、変更として知らせる側に倒す。画面は、タブの指紋と同じなら何もしない）。
//!   - **あふれ・エラー**：`vault-rescan`（`started`）を送り、Vault 全体を走査し直して写しと照合した差分を送る。
//!     走査している間に届いた記録の対象（とその配下）は照合から外し、走査の後に、フォルダならその配下全体を
//!     照合し直す。この後当てと、書き換え中の操作で保留したものがすべて片付いてから `finished`（実際の一覧）を送る。
//!     読めないパスを解く処理があふれなどで無くなったら、5 秒後の調べ直しを入れ直す（[`Worker::reserve_unresolved`]）。
//!     走査に失敗したら `finished` を送らず、間隔を延ばしながら走査し直す（その間は再走査中のまま）。
//!   - **同じ名前の別のフォルダ**：削除か旧名の記録が届いたのに、照合のときに同じフォルダが見つかったら、別の
//!     フォルダに替わったかもしれないので、配下全体を写しと比べる（`Worker::compare_replaced`）。
//! - **除外**：名前が `.` で始まる要素を含むパス（`.obsidian`、`.git`、保存用の `.*.tmp`・`.*.bak.tmp`・前の版の `.*.bak`）は
//!   A1 の規則（[`is_excluded_rel`]）で除く。アプリのコマンドが知らせた変更にも同じ規則を当てる。
//!   フォルダへのリンクの中には入らない（A1 の走査と同じ）。
//! - 読めない（使用中など）ファイルは 200 ミリ秒ごとに 25 回調べ直し、それでも読めなければ 5 秒ごとに調べ直す。
//! - **Vault の番号**（IPC 契約 1.1 の 6 章）：送るイベント（`vault-changed`・`vault-rescan` の `started`・`finished`）
//!   にはすべて、監視している Vault の番号（`VaultInfo.session`）を付ける。番号は `open_vault` が監視を始める前に
//!   振り、処理役を作るときに Vault から受け取って変えない。前の Vault の監視が新しい番号で送ることはない。
//!
//! # 自分の書き込みの除外（設計書 8.5）
//!
//! コマンドは、ファイルに触れる前に [`Watchers::begin`] に**最初に取り出した Vault**と対象のパスを渡す。
//! 今の監視がその Vault のものでなければ（その間に別の Vault を開いた）None が返り、何も知らせない。
//! 返る [`Operation`] を持っている間、処理役はそのパス（とその配下）の記録を保留する。結果は、操作を始めた
//! 監視にだけ届く。
//!
//! 処理役は、ディスクを読んだ**後**にも、読んだパスが書き換え中かを確かめる。読む前に確かめただけでは、確かめて
//! から読むまでの間に始まって終わった操作（たとえば同じパスの名前変更）の結果を読み、外部の変更として送ってしまう。
//! 読んだ後に書き換え中で、読んだ結果がパスの有無・綴り・種類の違い（アプリの名前変更・作成・削除が作りうる
//! もの）なら、読んだ結果を使わずにそのパスの照合を後回しにし、操作が終わった後に照合し直す。ファイルが同じパスに
//! そのままあり、内容だけを比べるときは、読んだ結果を使う（アプリの操作がファイルを移す前に読めた外部の
//! 書き換えを、捨てずに送る）。
//!
//! - 保存（A2 の `save_note`）は、成功したら [`Operation::saved`] に `save_note` が返した指紋を渡す。
//!   写しのそのパスの指紋をこれにするので、この指紋と一致する通知は無視される。直後に外部で書き換えられて
//!   いれば一致しないので、`modified`（`external`）が届く。
//! - アプリのコマンドによる作成・名前変更・削除など（A3・A6・C4、B4）は、終わったら
//!   [`Operation::app_changes`] に変更と、**アプリが書いた時点の**ファイルの指紋（作成・書き換えたファイル）を渡す。
//!   写しをその変更と指紋に合わせ（その時点のディスクは読まない）、`origin: "app"` で送る。保留していた通知は
//!   この指紋と比べるので、作成の直後に外部が書き換えていれば `modified`（`external`）が届く。
//! - 失敗したら [`Operation`] を落とすだけでよい（保留を解く）。
//! - アプリがノートの名前を変えたときは、写しを上書きする前に、写しの指紋と、渡された移動の後の指紋を比べる。
//!   違えば、照合の前に外部が書き換えていたので、`renamed`（app）の後に、移動先のパスの `modified`（external）を送る。
//!   このときも本文は読み直さず、渡された指紋を使う。作成日時だけは、指紋に無いので移動先で調べる。
//! - アプリがフォルダを移動したときは、`renamed`（app）を送った後に、移動先の配下をディスクと照合する
//!   （移動の直前・途中の外部の追加・削除・書き換えを、移動先のパスの external の変更で補う。B4）。
//! - 監視を始められなかった Vault（[`Watchers::switch_unwatched`]）でも [`Watchers::begin`] は操作を返し、
//!   [`Operation::app_changes`] の変更を送り先へ直接送る（索引の更新と app の通知は監視の有無によらない。B4）。
//!
//! # 後続タスク向け
//!
//! - 再走査中か：[`Watchers::is_rescanning`]（B4・A6 が、リンクの書き換えを `rescanning` で断るのに使う）。
//! - 索引の更新（B4）はここでは行わない。B4 は [`EventSink`] を包み（`index::sync::IndexedSink`）、送る変更を
//!   画面より先に索引に当てはめる。アプリのコマンドの変更は [`EventSink::app_changed`] でも先に受け取る。
//!
//! # notify クレートを使わない理由
//!
//! 設計書 2 章は `notify` を挙げているが、`notify` 8.2.2 の Windows 版は、あふれ（0 バイトの完了）を
//! 知らせずに捨て、未知のエラー（`ERROR_NOTIFY_ENUM_DIR` など）では黙って監視をやめる。これでは設計書 8.5 の
//! 「あふれ・エラーで走査し直す」ができないので、同じ API（`ReadDirectoryChangesW`）を既存の依存
//! `windows-sys` で直接呼ぶ。

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs;
use std::io;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::fs_ops::disk_fingerprint;
use crate::ipc::events::{
    ChangeOrigin, RescanReason, VaultChange, VaultChangedPayload, VaultRescanPayload,
    VAULT_CHANGED, VAULT_RESCAN,
};
use crate::ipc::types::{filetime_text, EntryKind, FileEntry, Fingerprint, VaultPath};
use crate::ipc::IpcError;
use crate::vault::{file_entry, is_excluded_rel, PathUse, ScanResult, Vault};

/// 通知をまとめる時間（設計書 8.5）
pub const BATCH: Duration = Duration::from_millis(200);

/// 読めない（使用中など）ファイルを `BATCH` ごとに調べ直す回数。超えたら `STALE_INTERVAL` ごとに調べ直す
const MAX_RETRIES: u32 = 25;

/// 読めないままのファイルを調べ直す間隔
const STALE_INTERVAL: Duration = Duration::from_secs(5);

/// 走査し直しに失敗したときの待ち時間の上限（1 秒から倍にしていく）
const MAX_BACKOFF: Duration = Duration::from_secs(30);

/// 失敗の回数 `n`（1 以上）に応じた待ち時間（`base` から倍にしていき、`MAX_BACKOFF` で止める）
fn backoff(base: Duration, n: u32) -> Duration {
    let factor = 1u32 << n.saturating_sub(1).min(16);
    base.saturating_mul(factor).min(MAX_BACKOFF)
}

// ───────────── 画面への送り出し ─────────────

/// 変更の送り先。製品は、画面へのイベント（[`TauriSink`]）を索引の更新（B4 の
/// `index::sync::IndexedSink`）で包んだもの。テストは記録するだけのものを使う
pub trait EventSink: Send + Sync + 'static {
    /// `vault-changed`（`session` は監視している Vault の番号）
    fn changed(&self, payload: VaultChangedPayload);
    /// `vault-rescan`
    fn rescan(&self, payload: VaultRescanPayload);
    /// アプリのコマンドが変更を知らせた（[`Operation::app_changes`]）。コマンドのスレッドで、対象のパスの
    /// 保留を解く前に呼ばれる。同じ変更は、この後に処理役のスレッドから [`EventSink::changed`] でも届く。
    /// B4 はここで索引を先に更新する（コマンドが戻った時点で、索引がそのコマンドの結果を含むようにする）
    fn app_changed(&self, _session: u64, _changes: &[VaultChange]) {}
    /// [`EventSink::changed`] と同じく送り、その途中で（索引の更新などで）ディスクから読んだノートの指紋を返す。
    /// 監視は、写しの未計算の SHA-256 をこれで埋める（O2。監視のスレッドが自分では読まない）
    fn changed_and_read(&self, payload: VaultChangedPayload) -> Vec<(VaultPath, Fingerprint)> {
        self.changed(payload);
        Vec::new()
    }
    /// [`EventSink::rescan`] と同じく送り、その途中で読んだノートの指紋を返す（O2）
    fn rescan_and_read(&self, payload: VaultRescanPayload) -> Vec<(VaultPath, Fingerprint)> {
        self.rescan(payload);
        Vec::new()
    }
}

/// 画面へイベントとして送る
pub struct TauriSink(tauri::AppHandle);

impl TauriSink {
    pub fn new(app: tauri::AppHandle) -> Self {
        TauriSink(app)
    }
}

impl EventSink for TauriSink {
    fn changed(&self, payload: VaultChangedPayload) {
        use tauri::Emitter;
        if let Err(err) = self.0.emit_to(
            crate::webview_guard::MAIN_WINDOW_LABEL,
            VAULT_CHANGED,
            payload,
        ) {
            eprintln!("vault-changed を送れなかった: {err}");
        }
    }

    fn rescan(&self, payload: VaultRescanPayload) {
        use tauri::Emitter;
        if let Err(err) = self.0.emit_to(
            crate::webview_guard::MAIN_WINDOW_LABEL,
            VAULT_RESCAN,
            payload,
        ) {
            eprintln!("vault-rescan を送れなかった: {err}");
        }
    }
}

// ───────────── 今の Vault の監視（Tauri の状態） ─────────────

/// 今の Vault の監視（Tauri の状態として登録する）。`open_vault` が差し替える
#[derive(Default, Clone)]
pub struct Watchers(Arc<Mutex<Option<Current>>>);

/// 今の Vault の監視の状態
enum Current {
    /// 監視している
    Watched(WatchSession),
    /// 監視を始められなかった Vault（外部の変更は届かない）。アプリのコマンドの変更だけを、
    /// 同じ送り先へ直接送る（索引の更新と `origin: "app"` の通知は、監視の有無によらない。B4）
    Unwatched {
        vault: Arc<Vault>,
        sink: Arc<dyn EventSink>,
    },
}

/// コマンドが別のスレッドへ持ち出すための [`Watchers`] の写し（同じ監視を指す）
pub type WatcherHandle = Watchers;

impl Watchers {
    /// 別のスレッドへ持ち出せる写し
    pub fn clone_handle(watchers: &Watchers) -> WatcherHandle {
        watchers.clone()
    }

    /// 前の監視を止め（止まるまで待つ。以降、前の Vault のイベントは届かない）、新しい監視に
    /// 初回の走査の結果を渡して今の監視にする。`session` が None なら監視なしにする（Vault を閉じる）
    pub fn switch(&self, session: Option<WatchSession>, entries: &[FileEntry]) {
        let mut slot = lock(&self.0);
        drop(slot.take());
        if let Some(session) = &session {
            session.install(entries);
        }
        *slot = session.map(Current::Watched);
    }

    /// 前の監視を止め、監視を始められなかった `vault` を今の Vault にする。外部の変更は届かないが、
    /// アプリのコマンドの変更（[`Operation::app_changes`]）は `sink` へ直接送る
    pub fn switch_unwatched(&self, vault: Arc<Vault>, sink: Arc<dyn EventSink>) {
        let mut slot = lock(&self.0);
        drop(slot.take());
        *slot = Some(Current::Unwatched { vault, sink });
    }

    /// これから `vault` の中の `paths` を書き換えると知らせる（モジュールの説明を参照）。
    /// `vault` はコマンドが最初に取り出した Vault（`CurrentVault::get`）。
    ///
    /// - 今の監視がその Vault のもの：通知を保留する操作を返す。
    /// - その Vault が今の Vault だが、監視を始められなかった：保留するものは無いが、アプリの変更を送り先へ
    ///   直接送る操作を返す（索引の更新と app の通知は、監視が無くても行う）。
    /// - 別の Vault に切り替わった（または Vault を開いていない）：None。古い Vault の結果を、新しい Vault の
    ///   索引・画面へ送らない
    pub fn begin(&self, vault: &Vault, paths: &[VaultPath]) -> Option<Operation> {
        match lock(&self.0).as_ref()? {
            Current::Watched(session) => {
                std::ptr::eq(Arc::as_ptr(&session.vault), vault).then(|| session.begin(paths))
            }
            Current::Unwatched { vault: owner, sink } => std::ptr::eq(Arc::as_ptr(owner), vault)
                .then(|| Operation {
                    tx: None,
                    keys: Vec::new(),
                    finished: false,
                    notify: Some((Arc::clone(sink), owner.info().session)),
                }),
        }
    }

    /// 索引の作成（`vault` のもの）で読んだノートの指紋 `read` を、写しの未計算の SHA-256 に使う（O2。
    /// 二度読みしない）。今の監視がその Vault のものでなければ何もしない。写しは、項目がノートで SHA-256 が
    /// 未計算、更新日時・大きさが指紋と一致し、そのパスに処理待ちの通知・書き換え中の操作・調べ直しが無いときだけ
    /// 埋める（それ以外は未計算のまま。次の通知で `modified` を送る）。あふれ・監視のエラーが処理待ちにある間と
    /// 走査し直している間は、どのノートも埋めない（再走査が求めた指紋で照合する）
    pub fn fill(&self, vault: &Vault, read: Vec<(VaultPath, Fingerprint)>) {
        if let Some(Current::Watched(session)) = lock(&self.0).as_ref() {
            if std::ptr::eq(Arc::as_ptr(&session.vault), vault) {
                session.fill(read);
            }
        }
    }

    /// 監視のあふれ・エラーで Vault を走査し直している最中か（`vault-rescan` の `started` から `finished` まで）
    pub fn is_rescanning(&self) -> bool {
        match lock(&self.0).as_ref() {
            Some(Current::Watched(session)) => session.is_rescanning(),
            _ => false,
        }
    }

    /// 今の監視の照合に差し込み口を付ける（テスト用。[`Gap`]）。監視していなければ何もしない
    #[cfg(test)]
    pub(crate) fn set_gap_hook(&self, hook: Option<GapHook>) {
        if let Some(Current::Watched(session)) = lock(&self.0).as_ref() {
            *lock(&session.shared.gap_hook) = hook;
        }
    }
}

/// 毒されたロックも中身を使う（監視の状態は壊れても次の走査で直る）
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

// ───────────── 1 つの Vault の監視 ─────────────

/// 読み取りの設定（テストであふれ・失敗を起こすために変える）
#[derive(Debug, Clone)]
pub(crate) struct Options {
    /// `ReadDirectoryChangesW` のバッファの大きさ（バイト）
    pub buffer_bytes: u32,
    /// 1 回読むごとに待つ時間（テストで処理の遅いときを再現する）
    pub read_delay: Duration,
    /// 読み取りを開き直すまでの最初の待ち時間（失敗が続けば倍にしていく）
    pub restart_delay: Duration,
    /// 配下ごと監視するか（Vault は true。ファイルモードはフォルダの直下だけなので false。設計書 12.6.7）
    pub subtree: bool,
    /// 読み取りを出すときに、この回数だけ失敗したことにする（テストで障害を起こす）
    #[cfg(test)]
    pub fail_issues: Option<Arc<std::sync::atomic::AtomicU32>>,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            // ネットワーク上のフォルダでも使える上限（64 KiB）
            buffer_bytes: 64 * 1024,
            read_delay: Duration::ZERO,
            restart_delay: Duration::from_secs(1),
            subtree: true,
            #[cfg(test)]
            fail_issues: None,
        }
    }
}

/// 1 つの Vault の監視。落とすと止まる（読み取りと処理役のスレッドが終わるまで待つ）
pub struct WatchSession {
    vault: Arc<Vault>,
    tx: Sender<Msg>,
    /// 変更の送り先（処理役と同じもの。コマンドが知らせた変更を [`EventSink::app_changed`] に渡すのに使う）
    sink: Arc<dyn EventSink>,
    shared: Arc<Shared>,
    /// 初回の走査の結果から前もって作った写し（[`WatchSession::prepare`]）
    prepared: Mutex<Option<HashMap<String, Entry>>>,
    worker: Option<JoinHandle<()>>,
    backend: Option<backend::Backend>,
}

/// コマンドのスレッドと処理役で共有する状態
#[derive(Default)]
struct Shared {
    /// 書き換え中のパスのキー → 書き換え中の操作の数
    busy: Mutex<HashMap<String, usize>>,
    rescanning: AtomicBool,
    /// 照合の読み取りの直前に呼ぶ差し込み口（テスト用。[`Gap`]）
    #[cfg(test)]
    gap_hook: Mutex<Option<GapHook>>,
    /// 処理役の状態の書き写し（再現の試験用。用意したときだけ書く）
    #[cfg(all(test, windows))]
    observation: std::sync::OnceLock<Mutex<tests::repro::rescan::Observation>>,
}

/// 照合の中で、「書き換え中か」を確かめた後、ディスクを読む直前の場所。テストの差し込み口
/// （[`Watchers::set_gap_hook`]）がここで呼ばれ、アプリの操作を始めて終えることで、読み取りとアプリの操作が
/// 重なったときの照合を決まった形で確かめる。製品では何もしない
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Gap {
    /// [`Worker::reconcile`] がパスの状態を読む直前
    Reconcile,
    /// [`Worker::rename`] が旧名・新名の状態を読む直前
    Rename,
    /// [`Worker::check_modified`] が内容の指紋を読む直前
    Fingerprint,
    /// [`Worker::add_found`] が、写しに無い親フォルダの状態を読む直前
    Parent,
}

/// 照合の差し込み口（テスト用）。場所とパスを受け取る。処理役のスレッドで呼ばれる
#[cfg(test)]
pub(crate) type GapHook = Box<dyn FnMut(Gap, &str) + Send>;

impl WatchSession {
    /// 監視を始める。戻った時点で、これより後の変更は記録される（フォルダを開けなかったときは、
    /// 開き直せた後に走査し直して拾う）
    pub fn start(vault: Arc<Vault>, sink: Box<dyn EventSink>) -> io::Result<WatchSession> {
        Self::start_with(vault, sink, Options::default())
    }

    /// 送り先を共有して始める（始められなかったときに、呼び出し側が同じ送り先を
    /// [`Watchers::switch_unwatched`] に渡せるようにする）
    pub fn start_shared(vault: Arc<Vault>, sink: Arc<dyn EventSink>) -> io::Result<WatchSession> {
        let (tx, rx) = mpsc::channel();
        let backend = backend::Backend::start(vault.root(), tx.clone(), Options::default())?;
        let mut session = Self::spawn_worker(vault, sink, tx, rx)?;
        session.backend = Some(backend);
        Ok(session)
    }

    /// 読み取りの設定を指定して始める（テスト用）
    pub(crate) fn start_with(
        vault: Arc<Vault>,
        sink: Box<dyn EventSink>,
        options: Options,
    ) -> io::Result<WatchSession> {
        let (tx, rx) = mpsc::channel();
        let backend = backend::Backend::start(vault.root(), tx.clone(), options)?;
        let mut session = Self::spawn_worker(vault, Arc::from(sink), tx, rx)?;
        session.backend = Some(backend);
        Ok(session)
    }

    /// 読み取りなしで処理役だけを動かす（テストで記録を直接送るため）
    #[cfg(test)]
    pub(crate) fn start_detached(
        vault: Arc<Vault>,
        sink: Box<dyn EventSink>,
    ) -> io::Result<WatchSession> {
        let (tx, rx) = mpsc::channel();
        Self::spawn_worker(vault, Arc::from(sink), tx, rx)
    }

    fn spawn_worker(
        vault: Arc<Vault>,
        sink: Arc<dyn EventSink>,
        tx: Sender<Msg>,
        rx: Receiver<Msg>,
    ) -> io::Result<WatchSession> {
        let shared = Arc::new(Shared::default());
        let worker = Worker::new(
            Arc::clone(&vault),
            Arc::clone(&sink),
            Arc::clone(&shared),
            rx,
        );
        let handle = std::thread::Builder::new()
            .name("earlymd-watcher".into())
            .spawn(move || worker.run())?;
        Ok(WatchSession {
            vault,
            tx,
            sink,
            shared,
            prepared: Mutex::new(None),
            worker: Some(handle),
            backend: None,
        })
    }

    /// 初回の走査の結果から写しを作っておく（各ファイルの更新日時・大きさを調べる。内容は読まない（O2）。
    /// `open_vault` の走査と同じ別のスレッドで、走査の直後に呼ぶ）。
    /// 走査の直後の状態を写しにするので、`open_vault` が戻った後に更新日時・大きさが変わる書き換えは写しと
    /// 食い違い、通知される。ノートの SHA-256 が未計算の間は、通知が来たノートを必ず `modified` で送る
    pub fn prepare(&self, entries: &[FileEntry]) {
        *lock(&self.prepared) = Some(snapshot_of(&self.vault, entries));
    }

    /// 初回の走査の結果を処理役に渡す（[`WatchSession::prepare`] で作っておいた写しがあればそれを使う）。
    /// それまでに届いた記録はこの後に当てはめる
    pub fn install(&self, entries: &[FileEntry]) {
        let snapshot = lock(&self.prepared)
            .take()
            .unwrap_or_else(|| snapshot_of(&self.vault, entries));
        let _ = self.tx.send(Msg::Install(snapshot));
    }

    /// これから `paths` を書き換えると知らせる（モジュールの説明を参照）
    pub fn begin(&self, paths: &[VaultPath]) -> Operation {
        let keys: Vec<String> = paths.iter().map(VaultPath::key).collect();
        let mut busy = lock(&self.shared.busy);
        for k in &keys {
            *busy.entry(k.clone()).or_default() += 1;
        }
        Operation {
            tx: Some(self.tx.clone()),
            keys,
            finished: false,
            notify: Some((Arc::clone(&self.sink), self.vault.info().session)),
        }
    }

    /// 走査し直している最中か
    pub fn is_rescanning(&self) -> bool {
        self.shared.rescanning.load(Ordering::SeqCst)
    }

    /// 索引の作成で読んだノートの指紋を渡す（[`Watchers::fill`]）
    pub fn fill(&self, read: Vec<(VaultPath, Fingerprint)>) {
        if !read.is_empty() {
            let _ = self.tx.send(Msg::Fill(read));
        }
    }

    /// 記録を直接送る（テスト用）
    #[cfg(test)]
    pub(crate) fn inject(&self, raw: Raw) {
        let _ = self.tx.send(Msg::Raw(raw));
    }
}

impl Drop for WatchSession {
    fn drop(&mut self) {
        // 先に読み取りを止め（以降は記録が来ない）、処理役を止める
        drop(self.backend.take());
        let _ = self.tx.send(Msg::Stop);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

/// 書き換え中の操作（[`Watchers::begin`] が返す）。結果は操作を始めた監視にだけ届く。落とすと保留を解く
pub struct Operation {
    /// 操作を始めた監視の処理役への送り口。監視を始められなかった Vault では None
    tx: Option<Sender<Msg>>,
    keys: Vec<String>,
    finished: bool,
    /// アプリの変更を先に知らせる相手（[`EventSink::app_changed`]）と、監視している Vault の番号
    notify: Option<(Arc<dyn EventSink>, u64)>,
}

impl Operation {
    /// 保存できた。`fingerprint` は `save_note` が返した指紋（この指紋と一致する通知は無視する）
    pub fn saved(mut self, path: &VaultPath, fingerprint: &Fingerprint) {
        self.finish(Applied::Saved(path.clone(), fingerprint.clone()));
    }

    /// アプリのコマンドによる変更（`origin: "app"`）。写しをこれに合わせ、除外する名前を除いて画面へ送る。
    /// `written` は、アプリが作った・書き換えたファイルの、**書いた時点の**指紋（書いた内容と違っていれば、
    /// 更新日時を空にした書いた内容の指紋。A2 の `saved_fingerprint` と同じ考え方）。保留していた通知は
    /// これと比べる。指紋の無いファイルは、次の通知で必ず `modified` を送る（取りこぼさない側に倒す）。
    ///
    /// `changes` に `modified`（`origin: "external"`）を入れると、コマンドの途中で見つけた外部の書き換えを
    /// 知らせられる（A3 の移動）。そのパスの照合の基準は、`written` ではなく**知らせた指紋**になる
    /// （同じ書き換えを、保留していた通知で重ねて送らない）
    pub fn app_changes(
        mut self,
        changes: Vec<VaultChange>,
        written: Vec<(VaultPath, Fingerprint)>,
    ) {
        // 処理役が送るのと同じ内容（除外する名前を除いたもの）を、先に知らせる（保留を解く前。B4 の索引の更新）
        let changes: Vec<VaultChange> = changes.into_iter().filter_map(filter_app_change).collect();
        if let Some((sink, session)) = &self.notify {
            if !changes.is_empty() {
                sink.app_changed(*session, &changes);
                if self.tx.is_none() {
                    // 監視が無い：処理役の代わりに、ここから画面へ送る
                    sink.changed(VaultChangedPayload {
                        session: *session,
                        changes: changes.clone(),
                    });
                }
            }
        }
        self.finish(Applied::App(changes, written));
    }

    fn finish(&mut self, applied: Applied) {
        self.finished = true;
        let keys = std::mem::take(&mut self.keys);
        if let Some(tx) = &self.tx {
            let _ = tx.send(Msg::Finish { keys, applied });
        }
    }
}

impl Drop for Operation {
    fn drop(&mut self) {
        if !self.finished {
            self.finish(Applied::Nothing);
        }
    }
}

// ───────────── 処理役への知らせ ─────────────

pub(crate) enum Msg {
    Raw(Raw),
    Install(HashMap<String, Entry>),
    Finish {
        keys: Vec<String>,
        applied: Applied,
    },
    /// 索引の作成で読んだノートの指紋（写しの未計算の SHA-256 を埋める。O2）
    Fill(Vec<(VaultPath, Fingerprint)>),
    Stop,
}

/// 読み取りが受け取ったもの
#[derive(Debug, Clone)]
pub(crate) enum Raw {
    Changes(Vec<RawChange>),
    /// 記録があふれて捨てられた
    Overflow,
    /// 監視のエラー（監視の再開を含む）
    Error(String),
}

/// 変更の記録 1 件（`rel` は Vault からの相対パス、`/` 区切り）
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RawChange {
    pub action: Action,
    pub rel: String,
}

/// 変更の種類（`FILE_ACTION_*`）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Action {
    Added,
    Removed,
    Modified,
    RenamedOld,
    RenamedNew,
}

/// 書き換えの結果
pub(crate) enum Applied {
    Nothing,
    Saved(VaultPath, Fingerprint),
    App(Vec<VaultChange>, Vec<(VaultPath, Fingerprint)>),
}

/// まとめた記録から作る処理の単位
#[derive(Debug, Clone)]
enum Op {
    /// このパスの今の状態を調べる
    Path(String),
    /// 名前変更（旧名・新名）
    Rename(String, String),
    /// このパスの今の状態を調べ、フォルダなら配下全体を照合し直す（再走査で照合から外したもの）
    Tree(String),
    /// 同じ名前のまま別のフォルダに替わったかもしれないフォルダ。列の処理をすべて終えた後に、配下全体を写しと
    /// 比べる（[`Worker::compare_replaced`]）。`Tree` と違い、後ろにある名前変更の組より先には比べない
    Replaced(String),
}

/// まとめている途中の記録
#[derive(Default)]
struct Batch {
    ops: Vec<Op>,
    /// 対になる新名を待っている旧名
    pending_old: Option<String>,
    overflow: bool,
    error: Option<String>,
}

impl Batch {
    fn is_empty(&self) -> bool {
        self.ops.is_empty() && self.pending_old.is_none() && !self.overflow && self.error.is_none()
    }

    fn add(&mut self, raw: Raw) {
        match raw {
            Raw::Overflow => self.overflow = true,
            Raw::Error(message) => {
                self.error.get_or_insert(message);
            }
            Raw::Changes(list) => {
                for change in list {
                    match change.action {
                        Action::RenamedOld => {
                            if let Some(old) = self.pending_old.replace(change.rel) {
                                self.ops.push(Op::Path(old));
                            }
                        }
                        Action::RenamedNew => match self.pending_old.take() {
                            Some(old) => self.ops.push(Op::Rename(old, change.rel)),
                            None => self.ops.push(Op::Path(change.rel)),
                        },
                        Action::Added | Action::Removed | Action::Modified => {
                            if let Some(old) = self.pending_old.take() {
                                self.ops.push(Op::Path(old));
                            }
                            self.ops.push(Op::Path(change.rel));
                        }
                    }
                }
            }
        }
    }

    /// あふれ・エラーがあれば、その理由を取り出す
    fn take_alarm(&mut self) -> Option<RescanReason> {
        let overflow = std::mem::take(&mut self.overflow);
        if let Some(message) = self.error.take() {
            Some(RescanReason::WatcherError { message })
        } else if overflow {
            Some(RescanReason::Overflow)
        } else {
            None
        }
    }

    fn take_ops(&mut self) -> Vec<Op> {
        if let Some(old) = self.pending_old.take() {
            self.ops.push(Op::Path(old));
        }
        std::mem::take(&mut self.ops)
    }

    /// 記録に出てきたパス（走査し直す間に届いたものを照合から外し、後で当てはめるため）
    fn touched(&self, into: &mut Touched) {
        into.add_ops(&self.ops);
        if let Some(old) = &self.pending_old {
            into.add(old);
        }
    }
}

/// 走査し直している間に記録に出てきたパス
#[derive(Default)]
struct Touched {
    keys: HashSet<String>,
    rels: Vec<String>,
}

impl Touched {
    fn add(&mut self, rel: &str) {
        if self.keys.insert(key(rel)) {
            self.rels.push(rel.to_string());
        }
    }

    fn add_ops(&mut self, ops: &[Op]) {
        for op in ops {
            match op {
                Op::Path(p) | Op::Tree(p) | Op::Replaced(p) => self.add(p),
                Op::Rename(a, b) => {
                    self.add(a);
                    self.add(b);
                }
            }
        }
    }
}

// ───────────── 写し ─────────────

/// 更新日時（FILETIME）と大きさ、作成日時（FILETIME。分からなければ 0。TS1：ファイルツリーの並び。設計書 12.5）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Meta {
    modified: u64,
    size: u64,
    created: u64,
}

impl Meta {
    /// 内容の照合に使う部分（更新日時と大きさ）が同じか。作成日時は内容の照合に使わない
    /// （作成日時だけの違いで内容を読まない。クラウドだけのファイルを取り込まないため。設計書 12.5）
    fn same_content(a: Option<Meta>, b: Option<Meta>) -> bool {
        match (a, b) {
            (Some(a), Some(b)) => a.modified == b.modified && a.size == b.size,
            _ => false,
        }
    }
}

/// 写しの項目の作成日時（分からなければ 0）
fn created_of(meta: Option<Meta>) -> u64 {
    meta.map_or(0, |m| m.created)
}

/// 種類と基準から、画面に送る日時（更新日時・作成日時）を作る。フォルダ・分からなければ null
fn times_of(kind: EntryKind, meta: Option<Meta>) -> (Option<String>, Option<String>) {
    match (kind, meta) {
        (EntryKind::Folder, _) | (_, None) => (None, None),
        (_, Some(m)) => (filetime_text(m.modified), filetime_text(m.created)),
    }
}

/// 写しの項目から画面に送る一覧の項目を作る（ファイルは写しの日時を付ける。フォルダは null）
fn listed(e: &Entry) -> FileEntry {
    let (modified, created) = times_of(e.kind, e.meta);
    FileEntry {
        path: e.path.clone(),
        kind: e.kind,
        modified,
        created,
    }
}

/// 写しの項目
#[derive(Debug, Clone)]
pub(crate) struct Entry {
    path: VaultPath,
    kind: EntryKind,
    /// ファイルの更新日時と大きさ（フォルダと、分からないときは None）
    meta: Option<Meta>,
    /// 内容の基準の指紋（自分の保存・アプリの書き込み・前回の通知・索引の作成（[`Watchers::fill`]）で更新する）。
    /// これがあれば、通知・再走査のたびに指紋を求めて 3 つすべてで比べる。
    /// ノートで None なら「未計算」（初めの写し・読めなかった）：通知が来たら必ず指紋を求めて `modified` を送る
    fingerprint: Option<Fingerprint>,
}

/// ディスクで見つけた項目
struct Found {
    entry: FileEntry,
    meta: Option<Meta>,
}

/// 比較用のキー（`VaultPath::key` と同じ規則）
fn key(rel: &str) -> String {
    rel.chars().flat_map(char::to_lowercase).collect()
}

/// `k` が `set` のどれか、またはその配下か
fn covered(k: &str, set: &HashSet<String>) -> bool {
    if set.is_empty() {
        return false;
    }
    let mut prefix = String::new();
    for (i, part) in k.split('/').enumerate() {
        if i > 0 {
            prefix.push('/');
        }
        prefix.push_str(part);
        if set.contains(&prefix) {
            return true;
        }
    }
    false
}

/// `k` が `root` そのものか、その配下か
fn within(k: &str, root: &str) -> bool {
    k.strip_prefix(root)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

/// 短い名前（8.3 形式）の形か。NTFS が自動で付ける短い名前は、`~` と数字で終わる 8 文字までの名前と、
/// 3 文字までの拡張子からなる。同じ形の長い名前もあるので、短い名前であることの証明にはならない
fn looks_like_short_name(name: &str) -> bool {
    let (base, ext) = name.split_once('.').unwrap_or((name, ""));
    base.chars().count() <= 8
        && ext.chars().count() <= 3
        && !ext.contains('.')
        && base.rsplit_once('~').is_some_and(|(_, number)| {
            !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit())
        })
}

/// 親のパスたち（浅い順。自分は含まない）
fn ancestors(rel: &str) -> Vec<String> {
    let parts: Vec<&str> = rel.split('/').collect();
    (1..parts.len()).map(|d| parts[..d].join("/")).collect()
}

/// 更新日時（FILETIME、100 ナノ秒単位。指紋の `modified` と同じ値）
#[cfg(windows)]
fn filetime(meta: &fs::Metadata) -> u64 {
    use std::os::windows::fs::MetadataExt;
    meta.last_write_time()
}

/// 作成日時（FILETIME）
#[cfg(windows)]
fn creation_filetime(meta: &fs::Metadata) -> u64 {
    use std::os::windows::fs::MetadataExt;
    meta.creation_time()
}

/// 作成日時（Windows 以外は開発時のコンパイル用）
#[cfg(not(windows))]
fn creation_filetime(_meta: &fs::Metadata) -> u64 {
    0
}

/// 更新日時（Windows 以外は開発時のコンパイル用。A2 の指紋と同じ換算）
#[cfg(not(windows))]
fn filetime(meta: &fs::Metadata) -> u64 {
    const EPOCH_DIFF: u64 = 116_444_736_000_000_000;
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| EPOCH_DIFF + (d.as_nanos() / 100) as u64)
        .unwrap_or(0)
}

fn meta_of(meta: &fs::Metadata) -> Meta {
    Meta {
        modified: filetime(meta),
        size: meta.len(),
        created: creation_filetime(meta),
    }
}

/// 指紋の更新日時と大きさ、作成日時 `created`（指紋には無いので別に渡す）。更新日時が空・数でなければ None
fn meta_from_fingerprint(fp: &Fingerprint, created: u64) -> Option<Meta> {
    Some(Meta {
        modified: fp.modified.parse().ok()?,
        size: fp.size,
        created,
    })
}

/// Vault からの相対パスの絶対パス（写しのパスは走査・検証を通った実体の綴り）
fn real_path(vault: &Vault, rel: &str) -> PathBuf {
    rel.split('/')
        .filter(|p| !p.is_empty())
        .fold(vault.root().to_path_buf(), |acc, p| acc.join(p))
}

/// 写しに入れる項目の基準（ファイルの更新日時・大きさ。フォルダは None）。内容は読まない：ノートの SHA-256 は
/// 未計算にし、索引の作成・更新が読んだ内容で埋める（O2。クラウドだけのノートを監視のスレッドで取り込まない）
fn baseline(vault: &Vault, entry: &FileEntry) -> Option<Meta> {
    match entry.kind {
        EntryKind::Folder => None,
        EntryKind::Note | EntryKind::File => fs::metadata(real_path(vault, &entry.path.0))
            .ok()
            .map(|m| meta_of(&m)),
    }
}

/// 走査の結果から初めの写しを作る。ファイル（ノートを含む）は更新日時と大きさだけを調べ、内容は読まない
/// （ノートの SHA-256 は未計算。索引の作成が [`Watchers::fill`] で埋める。O2）
fn snapshot_of(vault: &Vault, entries: &[FileEntry]) -> HashMap<String, Entry> {
    entries
        .iter()
        .map(|e| {
            let meta = baseline(vault, e);
            (
                e.path.key(),
                Entry {
                    path: e.path.clone(),
                    kind: e.kind,
                    meta,
                    fingerprint: None,
                },
            )
        })
        .collect()
}

/// アプリが知らせた変更に除外の規則を当てる（除外する名前との間の名前変更は、作成・削除にする）
fn filter_app_change(change: VaultChange) -> Option<VaultChange> {
    match change {
        VaultChange::Created { ref path, .. }
        | VaultChange::Modified { ref path, .. }
        | VaultChange::Removed { ref path, .. } => (!is_excluded_rel(&path.0)).then_some(change),
        VaultChange::Renamed {
            from,
            to,
            kind,
            origin,
        } => match (is_excluded_rel(&from.0), is_excluded_rel(&to.0)) {
            (true, true) => None,
            // 日時はアプリの変更に無いので分からない（再走査で直る）
            (true, false) => Some(VaultChange::Created {
                path: to,
                kind,
                origin,
                modified: None,
                created: None,
            }),
            (false, true) => Some(VaultChange::Removed {
                path: from,
                kind,
                origin,
            }),
            (false, false) => Some(VaultChange::Renamed {
                from,
                to,
                kind,
                origin,
            }),
        },
    }
}

// ───────────── 処理役 ─────────────

/// 1 回の処理で送る変更と、後回しにする処理
#[derive(Default)]
struct Out {
    changes: Vec<VaultChange>,
    deferred: Vec<Op>,
    /// 短い名前の形の記録のパス。列の処理を終えた後に、親フォルダの直下を写しと比べる
    /// （[`Worker::remove_missing_children`]）
    short_names: Vec<String>,
    /// この回に写しから消して `removed` を入れた項目（消した項目のキー → それと配下の写し）。後ろに、これを旧名と
    /// する名前変更の組があれば、消したことを取り消す（[`Worker::undo_split`]）
    gone: HashMap<String, Vec<(String, Entry)>>,
    /// パスのキー → それを直接変えた `changes` の位置（名前変更は旧名と新名の両方）
    at: HashMap<String, Vec<usize>>,
    /// パスのキー → それか配下を変えた `changes` の位置。組ごとに変更をすべて見ないように、先に引けるようにする
    under: HashMap<String, Vec<usize>>,
    /// この回に後回しにした名前変更の組の、旧名と新名のキー
    waiting: HashSet<String>,
    /// `changes` のうち、取り消したものの位置。組ごとに詰め直さず、送るときに除く
    dropped: HashSet<usize>,
}

impl Out {
    fn push(&mut self, change: VaultChange) {
        let i = self.changes.len();
        let keys = match &change {
            VaultChange::Created { path, .. }
            | VaultChange::Modified { path, .. }
            | VaultChange::Removed { path, .. } => vec![path.key()],
            VaultChange::Renamed { from, to, .. } => vec![from.key(), to.key()],
        };
        for k in keys {
            for ancestor in ancestors(&k) {
                self.under.entry(ancestor).or_default().push(i);
            }
            self.under.entry(k.clone()).or_default().push(i);
            self.at.entry(k).or_default().push(i);
        }
        self.changes.push(change);
    }

    /// 送る変更（取り消したものを除く）を取り出す
    fn take_changes(&mut self) -> Vec<VaultChange> {
        let dropped = std::mem::take(&mut self.dropped);
        std::mem::take(&mut self.changes)
            .into_iter()
            .enumerate()
            .filter(|(i, _)| !dropped.contains(i))
            .map(|(_, change)| change)
            .collect()
    }

    /// 組の旧名 `ka` と新名 `kb` が、この回の変更で `removed` と `created` に分かれているなら、`renamed` に
    /// 替えるときに取り除く変更の位置を返す。`added` は、新名がもう写しにあるか
    ///
    /// 間に旧名か新名に関わるほかの変更があれば、取り除くと並びの意味が変わるので None にする
    fn split_pair(&self, ka: &str, kb: &str, added: bool) -> Option<HashSet<usize>> {
        if !self.gone.contains_key(ka) {
            return None;
        }
        let live = |i: &usize| !self.dropped.contains(i);
        // `k` を直接変えた最後の変更
        let last = |k: &str| {
            let i = self.at.get(k)?.iter().copied().rfind(|i| live(i))?;
            Some((i, &self.changes[i]))
        };
        // `k`、その上、その配下のどれかを変えた変更
        let near = |k: &str| -> Vec<usize> {
            let above = ancestors(k);
            let above = above.iter().filter_map(|a| self.at.get(a));
            above
                .chain(self.under.get(k))
                .flatten()
                .copied()
                .filter(|i| live(i))
                .collect()
        };
        let (gone_at, VaultChange::Removed { .. }) = last(ka)? else {
            return None;
        };
        if near(ka).into_iter().any(|i| i > gone_at) {
            return None;
        }
        let mut drop = HashSet::from([gone_at]);
        if added {
            // 新名を加えた変更。前からある新名への上書きなら、この回の `created` は無い
            let added_at =
                self.at.get(kb)?.iter().copied().rfind(|i| {
                    live(i) && matches!(self.changes[*i], VaultChange::Created { .. })
                })?;
            for i in near(kb).into_iter().filter(|i| *i >= added_at) {
                // 新名と配下の追加・書き換えは、組にした後の照合がもう一度見つける
                match &self.changes[i] {
                    VaultChange::Created { path, .. } | VaultChange::Modified { path, .. }
                        if within(&path.key(), kb) =>
                    {
                        drop.insert(i);
                    }
                    _ => return None,
                }
            }
        }
        Some(drop)
    }
}

/// 外部の作成。日時は写しに入れた基準 `meta` から付ける（フォルダ・分からなければ null。設計書 12.5）
fn created(path: VaultPath, kind: EntryKind, meta: Option<Meta>) -> VaultChange {
    let (modified, created) = times_of(kind, meta);
    VaultChange::Created {
        path,
        kind,
        origin: ChangeOrigin::External,
        modified,
        created,
    }
}

fn removed(path: VaultPath, kind: EntryKind) -> VaultChange {
    VaultChange::Removed {
        path,
        kind,
        origin: ChangeOrigin::External,
    }
}

/// 走査し直している途中の状態（`started` を送ってから `finished` を送るまで）
struct Rescan {
    /// 走査を終え、差分を送ったか（まだなら走査する）
    scanned: bool,
    /// 続けて走査に失敗した回数
    failures: u32,
    /// 次に走査してよい時刻（失敗した後の待ち）
    retry_at: Option<Instant>,
    /// この再走査で照合しきれていない（読めない）パス・フォルダのキー。空になるまで finished を送らない
    unresolved: HashSet<String>,
}

/// 走査の差し込み口（テスト用）。走査の直後に呼ばれ、true を返すと走査に失敗したことにする
#[cfg(test)]
type ScanHook = Box<dyn FnMut() -> bool + Send>;

struct Worker {
    vault: Arc<Vault>,
    /// 監視している Vault の番号（`VaultInfo.session`）。作るときに Vault から受け取り、変えない。
    /// 送るイベントにはすべてこの番号を付ける（切り替えた後の古い監視が新しい番号で送ることはない）
    session: u64,
    sink: Arc<dyn EventSink>,
    shared: Arc<Shared>,
    rx: Receiver<Msg>,
    /// 走査し直している間に受け取った知らせ（受け取った順に処理する）
    backlog: VecDeque<Msg>,
    /// 写し（キー → 項目）
    snapshot: HashMap<String, Entry>,
    /// 写しを受け取ったか（`install` の後か）
    installed: bool,
    batch: Batch,
    /// まとめた記録を処理する時刻
    deadline: Option<Instant>,
    /// 通知をまとめる時間
    window: Duration,
    /// 走査し直しに失敗した後の最初の待ち時間
    rescan_delay: Duration,
    /// 読めなかったファイルを調べ直した回数
    retries: HashMap<String, u32>,
    /// 調べ直しの上限を超えて、ゆっくり調べ直している処理（調べ直しのキー → 処理）
    stale: HashMap<String, Op>,
    stale_at: Option<Instant>,
    /// 削除か旧名の記録が届いたパス（キー → 届いた綴り）。照合のときに写しと同じフォルダが見つかっても、間に
    /// 別のフォルダに替わったかもしれない。列の処理の後に、配下を写しと比べる（[`Worker::compare_replaced`]）
    left: BTreeMap<String, String>,
    /// まとめに入った記録のパス（キー → 削除か旧名の記録が届いたか）。1 回の照合が終わると空にする。無くなった
    /// 項目に削除か旧名の記録がまだ無ければ、その記録はこれから届く（[`Worker::left_recorded`]）
    recorded: HashMap<String, bool>,
    /// この回に、記録を待つために後回しにした項目のキー（[`Worker::awaits_left_record`]）
    waited: HashSet<String>,
    /// 前の回の `waited`。ここにある項目は、もう待たない
    waited_before: HashSet<String>,
    /// 走査し直している途中なら、その状態
    rescan: Option<Rescan>,
    #[cfg(test)]
    scan_hook: Option<ScanHook>,
    /// 状態を読めないことにするパスのキー（テスト用。[`Worker::probe`] が失敗する）
    #[cfg(test)]
    probe_errors: HashSet<String>,
    /// 短い名前（8.3 形式）の代わり（テスト用。このキーのパスを調べると、値のパスの項目が見つかる）
    #[cfg(test)]
    probe_aliases: HashMap<String, String>,
    /// 内容の照合のためにファイルを読んだ回数（テストで、照合の重さを数える）
    #[cfg(test)]
    fingerprint_reads: usize,
}

impl Worker {
    fn new(
        vault: Arc<Vault>,
        sink: Arc<dyn EventSink>,
        shared: Arc<Shared>,
        rx: Receiver<Msg>,
    ) -> Worker {
        Worker {
            session: vault.info().session,
            vault,
            sink,
            shared,
            rx,
            backlog: VecDeque::new(),
            snapshot: HashMap::new(),
            installed: false,
            batch: Batch::default(),
            deadline: None,
            window: BATCH,
            rescan_delay: Duration::from_secs(1),
            retries: HashMap::new(),
            stale: HashMap::new(),
            stale_at: None,
            left: BTreeMap::new(),
            recorded: HashMap::new(),
            waited: HashSet::new(),
            waited_before: HashSet::new(),
            rescan: None,
            #[cfg(test)]
            scan_hook: None,
            #[cfg(test)]
            probe_errors: HashSet::new(),
            #[cfg(test)]
            probe_aliases: HashMap::new(),
            #[cfg(test)]
            fingerprint_reads: 0,
        }
    }

    fn run(mut self) {
        loop {
            if let Some(msg) = self.backlog.pop_front() {
                if !self.handle(msg, Instant::now()) {
                    return;
                }
                continue;
            }
            let now = Instant::now();
            let wake = self.next_wake();
            if wake.is_some_and(|t| t <= now) {
                self.tick(now);
                continue;
            }
            let msg = match wake {
                Some(t) => match self.rx.recv_timeout(t.saturating_duration_since(now)) {
                    Ok(msg) => msg,
                    Err(RecvTimeoutError::Timeout) => continue,
                    Err(RecvTimeoutError::Disconnected) => return,
                },
                None => match self.rx.recv() {
                    Ok(msg) => msg,
                    Err(_) => return,
                },
            };
            if !self.handle(msg, Instant::now()) {
                return;
            }
        }
    }

    /// 次に目を覚ます時刻
    fn next_wake(&self) -> Option<Instant> {
        [self.deadline, self.stale_at].into_iter().flatten().min()
    }

    /// 知らせを 1 つ処理する（時刻 `now`）。止めるなら false
    fn handle(&mut self, msg: Msg, now: Instant) -> bool {
        #[cfg(all(test, windows))]
        if let Some(log) = self.shared.observation.get() {
            lock(log).receive(self, &msg);
        }
        match msg {
            Msg::Stop => return false,
            Msg::Raw(raw) => {
                self.note_left(&raw);
                self.batch.add(raw);
                // 最初の記録から window の間まとめる
                self.deadline.get_or_insert(now + self.window);
            }
            Msg::Install(snapshot) => {
                self.snapshot = snapshot;
                self.installed = true;
                if !self.batch.is_empty() {
                    // 走査中に届いた記録を、すぐに当てはめる
                    self.deadline = Some(now);
                }
            }
            Msg::Finish { keys, applied } => {
                self.finish(keys, applied);
                if !self.batch.is_empty() || self.rescan.is_some() {
                    self.deadline.get_or_insert(now + self.window);
                }
            }
            Msg::Fill(read) => self.fill(read),
        }
        true
    }

    /// 索引の作成で読んだ指紋で、写しの未計算の SHA-256 を埋める（[`Watchers::fill`] の条件）
    fn fill(&mut self, read: Vec<(VaultPath, Fingerprint)>) {
        if read.is_empty() {
            return;
        }
        // 届いている知らせを先に取り出しておく（受け取った順は保つ。後で処理する）
        while let Ok(msg) = self.rx.try_recv() {
            self.backlog.push_back(msg);
        }
        // あふれ・監視のエラーが処理待ち（まとめている途中・受信済み）にある、または走査し直すのを待っている
        // （まだ走査していない）なら、何も埋めない。捨てられた個別の通知の中に、大きさ・更新日時を保った書き換えが
        // あったかもしれず、索引が読んだ新しい指紋を採ると、再走査がディスクと一致すると判断して `modified` を
        // 送らない（タブが古い本文のまま残る）。未計算のまま再走査に任せ、再走査が求めた指紋で照合する
        let alarm_in_backlog = self
            .backlog
            .iter()
            .any(|msg| matches!(msg, Msg::Raw(Raw::Overflow | Raw::Error(_))));
        let rescan_pending = self.rescan.as_ref().is_some_and(|rescan| !rescan.scanned);
        if self.batch.overflow || self.batch.error.is_some() || alarm_in_backlog || rescan_pending {
            return;
        }
        // 処理待ちの通知（まとめている途中・走査し直す間に後回しにしたもの）に出てきたパスは埋めない。
        // 索引が読む前に書き換えられたかもしれないので、未計算のまま通知で照合する
        let mut pending = Touched::default();
        self.batch.touched(&mut pending);
        for msg in &self.backlog {
            if let Msg::Raw(Raw::Changes(list)) = msg {
                for change in list {
                    pending.add(&change.rel);
                }
            }
        }
        // 読めずに調べ直しているもの（フォルダの配下の照合の調べ直しは、そのフォルダの配下すべて）
        for k in self.retries.keys().chain(self.stale.keys()) {
            let k = k.strip_suffix("\u{0}tree").unwrap_or(k);
            pending.keys.insert(k.to_string());
        }
        for (path, fp) in read {
            let k = path.key();
            if covered(&k, &pending.keys) || self.busy(&path.0) {
                continue;
            }
            let Some(entry) = self.snapshot.get_mut(&k) else {
                continue;
            };
            if entry.kind == EntryKind::Note
                && entry.fingerprint.is_none()
                && Meta::same_content(entry.meta, meta_from_fingerprint(&fp, 0))
            {
                entry.fingerprint = Some(fp);
            }
        }
    }

    /// 時刻 `now` になった処理をする
    fn tick(&mut self, now: Instant) {
        if self.stale_at.is_some_and(|t| t <= now) {
            self.stale_at = None;
            for (_, op) in self.stale.drain() {
                self.batch.ops.push(op);
            }
            self.deadline = Some(now);
        }
        if self.deadline.is_some_and(|t| t <= now) {
            self.flush(now);
            #[cfg(all(test, windows))]
            if let Some(log) = self.shared.observation.get() {
                lock(log).flushed(self);
            }
        }
    }

    /// まとめた記録を処理する
    fn flush(&mut self, now: Instant) {
        self.deadline = None;
        if !self.installed {
            // 写しを受け取るまで待つ（受け取ったら処理を予約する）
            return;
        }
        if let Some(reason) = self.batch.take_alarm() {
            // 走査し直すので、ここまでの記録は個別に調べなくてよい（書き換え中のものは照合が後回しにする）
            // 全体の走査が配下も比べるので、削除・旧名の記録の控えも要らない
            drop(self.batch.take_ops());
            self.left.clear();
            self.recorded.clear();
            self.start_rescan(reason);
        }
        if let Some(rescan) = &self.rescan {
            if !rescan.scanned {
                if let Some(at) = rescan.retry_at.filter(|at| now < *at) {
                    self.deadline = Some(at);
                    return;
                }
                if !self.rescan_scan(now) {
                    return;
                }
            }
        }
        let ops = self.batch.take_ops();
        let deferred = self.apply_ops(ops);
        self.batch.ops.extend(deferred);
        if self.rescan.as_ref().is_some_and(|r| r.scanned) && self.batch.is_empty() {
            // 親の無い項目が写しにあれば、finished の前に照合し直す（親子の整合）
            let orphans = self.orphans();
            if !orphans.is_empty() {
                self.batch.ops.extend(orphans.into_iter().map(Op::Path));
            } else if self
                .rescan
                .as_ref()
                .is_some_and(|r| r.unresolved.is_empty())
            {
                // 後当て・保留・読めなかったものがすべて片付いた
                self.finish_rescan();
            } else {
                self.reserve_unresolved();
            }
        }
        if !self.batch.is_empty() {
            self.deadline = Some(now + self.window);
        }
    }

    /// 再走査の未解決のキーのうち、解く処理がもう無いものを、ゆっくりの調べ直しに入れる。まとめが空のときに呼ぶ
    ///
    /// ゆっくりの調べ直しは、時刻になるとまとめに移る。そこであふれの印が付いていると、まとめごと捨てられる。
    /// 親フォルダの比較が、子フォルダの控えを消し、子の比較が行われないこともある。キーだけが残ると、`finished` を
    /// 送れない（設計書 8.5.1）。もう待っている処理と、その時刻は変えない
    fn reserve_unresolved(&mut self) {
        let Some(rescan) = &self.rescan else {
            return;
        };
        let lost: Vec<String> = rescan
            .unresolved
            .iter()
            .filter(|k| !self.stale.contains_key(*k))
            .cloned()
            .collect();
        for k in lost {
            let (path, tree) = match k.strip_suffix("\u{0}tree") {
                Some(path) => (path, true),
                None => (k.as_str(), false),
            };
            // 写しにあれば、キーではなく実体の綴りで調べる
            let known = self.snapshot.get(path);
            let rel = known.map_or_else(|| path.to_string(), |e| e.path.0.clone());
            let op = match known {
                _ if !tree => Op::Path(rel),
                // 後から届いた名前変更の組を崩さないよう、列の処理の後に比べる
                Some(e) if e.kind == EntryKind::Folder => Op::Replaced(rel),
                // `Replaced` は写しに無いフォルダを調べないので、キーを解けない
                _ => Op::Tree(rel),
            };
            #[cfg(all(test, windows))]
            if let Some(log) = self.shared.observation.get() {
                lock(log).reserved.push(k.clone());
            }
            self.stale.insert(k, op);
            self.stale_at
                .get_or_insert_with(|| Instant::now() + STALE_INTERVAL);
        }
    }

    /// 記録を順に処理して送り、後回しにしたものを返す
    fn apply_ops(&mut self, ops: Vec<Op>) -> Vec<Op> {
        let mut out = Out::default();
        let mut done: HashSet<String> = HashSet::new();
        for op in ops {
            match op {
                Op::Path(p) => {
                    let k = key(&p);
                    if !done.insert(k.clone()) {
                        continue;
                    }
                    if covered(&k, &out.waiting) {
                        // 前にある組が書き換え中で後回しになった。先に照合すると、旧名を消すか新名を加えて、組を崩す
                        out.deferred.push(Op::Path(p));
                    } else {
                        self.reconcile(&p, &mut out);
                    }
                }
                Op::Rename(a, b) => {
                    done.clear();
                    self.rename(&a, &b, &mut out);
                }
                Op::Tree(p) => {
                    done.clear();
                    self.reconcile_tree(&p, &mut out);
                }
                Op::Replaced(p) => {
                    self.left.insert(key(&p), p);
                }
            }
        }
        self.remove_missing_children(&mut out);
        self.compare_replaced(&mut out);
        self.recorded.clear();
        self.waited_before = std::mem::take(&mut self.waited);
        let changes = out.take_changes();
        self.emit(changes);
        out.deferred
    }

    /// 記録のパスと、削除か旧名の記録かどうかを控える。記録の種類は [`Op::Path`] にすると分からなくなるので、
    /// その前に控える
    fn note_left(&mut self, raw: &Raw) {
        let Raw::Changes(list) = raw else {
            return;
        };
        for change in list {
            if is_excluded_rel(&change.rel) {
                continue;
            }
            let k = key(&change.rel);
            let left = matches!(change.action, Action::Removed | Action::RenamedOld);
            *self.recorded.entry(k.clone()).or_default() |= left;
            if left {
                self.left.insert(k, change.rel.clone());
            }
        }
    }

    /// `k` かその上に、削除か旧名の記録がこのまとめで届いたか
    fn left_recorded(&self, k: &str) -> bool {
        let left = |k: &str| self.recorded.get(k) == Some(&true);
        left(k) || ancestors(k).iter().any(|a| left(a))
    }

    /// 写しにある `k` が無くなっていたとき、名前変更の記録がこれから届くかもしれないので待つか。
    ///
    /// 書き換えの記録だけが届いた項目が無くなっていれば、消えたか名前が変わった記録は、まだ処理役に届いていない。
    /// ここで `removed` を送ると、次のまとめに入る組を `renamed` にできない。待つのは 1 回だけで、次の照合で
    /// まだ記録が無ければ消す
    ///
    /// `vanished` は、この照合の中で一度は見つかったのに、内容を読むときに無かったか。そのときは、書き換えの記録が
    /// 無くても待つ（名前を変えたフォルダの配下の照合など）。上のフォルダの記録は、見つかるより前のものなので数えない
    fn awaits_left_record(&mut self, k: &str, vanished: bool) -> bool {
        let missing = if vanished {
            self.recorded.get(k) != Some(&true)
        } else {
            self.recorded.get(k) == Some(&false) && !self.left_recorded(k)
        };
        let waits = missing && !self.waited_before.contains(k);
        if waits {
            self.waited.insert(k.to_string());
        }
        waits
    }

    /// 削除か旧名の記録が届いたのに、写しにもディスクにもフォルダとしてあるパスについて、配下全体を写しと比べる。
    /// 記録が届いてから照合するまでの間に、同じ名前の別のフォルダに替わったかもしれないからである。フォルダの
    /// `Path` は、同じ綴りと種類で見つかれば配下を調べない（[`Worker::update_existing`]）。
    ///
    /// 列の処理をすべて終えた後に呼ぶ。先に比べると、同じまとめの後ろにある名前変更の組の旧名を消して、組を崩す
    fn compare_replaced(&mut self, out: &mut Out) {
        // 比べた範囲の控えは `diff_replaced` が消すので、1 つずつ取り出す（キーの順なので、親が先になる）
        while let Some((k, rel)) = self.left.pop_first() {
            match self.snapshot.get(&k) {
                Some(entry) if entry.kind == EntryKind::Folder => {}
                // 照合がもう写しから消した、またはフォルダでない。写しに無くても、短い名前なら実体の名前で調べる
                None if rel.split('/').any(looks_like_short_name) => {}
                _ => continue,
            }
            if self.busy(&rel) {
                out.deferred.push(Op::Replaced(rel));
                continue;
            }
            match self.probe(&rel) {
                Ok(Some(found)) if found.entry.kind == EntryKind::Folder => {
                    let real = found.entry.path;
                    let known = self
                        .snapshot
                        .get(&real.key())
                        .is_some_and(|e| e.kind == EntryKind::Folder);
                    if known {
                        self.diff_replaced(&real.0, out);
                    }
                }
                // 照合の後に無くなった・ファイルになった：その記録がこの後に届くので、そこで照合する
                Ok(_) => self.settled(&Self::tree_key(&rel)),
                Err(err) => self.retry_replaced(&rel, &err, out),
            }
        }
    }

    /// [`Worker::compare_replaced`] の 1 つ分。`rel` は実体の綴り
    fn diff_replaced(&mut self, rel: &str, out: &mut Out) {
        let scan = match self.vault.scan_under(rel) {
            Ok(scan) => scan,
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                return self.settled(&Self::tree_key(rel));
            }
            Err(err) => return self.retry_replaced(rel, &err, out),
        };
        // 走査した状態には、まだ処理していない記録の変化も入っている。名前変更（と配下の照合）がこのフォルダか、
        // その上か配下に残っていれば、先にそれを処理してから比べ直す（組を崩さない）
        self.drain_touched();
        let whole = self.pending_whole(&out.deferred);
        let k = key(rel);
        let prefix = format!("{k}/");
        if covered(&k, &whole) || whole.iter().any(|w| w.starts_with(&prefix)) {
            out.deferred.push(Op::Replaced(rel.to_string()));
            return;
        }
        let err = io::Error::other("フォルダの中身を読めなかった");
        let skip: HashSet<String> = scan.unreadable.iter().map(VaultPath::key).collect();
        if skip.contains(&k) {
            return self.retry_replaced(rel, &err, out);
        }
        self.diff(Some(rel), scan.entries, &skip, out);
        for folder in &scan.unreadable {
            let known = self
                .snapshot
                .get(&folder.key())
                .is_some_and(|e| e.kind == EntryKind::Folder);
            // フォルダそのものは `diff` が照合から外したので、ここで照合する。写しに無い（ファイルだった）なら
            // 加え、中身は、追加されたフォルダを読めなかったときと同じく調べ直す（[`Worker::add_tree`]）。
            // 綴りだけが違えば `renamed` を送る
            self.reconcile(&folder.0, out);
            if known {
                // 前からあるフォルダの配下は写しを保ち、調べ直す
                self.retry_replaced(&folder.0, &err, out);
            }
        }
        self.settled(&Self::tree_key(rel));
        self.forget_left(&k);
    }

    /// 比べられなかった：後でもう一度、列の処理の後に比べる（[`Worker::retry_op`]）
    fn retry_replaced(&mut self, rel: &str, err: &io::Error, out: &mut Out) {
        self.retry_op(Self::tree_key(rel), Op::Replaced(rel.to_string()), err, out);
    }

    /// `k` とその配下について、削除・旧名の記録の控えを消す（写しから消した・配下を比べた）
    fn forget_left(&mut self, k: &str) {
        let prefix = format!("{k}/");
        self.left
            .retain(|key, _| key != k && !key.starts_with(&prefix));
    }

    /// 短い名前（8.3 形式）の形の記録の親フォルダの直下を読み、写しにあってディスクに無い項目を照合する。
    /// 短い名前のパスで消された（名前を変えられた・移された）項目は、記録から長い名前が分からないため。
    /// 列の処理をすべて終えた後に呼ぶ。先に呼ぶと、同じまとめの後ろにある名前変更の組の旧名を消して、組を崩す
    fn remove_missing_children(&mut self, out: &mut Out) {
        // 実体の親フォルダ → その親フォルダを指していた記録のパス
        let mut parents: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for rel in std::mem::take(&mut out.short_names) {
            let parent = rel.rsplit_once('/').map_or("", |(parent, _)| parent);
            if parent.is_empty() {
                parents.entry(String::new()).or_default().push(rel);
                continue;
            }
            // 親の名前も短いことがあるので、実体の綴りにする
            match self.probe(parent) {
                Ok(found) => {
                    let k = found
                        .as_ref()
                        .map_or_else(|| key(parent), |f| f.entry.path.key());
                    let known = self
                        .snapshot
                        .get(&k)
                        .is_some_and(|e| e.kind == EntryKind::Folder);
                    let tries = self.retries.get(&key(&rel)).copied().unwrap_or(0);
                    match found {
                        // 親の名前も短く、写しのどのフォルダか分からない：名前を変えられた途中なら、元の名前に戻った
                        // ときに見つかる。消えたフォルダはもう見つからないので、上限まで調べ直したら終える
                        None if !known
                            && tries < MAX_RETRIES
                            && parent.split('/').any(looks_like_short_name) =>
                        {
                            self.retry(&rel, &io::ErrorKind::NotFound.into(), out);
                        }
                        // 写しでフォルダでない（無い・ファイル）：直下の項目も写しに無い
                        _ if !known => self.settled_short_name(&rel),
                        Some(f) if f.entry.kind == EntryKind::Folder => {
                            parents.entry(f.entry.path.0).or_default().push(rel);
                        }
                        // 写しにあるフォルダが見つからない：名前を変えられた途中かもしれない（すぐに元の名前へ戻ると、
                        // 親の記録では配下を調べない）。写しからフォルダが消えるか、また見つかるまで調べ直す
                        _ => self.retry(&rel, &io::ErrorKind::NotFound.into(), out),
                    }
                }
                Err(err) => self.retry(&rel, &err, out),
            }
        }
        let mut missing: Vec<(String, String)> = Vec::new();
        for (parent, rels) in parents {
            match self.missing_children(&parent) {
                Ok(list) => {
                    for rel in &rels {
                        self.settled_short_name(rel);
                    }
                    missing.extend(list.into_iter().map(|m| (m, rels[0].clone())));
                }
                // 記録のパスのまま調べ直す。親の `Tree` にすると、次のまとめの先頭で配下を比べ、後ろにある
                // 名前変更の組を崩す
                Err(err) => {
                    for rel in &rels {
                        self.retry(rel, &err, out);
                    }
                }
            }
        }
        if missing.is_empty() {
            return;
        }
        // まだ処理していない記録や後回しの処理に出てくるパスは、その処理に任せる（名前変更の組を崩さない）
        let mut pending = self.drain_touched();
        pending.add_ops(&out.deferred);
        // 親フォルダが出てくるだけでは任せない。フォルダの `Path` は配下を調べないからである（直下を読むと、親の
        // 変更の記録が届くことがある）
        let whole = self.pending_whole(&out.deferred);
        for (rel, record) in missing {
            let k = key(&rel);
            if pending.keys.contains(&k) {
                continue;
            }
            if covered(&k, &whole) {
                // 親の名前変更か、親の配下の照合が残っている。先に消すと組を崩すので、その後で比べ直す（名前を
                // 変えて戻したときなど、残っている処理が配下を調べないことがある）
                if !out
                    .deferred
                    .iter()
                    .any(|op| matches!(op, Op::Path(p) if *p == record))
                {
                    out.deferred.push(Op::Path(record));
                }
                continue;
            }
            self.reconcile(&rel, out);
        }
    }

    /// 短い名前の形の記録の、親フォルダの直下の比較が済んだ（要らないと分かった）ので、そのキーを解く。
    /// 記録のパスのファイルが写しにあるなら、短い形の名前は実体の名前である。そのキーは、ほかのファイルと同じく
    /// `reconcile` と `check_modified` が解く（ここで解くと、ゆっくりの調べ直しに残っている処理まで消す）
    fn settled_short_name(&mut self, rel: &str) {
        let k = key(rel);
        let is_file = self
            .snapshot
            .get(&k)
            .is_some_and(|e| e.kind != EntryKind::Folder);
        if !is_file {
            self.settled(&k);
        }
    }

    /// まだ処理していない記録と処理（`deferred` を含む）のうち、名前変更と配下の照合（`Op::Tree`）のパスのキー
    fn pending_whole(&self, deferred: &[Op]) -> HashSet<String> {
        let mut whole: HashSet<String> = HashSet::new();
        for op in self.batch.ops.iter().chain(deferred) {
            match op {
                Op::Path(_) | Op::Replaced(_) => {}
                Op::Tree(p) => {
                    whole.insert(key(p));
                }
                Op::Rename(a, b) => {
                    whole.insert(key(a));
                    whole.insert(key(b));
                }
            }
        }
        whole.extend(self.batch.pending_old.as_deref().map(key));
        for msg in &self.backlog {
            if let Msg::Raw(Raw::Changes(list)) = msg {
                whole.extend(
                    list.iter()
                        .filter(|c| matches!(c.action, Action::RenamedOld | Action::RenamedNew))
                        .map(|c| key(&c.rel)),
                );
            }
        }
        whole
    }

    /// 写しにある `parent` の直下の項目のうち、ディスクの `parent` の直下に名前が無いもの
    fn missing_children(&self, parent: &str) -> io::Result<Vec<String>> {
        let mut names: HashSet<String> = HashSet::new();
        for item in fs::read_dir(self.real_path(parent))? {
            names.insert(key(&item?.file_name().to_string_lossy()));
        }
        let prefix = if parent.is_empty() {
            String::new()
        } else {
            format!("{}/", key(parent))
        };
        let mut missing: Vec<String> = self
            .snapshot
            .iter()
            .filter(|(k, _)| {
                k.strip_prefix(prefix.as_str())
                    .is_some_and(|name| !name.contains('/') && !names.contains(name))
            })
            .map(|(_, e)| e.path.0.clone())
            .collect();
        missing.sort();
        Ok(missing)
    }

    /// 変更を送る。送り先（索引の更新）が読んだノートの指紋で、写しの未計算の SHA-256 を埋める（O2）
    fn emit(&mut self, changes: Vec<VaultChange>) {
        if !changes.is_empty() {
            let read = self.sink.changed_and_read(VaultChangedPayload {
                session: self.session,
                changes,
            });
            self.fill(read);
        }
    }

    /// 書き換え中のパス（またはその配下）か
    ///
    /// **ディスクを読んで、パスの有無・綴り・種類の違いを見つけたときは、読んだ後にもう一度これで確かめてから
    /// 使う。** 書き換え中の印は、アプリの操作が
    /// ファイルに触れる前に付き（[`WatchSession::begin`]）、処理役がその操作の終わり（`Msg::Finish`）を
    /// 処理するまで外れない。処理役は照合の途中で終わりを処理しない（届いても積んでおくだけ）ので、読んだ後に
    /// 印が無ければ、読み終えるまでにそのパスに触れたアプリの操作は無い（読んだ結果はアプリの操作を含まない）。
    /// 読む前だけに確かめると、確かめてから読むまでの間に始まって終わったアプリの操作（名前変更など）を、
    /// 外部の変更として送ってしまう
    fn busy(&self, rel: &str) -> bool {
        let busy = lock(&self.shared.busy);
        if busy.is_empty() {
            return false;
        }
        let set: HashSet<String> = busy.keys().cloned().collect();
        covered(&key(rel), &set)
    }

    /// 照合の差し込み口を呼ぶ（テスト用。[`Gap`]）
    #[cfg(test)]
    fn gap(&self, at: Gap, rel: &str) {
        if let Some(hook) = lock(&self.shared.gap_hook).as_mut() {
            hook(at, rel);
        }
    }

    /// 製品では何もしない
    #[cfg(not(test))]
    #[inline(always)]
    fn gap(&self, _at: Gap, _rel: &str) {}

    fn real_path(&self, rel: &str) -> PathBuf {
        real_path(&self.vault, rel)
    }

    /// ディスクの今の状態を、走査と同じ規則で調べる（除外する・無い・Vault の外なら None）
    fn probe(&self, rel: &str) -> io::Result<Option<Found>> {
        #[cfg(test)]
        if self.probe_errors.contains(&key(rel)) {
            return Err(io::Error::other("テストで読めなくした"));
        }
        #[cfg(test)]
        let rel = self
            .probe_aliases
            .get(&key(rel))
            .map_or(rel, String::as_str);
        let resolved = match self
            .vault
            .resolve(&VaultPath(rel.to_string()), PathUse::Access)
        {
            Ok(resolved) => resolved,
            Err(IpcError::InvalidPath { .. } | IpcError::NotFound { .. }) => return Ok(None),
            Err(err) => return Err(io::Error::other(format!("{err:?}"))),
        };
        if !resolved.exists || resolved.rel.0.is_empty() || is_excluded_rel(&resolved.rel.0) {
            return Ok(None);
        }
        let is_link = resolved.entry != resolved.real;
        let meta = match fs::metadata(&resolved.real) {
            Ok(meta) => meta,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(err),
        };
        if meta.is_dir() {
            // フォルダへのリンクは走査と同じく一覧に入れない
            if is_link {
                return Ok(None);
            }
            return Ok(Some(Found {
                entry: FileEntry::untimed(resolved.rel, EntryKind::Folder),
                meta: None,
            }));
        }
        let name = resolved
            .rel
            .0
            .rsplit('/')
            .next()
            .unwrap_or_default()
            .to_string();
        Ok(Some(Found {
            entry: file_entry(resolved.rel.0, &name),
            meta: Some(meta_of(&meta)),
        }))
    }

    fn insert(&mut self, entry: FileEntry, meta: Option<Meta>, fingerprint: Option<Fingerprint>) {
        self.snapshot.insert(
            entry.path.key(),
            Entry {
                path: entry.path,
                kind: entry.kind,
                meta,
                fingerprint,
            },
        );
    }

    /// 新しく見つけた項目を、基準（更新日時・大きさ）とともに写しに入れる。内容は読まない（ノートの SHA-256 は
    /// 未計算。この後に送る `created` を索引に当てはめるときに読んだ指紋で埋める。O2）
    /// 入れた基準（更新日時・大きさ・作成日時）を返す（`created` の日時に使う）
    fn insert_new(&mut self, entry: FileEntry) -> Option<Meta> {
        let meta = baseline(&self.vault, &entry);
        self.insert(entry, meta, None);
        meta
    }

    /// `k` とその配下を写しから除き、除いた項目を返す
    fn remove_tree(&mut self, k: &str) -> Vec<(String, Entry)> {
        let gone = self.snapshot.extract_if(|key, _| within(key, k)).collect();
        // 無いと確かめたので、そのパスと配下の調べ直し（ツリーのキーを含む）も要らない
        self.settled(k);
        self.forget_pending_under(k);
        self.forget_left(k);
        gone
    }

    /// 無くなった項目を配下ごと写しから消し、`removed` を送る。後ろにある名前変更の組のために控える
    fn remove_gone(&mut self, entry: Entry, out: &mut Out) {
        let k = entry.path.key();
        let gone = self.remove_tree(&k);
        out.push(removed(entry.path, entry.kind));
        out.gone.insert(k, gone);
    }

    /// 名前変更の組を後回しにする。同じ回の前の処理が組を崩していれば、送る前に戻す（控えは次の回に持ち越さない）
    fn defer_pair(&mut self, a: &str, b: &str, out: &mut Out) {
        let (ka, kb) = (key(a), key(b));
        if !self.snapshot.contains_key(&ka) {
            if let Some(drop) = out.split_pair(&ka, &kb, self.snapshot.contains_key(&kb)) {
                self.undo_split(&ka, &kb, drop, out);
            }
        }
        out.waiting.extend([ka, kb]);
        out.deferred.push(Op::Rename(a.to_string(), b.to_string()));
    }

    /// 組の旧名 `ka` を消したことと、新名 `kb` を加えたことを取り消し、組を照合する前の写しに戻す。`drop` は
    /// [`Out::split_pair`] が返した変更の位置
    ///
    /// 照合は記録の順だが、どれも今のディスクを読む。組より前の処理（旧名を書き換えた記録、新名の親の照合など）は、
    /// もう無い旧名を消し、もうある新名を加えてしまう。組の番で戻すと、その後はふつうの組と同じ照合になる
    fn undo_split(&mut self, ka: &str, kb: &str, drop: HashSet<usize>, out: &mut Out) {
        out.dropped.extend(drop);
        if self.snapshot.contains_key(kb) {
            self.snapshot.retain(|k, _| !within(k, kb));
        }
        self.snapshot
            .extend(out.gone.remove(ka).unwrap_or_default());
    }

    /// `k` がフォルダでない（無い・ファイルになった）と確かめられたので、`k` の配下の照合（ツリーのキー）と、
    /// 配下のパスの調べ直しを解決済みにする。確かめられていない（読めない・書き換え中）ときは呼ばない
    fn forget_pending_under(&mut self, k: &str) {
        let tree = Self::tree_key(k);
        let prefix = format!("{k}/");
        let gone = |key: &str| key == tree || key.starts_with(&prefix);
        let keys: Vec<String> = self
            .retries
            .keys()
            .chain(self.stale.keys())
            .chain(self.rescan.iter().flat_map(|r| r.unresolved.iter()))
            .filter(|key| gone(key))
            .cloned()
            .collect();
        for key in keys {
            self.settled(&key);
        }
    }

    /// 名前変更・移動したフォルダの調べ直し（ゆっくりの調べ直し・再走査の未解決）を、移動先のパスに移す
    fn move_pending(&mut self, from: &VaultPath, to: &VaultPath) {
        let fk = from.key();
        let prefix = format!("{fk}/");
        let tree = Self::tree_key(&from.0);
        let under = |key: &str| key == fk || key == tree || key.starts_with(&prefix);
        let depth = from.0.split('/').count();
        let moved_rel = |rel: &str| {
            let rest: Vec<&str> = rel.split('/').skip(depth).collect();
            if rest.is_empty() {
                to.0.clone()
            } else {
                format!("{}/{}", to.0, rest.join("/"))
            }
        };
        let old: Vec<String> = self.stale.keys().filter(|k| under(k)).cloned().collect();
        // ゆっくりの調べ直しに無い、移動元の範囲の未解決のキー・回数（移す前に集める。移したキーと区別するため）
        let leftover: Vec<String> = self
            .retries
            .keys()
            .chain(self.rescan.iter().flat_map(|r| r.unresolved.iter()))
            .filter(|k| under(k) && !self.stale.contains_key(*k))
            .cloned()
            .collect();
        // 移した先のキー（大文字・小文字だけの名前変更では移動元と同じキーになる。回収しない）
        let mut moved: HashSet<String> = HashSet::new();
        for k in old {
            let Some(op) = self.stale.remove(&k) else {
                continue;
            };
            let (new_key, new_op) = match op {
                Op::Tree(rel) => {
                    let rel = moved_rel(&rel);
                    (Self::tree_key(&rel), Op::Tree(rel))
                }
                Op::Replaced(rel) => {
                    let rel = moved_rel(&rel);
                    (Self::tree_key(&rel), Op::Replaced(rel))
                }
                Op::Path(rel) => {
                    let rel = moved_rel(&rel);
                    (key(&rel), Op::Path(rel))
                }
                Op::Rename(a, b) => (k.clone(), Op::Rename(a, b)),
            };
            if let Some(rescan) = &mut self.rescan {
                if rescan.unresolved.remove(&k) {
                    rescan.unresolved.insert(new_key.clone());
                }
            }
            if let Some(count) = self.retries.remove(&k) {
                self.retries.insert(new_key.clone(), count);
            }
            moved.insert(new_key.clone());
            self.stale.insert(new_key, new_op);
        }
        // ゆっくりの調べ直しに無かった移動元のキー・回数は消す（移動先は照合し直す）。移したキーは残す
        for k in leftover {
            if moved.contains(&k) {
                continue;
            }
            self.retries.remove(&k);
            if let Some(rescan) = &mut self.rescan {
                rescan.unresolved.remove(&k);
            }
        }
    }

    /// `from` とその配下を `to` へ移す（写しだけ。内容の基準はそのまま持っていく）
    fn move_tree(&mut self, from: &VaultPath, to: &VaultPath) {
        let fk = from.key();
        let prefix = format!("{fk}/");
        let keys: Vec<String> = self
            .snapshot
            .keys()
            .filter(|k| **k == fk || k.starts_with(&prefix))
            .cloned()
            .collect();
        let depth = from.0.split('/').count();
        for k in keys {
            if let Some(mut entry) = self.snapshot.remove(&k) {
                let rest: Vec<&str> = entry.path.0.split('/').skip(depth).collect();
                entry.path = if rest.is_empty() {
                    to.clone()
                } else {
                    VaultPath(format!("{}/{}", to.0, rest.join("/")))
                };
                self.snapshot.insert(entry.path.key(), entry);
            }
        }
        self.move_pending(from, to);
    }

    /// 読めなかった：後でもう一度調べる
    fn retry(&mut self, rel: &str, err: &io::Error, out: &mut Out) {
        self.retry_op(key(rel), Op::Path(rel.to_string()), err, out);
    }

    /// 読めなかった処理を、`MAX_RETRIES` 回までは `BATCH` ごとに、超えたら `STALE_INTERVAL` ごとに調べ直す。
    /// 再走査の途中なら、読めるまでその再走査の「照合しきれていないもの」として持ち、finished を送らない
    /// （照合しないまま正常に終えない）。再走査の外なら、次の記録・再走査を待たせない
    fn retry_op(&mut self, k: String, op: Op, err: &io::Error, out: &mut Out) {
        let count = self.retries.entry(k.clone()).or_default();
        *count += 1;
        if *count <= MAX_RETRIES {
            out.deferred.push(op);
            return;
        }
        if *count == MAX_RETRIES + 1 {
            eprintln!("監視：{op:?} を調べられないので、{STALE_INTERVAL:?} ごとに調べ直す: {err}");
        }
        if let Some(rescan) = &mut self.rescan {
            rescan.unresolved.insert(k.clone());
        }
        self.stale.insert(k, op);
        if self.stale_at.is_none() {
            self.stale_at = Some(Instant::now() + STALE_INTERVAL);
        }
    }

    /// 調べられた（読めた）ので、調べ直しの記録を消す（`k` は `retry_op` のキー）
    fn settled(&mut self, k: &str) {
        self.retries.remove(k);
        self.stale.remove(k);
        if let Some(rescan) = &mut self.rescan {
            rescan.unresolved.remove(k);
        }
    }

    /// フォルダの配下の照合の調べ直しのキー（同じパスの項目そのものの調べ直しと分ける）
    fn tree_key(rel: &str) -> String {
        format!("{}\u{0}tree", key(rel))
    }

    /// 写しの中で、親が写しに無い項目（親子の整合が崩れたもの）
    fn orphans(&self) -> Vec<String> {
        self.snapshot
            .values()
            .filter(|e| {
                e.path
                    .0
                    .rsplit_once('/')
                    .is_some_and(|(parent, _)| !self.snapshot.contains_key(&key(parent)))
            })
            .map(|e| e.path.0.clone())
            .collect()
    }

    /// `k` の配下に、書き換え中のパスか照合から外したパスがあるか（親だけを消すと子の結果で親が欠ける）
    fn pending_under(&self, k: &str, skip: &HashSet<String>) -> bool {
        let prefix = format!("{k}/");
        skip.iter().any(|s| s.starts_with(&prefix))
            || lock(&self.shared.busy)
                .keys()
                .any(|b| b.starts_with(&prefix))
    }

    /// 写しに無い親フォルダを、一番上の無い親から（配下ごと）加える。ディスクにも無い親は加えない
    fn ensure_ancestors(&mut self, rel: &str, out: &mut Out) {
        for ancestor in ancestors(rel) {
            if self.snapshot.contains_key(&key(&ancestor)) {
                continue;
            }
            match self.probe(&ancestor) {
                Ok(Some(parent)) if parent.entry.kind == EntryKind::Folder => {
                    self.add_tree(parent, out);
                }
                Ok(_) => {}
                Err(err) => self.retry(&ancestor, &err, out),
            }
            return;
        }
    }

    /// パス 1 つについて、写しとディスクの今の状態を比べ、違いを送る
    fn reconcile(&mut self, rel: &str, out: &mut Out) {
        if rel.is_empty() || is_excluded_rel(rel) {
            return;
        }
        if self.busy(rel) {
            out.deferred.push(Op::Path(rel.to_string()));
            return;
        }
        self.gap(Gap::Reconcile, rel);
        let found = match self.probe(rel) {
            Ok(found) => found,
            Err(err) => return self.retry(rel, &err, out),
        };
        // 見つかったら実体の綴りのキー（短い名前で届いた場合も長い名前に揃う）
        let k = found
            .as_ref()
            .map_or_else(|| key(rel), |f| f.entry.path.key());
        let is_file = found
            .as_ref()
            .is_some_and(|f| f.entry.kind != EntryKind::Folder);
        let old = self.snapshot.get(&k).cloned();
        // 読んでいる間にアプリの操作が始まった：読んだ有無・綴り・種類はその操作の途中・後のものでありうるので
        // 使わず、後回しにする（操作が終わり、写しがその結果に合った後に照合し直す。[`Worker::busy`]）。
        // 写しと同じ綴り・種類のままあるなら、内容の照合（`check_modified`）に進む
        let same_entry = matches!((&old, &found), (Some(old), Some(f))
            if old.kind == f.entry.kind && old.path.0 == f.entry.path.0);
        if !same_entry
            && (self.busy(rel) || found.as_ref().is_some_and(|f| self.busy(&f.entry.path.0)))
        {
            out.deferred.push(Op::Path(rel.to_string()));
            return;
        }
        let kr = key(rel);
        if k != kr
            && self.snapshot.contains_key(&kr)
            && !rel.split('/').any(looks_like_short_name)
            && self.awaits_left_record(&kr, true)
        {
            // 写しにある名前を調べたのに、別の名前の実体が見つかった：調べている間に名前が変わった。新しい名前を
            // 加えると、これから届く組を崩すので、記録を待つ（短い名前の形なら、長い名前に揃っただけかもしれない）
            out.deferred.push(Op::Path(rel.to_string()));
            return;
        }
        let by_short_name =
            !self.snapshot.contains_key(&key(rel)) && rel.split('/').any(looks_like_short_name);
        if by_short_name {
            // 短い名前で届いた記録かもしれない。消えた項目の長い名前は記録から分からないので、後で親の直下を
            // 比べる。ファイルが見つかったときも比べる（消えた項目の短い名前を、別の項目が引き継いでいることがある）
            out.short_names.push(rel.to_string());
        }
        if !found
            .as_ref()
            .is_some_and(|f| f.entry.kind == EntryKind::Folder)
        {
            // フォルダでない（無い・ファイル）と確かめられた：配下の照合は要らない
            self.forget_pending_under(&k);
            self.forget_pending_under(&key(rel));
        }
        match (old, found) {
            (None, None) => {}
            (None, Some(found)) => {
                self.add_found(found, out);
                if is_file && self.snapshot.contains_key(&k) && !self.stale.contains_key(&k) {
                    // 写しに加えた（比べる基準が無いので内容は確かめない）：このファイルを調べ直す処理は、もう
                    // 残っていない。ここで解かないと、未解決のキーが残り、再走査が終わらない（設計書 8.5.1）。
                    // ゆっくりの調べ直しに処理が残っていれば、解くのはその処理に任せる（消すと、期限までに起きた
                    // 変化を見落とす）。回数も消さない（消すと、次に読めないときの調べ直しが 200 ミリ秒後になり、
                    // 後から届いた名前変更の組より先に旧名を照合する）
                    if let Some(rescan) = &mut self.rescan {
                        rescan.unresolved.remove(&k);
                    }
                }
            }
            (Some(old), None) if self.awaits_left_record(&k, false) => {
                out.deferred.push(Op::Path(old.path.0));
            }
            (Some(old), None) => self.remove_missing(&old, out),
            (Some(old), Some(found)) => {
                // 親が写しから欠けていれば戻す（親子の整合）
                self.ensure_ancestors(&found.entry.path.0, out);
                self.update_existing(old, found, out);
            }
        }
        if !is_file {
            // ファイルは内容を確かめたとき（check_modified）に消す（写しに加えたファイルの未解決のキーは、上で解く）
            // 短い名前の形で届いたパスのキーは、親フォルダの直下を比べられたときに消す
            let by_rel = key(rel);
            if k != by_rel {
                self.settled(&k);
            }
            if !by_short_name {
                self.settled(&by_rel);
            }
        }
    }

    /// 再走査で照合から外したパスの後当て：今の状態を調べ、フォルダなら配下全体を照合し直す
    fn reconcile_tree(&mut self, rel: &str, out: &mut Out) {
        if rel.is_empty() || is_excluded_rel(rel) {
            return;
        }
        if self.busy(rel) {
            out.deferred.push(Op::Tree(rel.to_string()));
            return;
        }
        self.reconcile(rel, out);
        let Some(entry) = self.snapshot.get(&key(rel)).cloned() else {
            return;
        };
        if entry.kind == EntryKind::Folder {
            self.diff_subtree(&entry.path.0, out);
        }
    }

    /// 名前を変えたフォルダ（旧名のキー `from`、新名 `rel`）の配下を照合する
    ///
    /// 無くなった子に、削除か旧名の記録がまだ届いていなければ、その記録は次のまとめに入る。子の名前変更かもしれない
    /// ので、配下の照合を次の回の列の後（[`Op::Replaced`]）に回し、組を先に照合する。待つのは 1 回だけである
    fn diff_renamed(&mut self, from: &str, rel: &str, out: &mut Out) {
        let k = key(rel);
        let scan = self.vault.scan_under(rel);
        // 読めなかったときの扱いは、配下の照合に任せる
        let Some(done) = scan.as_ref().ok().filter(|s| s.unreadable.is_empty()) else {
            return self.diff_scanned(rel, scan, out);
        };
        let present: HashSet<String> = done.entries.iter().map(|e| e.path.key()).collect();
        let awaited = self.snapshot.keys().any(|child| {
            child.strip_prefix(k.as_str()).is_some_and(|rest| {
                rest.starts_with('/')
                    && !present.contains(child)
                    && !self.left_recorded_under(&k, rest)
                    && !self.left_recorded_under(from, rest)
            })
        });
        if awaited {
            // 綴りだけの変更では、旧名の控えがこのフォルダを指す。残すと、この回の終わりに配下を比べてしまう
            self.left.remove(&k);
            out.deferred.push(Op::Replaced(rel.to_string()));
        } else {
            // 走査し直すと、その間に起きた変化を記録の無いまま照合する。確かめた走査の結果を使う
            self.diff_scanned(rel, scan, out);
        }
    }

    /// 名前を変えたフォルダ `from`（旧名か新名のキー）の下の `rest` に、削除か旧名の記録が届いたか。
    /// `from` そのものの記録は、フォルダの名前変更なので数えない（綴りだけの変更では、旧名と新名のキーが同じ）
    fn left_recorded_under(&self, from: &str, rest: &str) -> bool {
        let child = format!("{from}{rest}");
        let mut paths = ancestors(&child);
        paths.push(child);
        paths
            .iter()
            .any(|p| p.len() > from.len() && self.recorded.get(p) == Some(&true))
    }

    /// フォルダの配下を走査して写しと照合する
    fn diff_subtree(&mut self, rel: &str, out: &mut Out) {
        let scan = self.vault.scan_under(rel);
        self.diff_scanned(rel, scan, out);
    }

    /// [`Worker::diff_subtree`] の、走査を終えた後
    fn diff_scanned(&mut self, rel: &str, scan: io::Result<ScanResult>, out: &mut Out) {
        match scan {
            Ok(scan) => {
                // 読めなかったフォルダの配下は消したことにしない（写しを保ち、調べ直す）
                if self.retry_unreadable(rel, &scan.unreadable, out) {
                    return;
                }
                let skip: HashSet<String> = scan.unreadable.iter().map(VaultPath::key).collect();
                self.diff(Some(rel), scan.entries, &skip, out);
                self.settled(&Self::tree_key(rel));
                self.forget_left(&key(rel));
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => self.reconcile(rel, out),
            Err(err) => self.retry_tree(rel, &err, out),
        }
    }

    /// フォルダの配下を読めなかった：後でもう一度配下全体を照合する（[`Worker::retry_op`]）
    fn retry_tree(&mut self, rel: &str, err: &io::Error, out: &mut Out) {
        self.retry_op(Self::tree_key(rel), Op::Tree(rel.to_string()), err, out);
    }

    /// 走査で中身を読めなかったフォルダの調べ直しを積む。`prefix` そのものを読めなかったら true
    fn retry_unreadable(&mut self, prefix: &str, unreadable: &[VaultPath], out: &mut Out) -> bool {
        let err = io::Error::other("フォルダの中身を読めなかった");
        let mut whole = false;
        for rel in unreadable {
            if key(&rel.0) == key(prefix) {
                whole = true;
            }
            self.retry_tree(&rel.0, &err, out);
        }
        whole
    }

    /// 写しに無い項目が見つかった。親が写しに無ければ、一番上の無い親ごと加える
    fn add_found(&mut self, found: Found, out: &mut Out) {
        for ancestor in ancestors(&found.entry.path.0) {
            if self.snapshot.contains_key(&key(&ancestor)) {
                continue;
            }
            self.gap(Gap::Parent, &ancestor);
            let parent = self.probe(&ancestor);
            if self.busy(&ancestor) {
                // 親を読んでいる間に、アプリがその親に触れる操作を始めた（親フォルダの作成など）：読んだ親を
                // 外部の作成として送らず、この項目ごと後回しにする（操作の結果が写しに入った後に照合し直す）
                out.deferred.push(Op::Path(found.entry.path.0.clone()));
                return;
            }
            if let Ok(Some(parent)) = parent {
                if parent.entry.kind == EntryKind::Folder {
                    // 親の配下を走査するので、この項目も入る
                    self.add_tree(parent, out);
                }
            }
            // 親が消えていれば、親の記録で処理する
            return;
        }
        self.add_tree(found, out);
    }

    /// 項目を加える。フォルダなら配下も走査して加える（親を先に送る）
    fn add_tree(&mut self, found: Found, out: &mut Out) {
        let path = found.entry.path.clone();
        let kind = found.entry.kind;
        let meta = self.insert_new(found.entry);
        out.push(created(path.clone(), kind, meta));
        if kind != EntryKind::Folder {
            return;
        }
        match self.vault.scan_under(&path.0) {
            Ok(scan) => {
                // 読めなかったフォルダは後で配下を照合する
                self.retry_unreadable(&path.0, &scan.unreadable, out);
                for entry in scan.entries {
                    if self.snapshot.contains_key(&entry.path.key()) {
                        continue;
                    }
                    if self.busy(&entry.path.0) {
                        out.deferred.push(Op::Path(entry.path.0.clone()));
                        continue;
                    }
                    let (path, kind) = (entry.path.clone(), entry.kind);
                    let meta = self.insert_new(entry);
                    out.push(created(path, kind, meta));
                }
            }
            Err(err) => self.retry_tree(&path.0, &err, out),
        }
    }

    /// 写しにある項目が無くなった。親も無くなっていれば、一番上の無くなった親を 1 件として送る
    fn remove_missing(&mut self, old: &Entry, out: &mut Out) {
        for ancestor in ancestors(&old.path.0) {
            let ak = key(&ancestor);
            let Some(parent) = self.snapshot.get(&ak).cloned() else {
                continue;
            };
            if matches!(self.probe(&ancestor), Ok(None)) && !self.busy(&ancestor) {
                self.remove_gone(parent, out);
                return;
            }
        }
        self.remove_gone(old.clone(), out);
    }

    /// 写しにもディスクにもある：種類・綴り・内容を比べる
    fn update_existing(&mut self, old: Entry, found: Found, out: &mut Out) {
        if old.kind != found.entry.kind {
            // ファイル ↔ フォルダ（同じキーなら拡張子は同じなので、ノート ↔ ファイルにはならない）
            self.remove_tree(&old.path.key());
            out.push(removed(old.path, old.kind));
            self.add_tree(found, out);
            return;
        }
        if old.path.0 != found.entry.path.0 {
            // 大文字・小文字だけの名前変更
            self.move_tree(&old.path, &found.entry.path);
            out.push(VaultChange::Renamed {
                from: old.path,
                to: found.entry.path.clone(),
                kind: found.entry.kind,
                origin: ChangeOrigin::External,
            });
        }
        if found.entry.kind != EntryKind::Folder {
            self.check_modified(&found, out);
        }
    }

    /// ファイルの内容が変わったかを調べる。基準の指紋があれば必ず指紋を求めて 3 つすべてで比べ、
    /// 違えば `modified` を送る。基準の指紋が無ければ、ノート以外は更新日時と大きさで比べ、違えば指紋を求めて送る。
    /// ノート（SHA-256 が未計算）は必ず指紋を求めて送る
    fn check_modified(&mut self, found: &Found, out: &mut Out) {
        let k = found.entry.path.key();
        let Some(entry) = self.snapshot.get(&k).cloned() else {
            return;
        };
        // ノート以外の、まだ変更を見つけていないファイルだけを更新日時と大きさで比べる。ノートで指紋が無い
        // （未計算・読めなかった）ものは、同じでも指紋を求めて `modified` を送る（O2。安全側）
        if entry.kind != EntryKind::Note
            && entry.fingerprint.is_none()
            && Meta::same_content(entry.meta, found.meta)
        {
            // 作成日時だけが変わっていても内容は読まない。写しの作成日時だけを新しくする（指紋が無いので
            // `modified` は送れない。再走査の `finished` の一覧で画面に届く。設計書 12.5）
            if let Some(e) = self.snapshot.get_mut(&k) {
                e.meta = found.meta;
            }
            self.settled(&k);
            return;
        }
        #[cfg(test)]
        {
            self.fingerprint_reads += 1;
        }
        self.gap(Gap::Fingerprint, &found.entry.path.0);
        let read = disk_fingerprint(&self.real_path(&found.entry.path.0));
        // 読んでいる間にアプリの操作（名前変更・削除など）が始まり、ファイルが無い・読めない：アプリの操作の
        // 結果でありうるので使わず、写しも変えずに後回しにする（[`Worker::busy`]）。読めた内容は使う：アプリが
        // ファイルを移す前に読めた外部の書き換えを捨てると、移動の後の指紋が照合の基準になり、届かなくなる
        if !matches!(read, Ok(Some(_))) && self.busy(&found.entry.path.0) {
            out.deferred.push(Op::Path(found.entry.path.0.clone()));
            return;
        }
        match read {
            Ok(Some(fp)) => {
                self.settled(&k);
                let same = entry.fingerprint.as_ref() == Some(&fp);
                // 作成日時は今調べた値（調べられなければ写しの値）。指紋が同じでも作成日時だけが違えば、
                // 同じ指紋のまま `modified` を送る（外部の置き換え・作成日時の書き換え。設計書 12.5）
                let new_created = found.meta.map_or(created_of(entry.meta), |m| m.created);
                let created_changed = entry.meta.is_some() && new_created != created_of(entry.meta);
                if let Some(e) = self.snapshot.get_mut(&k) {
                    e.meta = meta_from_fingerprint(&fp, new_created).or(found.meta);
                    e.fingerprint = Some(fp.clone());
                }
                if !same || created_changed {
                    out.push(VaultChange::Modified {
                        path: found.entry.path.clone(),
                        fingerprint: fp,
                        origin: ChangeOrigin::External,
                        created: filetime_text(new_created),
                    });
                }
            }
            Ok(None) if self.awaits_left_record(&k, true) => {
                out.deferred.push(Op::Path(entry.path.0));
            }
            Ok(None) => self.remove_missing(&entry, out),
            Err(err) => {
                // 書き込み中で開けない、など。少し後に調べ直す
                let rel = found.entry.path.0.clone();
                self.retry(&rel, &err, out);
            }
        }
    }

    /// 名前変更の記録（旧名 `a` → 新名 `b`）
    fn rename(&mut self, a: &str, b: &str, out: &mut Out) {
        match (is_excluded_rel(a), is_excluded_rel(b)) {
            (true, true) => return,
            // 一時ファイル → ノート（保存の置き換え）など：新名だけを調べる
            (true, false) => return self.reconcile(b, out),
            (false, true) => return self.reconcile(a, out),
            (false, false) => {}
        }
        if self.busy(a) || self.busy(b) {
            return self.defer_pair(a, b, out);
        }
        self.gap(Gap::Rename, b);
        let (ka, kb) = (key(a), key(b));
        let known = self.snapshot.get(&ka).cloned();
        let found_b = match self.probe(b) {
            Ok(found) => found,
            Err(err) => {
                self.retry(b, &err, out);
                return self.reconcile(a, out);
            }
        };
        let a_gone = ka == kb || matches!(self.probe(a), Ok(None));
        // 読んでいる間にアプリの操作が始まった：読んだ状態を使わず、組のまま後回しにする（[`Worker::busy`]）
        if self.busy(a)
            || self.busy(b)
            || found_b.as_ref().is_some_and(|f| self.busy(&f.entry.path.0))
        {
            return self.defer_pair(a, b, out);
        }
        if let (Some(old), Some(found)) = (&known, &found_b) {
            if old.path.0 == found.entry.path.0 {
                // 写しはもうこの綴り（アプリの大文字・小文字だけの名前変更を当てはめた後に、保留していた
                // 同じ名前変更の記録が届いた）。名前は変わっていないので、内容だけを照合する
                return self.reconcile(b, out);
            }
        }
        // 旧名が写しに無くても、同じ回の前の処理が消したものなら、消す前の項目で組にする
        let mut split = None;
        let old = known.or_else(|| {
            let kf = found_b.as_ref()?.entry.path.key();
            let drop = out.split_pair(&ka, &kf, self.snapshot.contains_key(&kf))?;
            split = Some(drop);
            let gone = out.gone.get(&ka)?;
            gone.iter().find(|(k, _)| *k == ka).map(|(_, e)| e.clone())
        });
        if let (Some(old), Some(found)) = (old, found_b) {
            let kf = found.entry.path.key();
            let target_free = ka == kb || split.is_some() || !self.snapshot.contains_key(&kf);
            let parents_known = ancestors(&found.entry.path.0)
                .iter()
                .all(|p| self.snapshot.contains_key(&key(p)));
            if a_gone && target_free && parents_known && old.kind == found.entry.kind {
                if let Some(drop) = split {
                    self.undo_split(&ka, &kf, drop, out);
                }
                let from = old.path.clone();
                self.move_tree(&from, &found.entry.path);
                out.push(VaultChange::Renamed {
                    from,
                    to: found.entry.path.clone(),
                    kind: found.entry.kind,
                    origin: ChangeOrigin::External,
                });
                if found.entry.kind == EntryKind::Folder {
                    // 移す前後に配下が変わっていてもよいよう、配下を照合する
                    self.diff_renamed(&ka, &found.entry.path.0, out);
                } else {
                    self.check_modified(&found, out);
                }
                return;
            }
        }
        // 対にできない（Vault の外との出入り、種類の変化など）：両方を個別に調べる
        self.reconcile(a, out);
        self.reconcile(b, out);
    }

    /// 写しの `prefix` の配下（None なら全体）を、走査の結果 `scanned` と照合して違いを送る。
    /// `skip`（とその配下）と書き換え中のパスは照合しない（書き換え中のものは後回しにする）
    fn diff(
        &mut self,
        prefix: Option<&str>,
        scanned: Vec<FileEntry>,
        skip: &HashSet<String>,
        out: &mut Out,
    ) {
        let under = prefix.map(|p| format!("{}/", key(p)));
        let in_scope = |k: &str| under.as_ref().is_none_or(|u| k.starts_with(u.as_str()));
        let scanned_kinds: HashMap<String, EntryKind> =
            scanned.iter().map(|e| (e.path.key(), e.kind)).collect();

        // 1. 無くなったもの（種類が変わったものを含む）。浅い順に処理し、親ごと消えたものは親の 1 件にまとめる
        let mut gone: Vec<(usize, String)> = self
            .snapshot
            .iter()
            .filter(|(k, e)| {
                in_scope(k)
                    && !covered(k, skip)
                    && scanned_kinds.get(*k).is_none_or(|kind| *kind != e.kind)
            })
            .map(|(k, e)| (e.path.0.split('/').count(), k.clone()))
            .collect();
        gone.sort();
        for (_, k) in gone {
            let Some(entry) = self.snapshot.get(&k).cloned() else {
                // 親といっしょに消した
                continue;
            };
            if self.busy(&entry.path.0) {
                out.deferred.push(Op::Path(entry.path.0.clone()));
                continue;
            }
            if self.pending_under(&k, skip) {
                // 配下に書き換え中・照合から外したものがある：親を消さず、親を含む範囲を後で照合する
                out.deferred.push(Op::Tree(entry.path.0.clone()));
                continue;
            }
            self.remove_gone(entry, out);
        }

        // 2. 増えたもの・綴りや内容が変わったもの（走査の順は親が先）
        for entry in scanned {
            let k = entry.path.key();
            if !in_scope(&k) || covered(&k, skip) {
                continue;
            }
            if self.busy(&entry.path.0) {
                out.deferred.push(Op::Path(entry.path.0.clone()));
                continue;
            }
            match self.snapshot.get(&k).cloned() {
                None => {
                    let (path, kind) = (entry.path.clone(), entry.kind);
                    let meta = self.insert_new(entry);
                    out.push(created(path, kind, meta));
                }
                Some(old) => {
                    if old.path.0 != entry.path.0 {
                        self.move_tree(&old.path, &entry.path);
                        out.push(VaultChange::Renamed {
                            from: old.path,
                            to: entry.path.clone(),
                            kind: entry.kind,
                            origin: ChangeOrigin::External,
                        });
                    }
                    if entry.kind != EntryKind::Folder {
                        let meta = fs::metadata(self.real_path(&entry.path.0))
                            .ok()
                            .map(|m| meta_of(&m));
                        self.check_modified(&Found { entry, meta }, out);
                    }
                }
            }
        }
    }

    /// あふれ・エラーで走査し直し始める（もう走査し直している途中なら、走査をやり直すだけ）
    fn start_rescan(&mut self, reason: RescanReason) {
        match &mut self.rescan {
            Some(rescan) => rescan.scanned = false,
            None => {
                self.shared.rescanning.store(true, Ordering::SeqCst);
                self.sink.rescan(VaultRescanPayload::Started {
                    session: self.session,
                    reason,
                });
                self.rescan = Some(Rescan {
                    scanned: false,
                    failures: 0,
                    retry_at: None,
                    unresolved: HashSet::new(),
                });
            }
        }
    }

    /// Vault 全体を走査して写しと照合し、差分を送る。走査している間に届いた記録の対象は照合から外し、
    /// 後当て（`Op::Tree`）として積む。失敗したら待ち時間を延ばして false
    fn rescan_scan(&mut self, now: Instant) -> bool {
        let result = self.vault.scan();
        #[cfg(test)]
        let result = if self.scan_hook.as_mut().is_some_and(|hook| hook()) {
            Err(IpcError::Io {
                path: None,
                message: "テストで走査に失敗させた".into(),
            })
        } else {
            result
        };
        match result {
            Ok(scan) if scan.unreadable.iter().any(|p| p.0.is_empty()) => {
                // 最上位を読みきれなかった：一覧が欠けているので、走査に失敗したものとしてやり直す
                self.rescan_failed(now, "Vault の最上位を読みきれなかった");
                false
            }
            Ok(scan) => {
                let mut touched = self.drain_touched();
                let mut out = Out::default();
                // 中身を読めなかったフォルダは照合から外して写しを保ち、配下全体を調べ直す
                // （読めるまで finished を送らない）
                self.retry_unreadable("", &scan.unreadable, &mut out);
                for rel in &scan.unreadable {
                    touched.keys.insert(rel.key());
                }
                self.diff(None, scan.entries, &touched.keys, &mut out);
                // 走査を終えた印を、差分を送る前に付ける（送り先の索引が、この走査で写しに入れたノートを読んだ
                // 指紋は埋めてよい。走査していない間の索引の指紋は埋めない。[`Worker::fill`]）
                if let Some(rescan) = &mut self.rescan {
                    rescan.scanned = true;
                    rescan.failures = 0;
                    rescan.retry_at = None;
                }
                self.emit(out.changes);
                self.batch.ops.extend(out.deferred);
                self.batch
                    .ops
                    .extend(touched.rels.into_iter().map(Op::Tree));
                true
            }
            Err(err) => {
                self.rescan_failed(now, &format!("{err:?}"));
                false
            }
        }
    }

    /// 走査に失敗した：待ち時間を延ばしてやり直す（finished は送らない）
    fn rescan_failed(&mut self, now: Instant, why: &str) {
        let delay = self.rescan.as_mut().map_or(self.rescan_delay, |rescan| {
            rescan.failures += 1;
            let delay = backoff(self.rescan_delay, rescan.failures);
            rescan.retry_at = Some(now + delay);
            delay
        });
        eprintln!("監視：Vault を走査し直せなかった。{delay:?} 後にやり直す: {why}");
        self.deadline = Some(now + delay);
    }

    /// 後当てと保留が片付いたので、実際の一覧を `finished` で送る
    fn finish_rescan(&mut self) {
        self.rescan = None;
        let entries = self.snapshot.values().map(listed).collect();
        let read = self.sink.rescan_and_read(VaultRescanPayload::Finished {
            session: self.session,
            entries,
        });
        self.fill(read);
        self.shared.rescanning.store(false, Ordering::SeqCst);
    }

    /// 今までに届いている知らせを取り出して後で処理するように積み、記録に出てきたパスを返す
    fn drain_touched(&mut self) -> Touched {
        while let Ok(msg) = self.rx.try_recv() {
            self.backlog.push_back(msg);
        }
        let mut touched = Touched::default();
        for msg in &self.backlog {
            if let Msg::Raw(Raw::Changes(list)) = msg {
                for change in list {
                    touched.add(&change.rel);
                }
            }
        }
        self.batch.touched(&mut touched);
        touched
    }

    /// 書き換えが終わった：写しを結果に合わせ、保留を解く
    fn finish(&mut self, keys: Vec<String>, applied: Applied) {
        match applied {
            Applied::Nothing => {}
            Applied::Saved(path, fp) => {
                let mut out = Out::default();
                self.record_fingerprint(&path, fp, &mut out);
                self.emit(out.changes);
                self.batch.ops.extend(out.deferred);
            }
            Applied::App(changes, written) => {
                let written: HashMap<String, Fingerprint> = written
                    .into_iter()
                    .map(|(path, fp)| (path.key(), fp))
                    .collect();
                // 除外する名前は `Operation::app_changes` でも除いてある（ここでは念のため。二度かけても同じ）
                let changes: Vec<VaultChange> =
                    changes.into_iter().filter_map(filter_app_change).collect();
                let mut out = Out::default();
                let mut overtaken = Vec::new();
                for change in &changes {
                    // 名前変更は、写しを新しい基準で上書きする前に、前の基準を控えて比べる
                    let before = match change {
                        VaultChange::Renamed { from, .. } => {
                            self.snapshot.get(&from.key()).cloned()
                        }
                        _ => None,
                    };
                    self.apply_app(change, &written, &mut out);
                    if let (VaultChange::Renamed { to, .. }, Some(before)) = (change, before) {
                        overtaken.extend(self.overtaken_edit(&before, to, &written, &changes));
                    }
                }
                // 欠けていた親の追加と、消えていたフォルダの配下の削除（external）を先に、アプリの変更を後に送る
                self.emit(out.changes);
                self.batch.ops.extend(out.deferred);
                // フォルダの移動：移動先の配下を、この後でディスクと照合する。移動の直前・途中に外部で起きた
                // 追加・削除・書き換えは、移動元のパスで届いた通知からは拾えない（写しに無い子は移せず、移動元は
                // もう無い）ので、`renamed` を送った後に、移動先のパスの `created`・`removed`・`modified`
                // （external）で補う。内容が同じファイルは指紋が一致するので送らない。読めない配下・書き換え中の
                // パスは、ほかの照合と同じく調べ直す
                let moved: Vec<Op> = changes
                    .iter()
                    .filter_map(|change| match change {
                        VaultChange::Renamed {
                            to,
                            kind: EntryKind::Folder,
                            ..
                        } => Some(Op::Tree(to.0.clone())),
                        _ => None,
                    })
                    .collect();
                // 名前変更が追い越した外部の書き換えは、`renamed` の後に、移動先のパスで送る
                self.emit(changes.into_iter().chain(overtaken).collect());
                self.batch.ops.extend(moved);
            }
        }
        let mut busy = lock(&self.shared.busy);
        for k in keys {
            if let Some(count) = busy.get_mut(&k) {
                *count = count.saturating_sub(1);
                if *count == 0 {
                    busy.remove(&k);
                }
            }
        }
    }

    /// アプリの名前変更が追い越した外部の書き換えがあれば、移動先 `to` の `modified`（external）を作る。
    /// [`Worker::apply_app`] が名前変更を写しに当てはめた直後に呼ぶ。`before` は、当てはめる前の写しの項目
    ///
    /// コマンドが渡す基準 `written` は、照合の前に外部が書き換えた内容も含む。これを写しの基準にすると、後で届く
    /// 記録を照合しても違いが見つからない。ここで前の指紋と比べないと、その書き換えはどこからも届かない。
    /// 前の指紋が未計算のノートは、更新日時か大きさが違うか、旧名の記録が照合を待っていれば送る
    /// （未計算のノートに通知が来たときと同じ扱い。[`Worker::check_modified`]）
    fn overtaken_edit(
        &mut self,
        before: &Entry,
        to: &VaultPath,
        written: &HashMap<String, Fingerprint>,
        changes: &[VaultChange],
    ) -> Option<VaultChange> {
        let k = to.key();
        // 移動の後の指紋があるのは、ノートの名前変更だけ。フォルダは、移動先の配下の照合が違いを見つける
        let fp = written.get(&k)?;
        // 更新日時が空の指紋は、移動の後の内容を読めなかった印。ディスクの内容ではないので送らない
        // （ディスクの指紋と一致しないので、移動先の記録の照合が `modified` を送る）
        if fp.modified.is_empty() {
            return None;
        }
        let edited = match &before.fingerprint {
            Some(old) => old != fp,
            None => {
                let from = before.path.key();
                !Meta::same_content(before.meta, meta_from_fingerprint(fp, 0))
                    || self
                        .batch
                        .ops
                        .iter()
                        .any(|op| matches!(op, Op::Path(p) if key(p) == from))
            }
        };
        if !edited {
            return None;
        }
        // 移動の途中の書き換えとして、コマンドがもう知らせている
        if changes
            .iter()
            .any(|c| matches!(c, VaultChange::Modified { path, .. } if path.key() == k))
        {
            return None;
        }
        // 外部が別のファイルで置き換えていれば、作成日時も違う。写しも同じ値にし、後の照合で重ねて送らない
        let created = fs::metadata(self.real_path(&to.0))
            .map_or_else(|_| created_of(before.meta), |m| creation_filetime(&m));
        let entry = self.snapshot.get_mut(&k)?;
        entry.meta = meta_from_fingerprint(fp, created);
        Some(VaultChange::Modified {
            path: to.clone(),
            fingerprint: fp.clone(),
            origin: ChangeOrigin::External,
            created: filetime_text(created),
        })
    }

    /// 自分が書いたファイルの指紋を写しに記録する（この指紋と一致する通知は無視される）。
    /// 写しに入れるとき、親が写しから欠けていれば戻す（`out` に親の追加が入る）
    fn record_fingerprint(&mut self, path: &VaultPath, fp: Fingerprint, out: &mut Out) {
        if is_excluded_rel(&path.0) {
            return;
        }
        let k = path.key();
        if let Some(entry) = self.snapshot.get_mut(&k) {
            // 置き換えの保存（`ReplaceFileW`）は作成日時を保つので、写しの作成日時を引き継ぐ
            entry.meta = meta_from_fingerprint(&fp, created_of(entry.meta));
            entry.fingerprint = Some(fp);
            let rel = entry.path.0.clone();
            self.ensure_ancestors(&rel, out);
            return;
        }
        if !self.installed {
            // 写しはまだ無い。初回の走査の結果に入っている
            return;
        }
        // 新しく作ったファイル（`expected: null` の保存）：通知せずに写しに加える
        let (entry, found_meta) = match self.probe(&path.0) {
            Ok(Some(found)) => (found.entry, found.meta),
            _ => {
                let name = path.0.rsplit('/').next().unwrap_or_default().to_string();
                (file_entry(path.0.clone(), &name), None)
            }
        };
        let rel = entry.path.0.clone();
        let meta = meta_from_fingerprint(&fp, created_of(found_meta));
        self.insert(entry, meta, Some(fp));
        self.ensure_ancestors(&rel, out);
    }

    /// アプリが項目 `path` を作った（そこへ動かした）ときに、写しの `path` の配下に残っている項目を消し、`removed`
    /// （external）を `out` に入れる。アプリは上書きしないので、操作の前に `path` には何も無かった。残っているのは、
    /// 外部で消えて、まだ照合していないフォルダの配下である。
    ///
    /// `path` そのものの `removed` は送らない。この後に送るアプリの変更が置き換える。画面のタブがもう `path` に
    /// 付け替わっていると、`removed` をそのタブのノートの消失として受け取るからでもある
    fn remove_leftovers(&mut self, path: &VaultPath, out: &mut Out) {
        let k = path.key();
        let prefix = format!("{k}/");
        let mut keys: Vec<String> = self
            .snapshot
            .keys()
            .filter(|key| key.starts_with(&prefix))
            .cloned()
            .collect();
        // 親が先（親といっしょに消えたものは送らない）
        keys.sort();
        for child in keys {
            if let Some(entry) = self.snapshot.get(&child).cloned() {
                self.remove_tree(&child);
                out.push(removed(entry.path, entry.kind));
            }
        }
        // 前のフォルダの配下の調べ直しも要らない
        self.forget_pending_under(&k);
    }

    /// アプリのコマンドによる変更を写しに当てはめる。ディスクの今の内容は基準にしない（アプリが書いた時点の
    /// 指紋 `written` を基準にする。保留していた通知はこれと比べる）
    fn apply_app(
        &mut self,
        change: &VaultChange,
        written: &HashMap<String, Fingerprint>,
        out: &mut Out,
    ) {
        match change {
            VaultChange::Created { path, kind, .. } => {
                self.remove_leftovers(path, out);
                // 綴りだけは実体に揃える（無ければ知らされたまま。後の通知で削除を送れるよう写しに入れる）
                let (path, found_meta) = match self.probe(&path.0) {
                    Ok(Some(found)) if found.entry.kind == *kind => (found.entry.path, found.meta),
                    _ => (path.clone(), None),
                };
                let fp = written.get(&path.key()).cloned();
                // 書いた指紋があればそれを基準にし、作成日時は今調べた値。無ければ基準を持たない（今の内容を
                // 基準にすると、書いた後の外部の書き換えを索引の読んだ指紋で埋めて見落とす。次の照合で埋まる）
                let meta = fp
                    .as_ref()
                    .and_then(|fp| meta_from_fingerprint(fp, created_of(found_meta)));
                self.insert(FileEntry::untimed(path, *kind), meta, fp);
            }
            VaultChange::Modified {
                path,
                fingerprint,
                origin,
                ..
            } => {
                // 外部の書き換えとして知らせる指紋は、画面に送る内容そのもの。これを照合の基準にする
                // （`written` はアプリが書いた内容で、タブの保存の基準と同じ考え方。基準を分けないと、
                // 保留していた同じ書き換えの通知をもう一度 `modified` で送ってしまう）
                let fp = match origin {
                    ChangeOrigin::External => fingerprint.clone(),
                    ChangeOrigin::App => written
                        .get(&path.key())
                        .cloned()
                        .unwrap_or_else(|| fingerprint.clone()),
                };
                self.record_fingerprint(path, fp, out);
            }
            VaultChange::Removed { path, .. } => {
                self.remove_tree(&path.key());
            }
            VaultChange::Renamed { from, to, kind, .. } => {
                // フォルダの移動先の配下は、この後の照合（[`Worker::finish`] が積む `Tree`）が比べる。ここで消すと、
                // 動かした項目と同じパスの `removed` を送り、画面がもう付け替えたタブを消失として扱う
                if *kind != EntryKind::Folder {
                    self.remove_leftovers(to, out);
                }
                self.move_tree(from, to);
                if let Some(entry) = self.snapshot.get_mut(&to.key()) {
                    entry.kind = *kind;
                    if let Some(fp) = written.get(&to.key()) {
                        entry.meta = meta_from_fingerprint(fp, created_of(entry.meta));
                        entry.fingerprint = Some(fp.clone());
                    }
                }
            }
        }
    }
}

// ───────────── 記録の解釈 ─────────────

/// `FILE_NOTIFY_INFORMATION` の並び（`ReadDirectoryChangesW` が書いたバイト列）を解釈する。
/// 名前は Vault からの相対パスで、区切りを `/` にする。UTF-16 として不正な名前は飛ばす
pub(crate) fn parse_notify(bytes: &[u8]) -> Vec<RawChange> {
    fn u32_at(bytes: &[u8], at: usize) -> Option<u32> {
        let slice = bytes.get(at..at.checked_add(4)?)?;
        Some(u32::from_ne_bytes(slice.try_into().ok()?))
    }
    let mut out = Vec::new();
    let mut offset = 0usize;
    while let (Some(next), Some(action), Some(name_len)) = (
        u32_at(bytes, offset),
        u32_at(bytes, offset + 4),
        u32_at(bytes, offset + 8),
    ) {
        let start = offset + 12;
        if let Some(name) = bytes.get(start..start + name_len as usize) {
            let units: Vec<u16> = name
                .as_chunks::<2>()
                .0
                .iter()
                .map(|c| u16::from_ne_bytes(*c))
                .collect();
            let action = match action {
                1 => Some(Action::Added),
                2 => Some(Action::Removed),
                3 => Some(Action::Modified),
                4 => Some(Action::RenamedOld),
                5 => Some(Action::RenamedNew),
                _ => None,
            };
            if let (Ok(rel), Some(action)) = (String::from_utf16(&units), action) {
                out.push(RawChange {
                    action,
                    rel: rel.replace('\\', "/"),
                });
            }
        }
        if next == 0 {
            break;
        }
        offset += next as usize;
    }
    out
}

// ───────────── 読み取り（ReadDirectoryChangesW） ─────────────

#[cfg(windows)]
pub(crate) mod backend {
    use std::fs::{File, OpenOptions};
    use std::io;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc::Sender;
    use std::sync::{Arc, Mutex};
    use std::thread::JoinHandle;
    use std::time::{Duration, Instant};

    use windows_sys::Win32::Foundation::{ERROR_NOTIFY_ENUM_DIR, ERROR_OPERATION_ABORTED, HANDLE};
    use windows_sys::Win32::Storage::FileSystem::{
        ReadDirectoryChangesW, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OVERLAPPED,
        FILE_LIST_DIRECTORY, FILE_NOTIFY_CHANGE_DIR_NAME, FILE_NOTIFY_CHANGE_FILE_NAME,
        FILE_NOTIFY_CHANGE_LAST_WRITE, FILE_NOTIFY_CHANGE_SIZE, FILE_SHARE_DELETE, FILE_SHARE_READ,
        FILE_SHARE_WRITE,
    };
    use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};

    use super::{backoff, lock, parse_notify, Msg, Options, Raw};

    /// 知らせてもらう変更（名前・大きさ・更新日時）
    const FILTER: u32 = FILE_NOTIFY_CHANGE_FILE_NAME
        | FILE_NOTIFY_CHANGE_DIR_NAME
        | FILE_NOTIFY_CHANGE_SIZE
        | FILE_NOTIFY_CHANGE_LAST_WRITE;

    /// 続けて失敗したら開き直す回数
    const MAX_FAILURES: u32 = 3;

    /// 今の読み取りのハンドル（停止のときに取り消すため。閉じた後に別のハンドルを取り消さないよう Arc で持つ）
    type Current = Arc<Mutex<Option<Arc<File>>>>;

    /// 読み取りのスレッド。落とすと止まる（スレッドが終わるまで待つ）
    pub struct Backend {
        current: Current,
        stop: Arc<AtomicBool>,
        thread: Option<JoinHandle<()>>,
    }

    impl Backend {
        /// Vault の最上位を開き、最初の読み取りを出してからスレッドを始める。開けない・読み取りを出せない
        /// ときは「エラー」を送り、スレッドが開き直しを続ける（そのときも Ok を返す）
        pub fn start(root: &Path, tx: Sender<Msg>, options: Options) -> io::Result<Backend> {
            let current: Current = Arc::default();
            // ここで出した読み取りから後の変更が記録される（初回の走査より先に監視を始める）
            let first = match Reader::open(root, &options) {
                Ok(reader) => {
                    *lock(&current) = Some(Arc::clone(&reader.file));
                    Some(reader)
                }
                Err(err) => {
                    let _ = tx.send(Msg::Raw(Raw::Error(format!(
                        "監視を始められない（開き直しを続ける）: {err}"
                    ))));
                    None
                }
            };
            let stop = Arc::new(AtomicBool::new(false));
            let flag = Arc::clone(&stop);
            let slot = Arc::clone(&current);
            let root = root.to_path_buf();
            let thread = std::thread::Builder::new()
                .name("earlymd-watch-read".into())
                .spawn(move || run(first, &root, &tx, &flag, &slot, &options))?;
            Ok(Backend {
                current,
                stop,
                thread: Some(thread),
            })
        }
    }

    impl Drop for Backend {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            if let Some(thread) = self.thread.take() {
                // 読み取り待ちを取り消す。取り消しと次の読み取りがすれ違うことがあるので、終わるまで繰り返す
                while !thread.is_finished() {
                    if let Some(file) = lock(&self.current).clone() {
                        // SAFETY: Arc で持っているので、ハンドルは有効
                        unsafe { CancelIoEx(file.as_raw_handle() as HANDLE, std::ptr::null()) };
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
                let _ = thread.join();
            }
        }
    }

    /// 読み取りの状態。バッファと OVERLAPPED は読み取りの間、カーネルが書き込むので動かさない（ヒープに置く）
    struct Reader {
        file: Arc<File>,
        /// DWORD 境界に揃えるため u32 で持つ
        buf: Vec<u32>,
        ov: Box<OVERLAPPED>,
        /// 読み取りを出していて、まだ終わりを受け取っていない
        pending: bool,
        /// 続けて失敗した回数
        failures: u32,
        /// 配下ごと監視するか
        subtree: bool,
        #[cfg(test)]
        fail_issues: Option<Arc<std::sync::atomic::AtomicU32>>,
    }

    // SAFETY: OVERLAPPED が生ポインタ（HANDLE）を含むため自動では Send にならない。Reader は読み取りの
    // スレッドだけが使い、hEvent は使わない（null）。ほかのスレッドは File の Arc から CancelIoEx を呼ぶだけ
    unsafe impl Send for Reader {}

    impl Reader {
        /// フォルダを開いて最初の読み取りを出す
        fn open(root: &Path, options: &Options) -> io::Result<Reader> {
            let file = Arc::new(
                OpenOptions::new()
                    .access_mode(FILE_LIST_DIRECTORY)
                    .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
                    .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED)
                    .open(root)?,
            );
            let words = (options.buffer_bytes as usize).div_ceil(4).max(4);
            let mut reader = Reader {
                file,
                buf: vec![0; words],
                ov: Box::default(),
                pending: false,
                failures: 0,
                subtree: options.subtree,
                #[cfg(test)]
                fail_issues: options.fail_issues.clone(),
            };
            reader.issue()?;
            Ok(reader)
        }

        fn handle(&self) -> HANDLE {
            self.file.as_raw_handle() as HANDLE
        }

        /// 配下ごとの読み取りを出す（非同期）
        fn issue(&mut self) -> io::Result<()> {
            #[cfg(test)]
            if let Some(count) = &self.fail_issues {
                let take =
                    count.try_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1));
                if take.is_ok() {
                    return Err(io::Error::other("テストで読み取りに失敗させた"));
                }
            }
            *self.ov = OVERLAPPED::default();
            let len = u32::try_from(self.buf.len() * 4).unwrap_or(!3);
            // SAFETY: buf と ov はヒープにあり、読み取りが終わるまで（wait か Drop で終わりを受け取るまで）
            // 解放も移動もしない
            let ok = unsafe {
                ReadDirectoryChangesW(
                    self.handle(),
                    self.buf.as_mut_ptr().cast(),
                    len,
                    i32::from(self.subtree),
                    FILTER,
                    std::ptr::null_mut(),
                    &mut *self.ov,
                    None,
                )
            };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            self.pending = true;
            Ok(())
        }

        /// 読み取りの終わりを待ち、書かれたバイト数を返す
        fn wait(&mut self) -> io::Result<usize> {
            let mut n = 0u32;
            // SAFETY: ov は issue で渡したもの
            let ok = unsafe { GetOverlappedResult(self.handle(), &*self.ov, &mut n, 1) };
            self.pending = false;
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(n as usize)
        }

        /// バッファの先頭 n バイトの写し
        fn bytes(&self, n: usize) -> Vec<u8> {
            self.buf
                .iter()
                .flat_map(|w| w.to_ne_bytes())
                .take(n)
                .collect()
        }
    }

    impl Drop for Reader {
        fn drop(&mut self) {
            if self.pending {
                // カーネルがバッファに書き込み終えるまで解放しない
                // SAFETY: ハンドルと ov は有効
                unsafe { CancelIoEx(self.handle(), &*self.ov) };
                let _ = self.wait();
            }
        }
    }

    /// 1 回の読み取りの結果
    enum Step {
        /// 続ける
        Continue,
        /// この読み取りでは続けられない（開き直す）
        Broken(String),
        /// 止める（停止を頼まれた・処理役がいない）
        Stop,
    }

    /// 読み取りを続ける。続けられなくなったら、間隔を延ばしながら開き直す
    fn run(
        mut reader: Option<Reader>,
        root: &Path,
        tx: &Sender<Msg>,
        stop: &AtomicBool,
        current: &Current,
        options: &Options,
    ) {
        let send = |raw: Raw| tx.send(Msg::Raw(raw)).is_ok();
        let mut attempts = 0u32;
        loop {
            if stop.load(Ordering::SeqCst) {
                return;
            }
            let Some(active) = reader.as_mut() else {
                attempts += 1;
                if !sleep_unless_stopped(backoff(options.restart_delay, attempts), stop) {
                    return;
                }
                match Reader::open(root, options) {
                    Ok(opened) => {
                        *lock(current) = Some(Arc::clone(&opened.file));
                        reader = Some(opened);
                        attempts = 0;
                        // 止まっていた間の変更を拾うため、走査し直してもらう
                        if !send(Raw::Error("監視を再開した".into())) {
                            return;
                        }
                    }
                    Err(err) => eprintln!("監視を開き直せなかった（続ける）: {err}"),
                }
                continue;
            };
            match step(active, &send, stop, options) {
                Step::Continue => {}
                Step::Stop => return,
                Step::Broken(message) => {
                    *lock(current) = None;
                    // Drop で未完了の読み取りを取り消し、終わるまで待ってから閉じる
                    reader = None;
                    if !send(Raw::Error(format!(
                        "監視を続けられない（開き直す）: {message}"
                    ))) {
                        return;
                    }
                }
            }
        }
    }

    /// 読み取りを 1 回受け取り、次の読み取りを出してから、受け取った分を送る
    fn step(
        reader: &mut Reader,
        send: &impl Fn(Raw) -> bool,
        stop: &AtomicBool,
        options: &Options,
    ) -> Step {
        let result = reader.wait();
        if stop.load(Ordering::SeqCst) {
            return Step::Stop;
        }
        let mut received = None;
        match result {
            // 成功なのに 0 バイト：記録があふれて捨てられた
            Ok(0) => {
                if !send(Raw::Overflow) {
                    return Step::Stop;
                }
            }
            Ok(n) => received = Some(reader.bytes(n)),
            Err(err) if err.raw_os_error() == Some(ERROR_NOTIFY_ENUM_DIR as i32) => {
                if !send(Raw::Overflow) {
                    return Step::Stop;
                }
            }
            // 停止以外の取り消し：読み取りを出し直す
            Err(err) if err.raw_os_error() == Some(ERROR_OPERATION_ABORTED as i32) => {}
            Err(err) => {
                reader.failures += 1;
                if reader.failures >= MAX_FAILURES {
                    return Step::Broken(err.to_string());
                }
                if !send(Raw::Error(err.to_string())) {
                    return Step::Stop;
                }
            }
        }
        // 次の読み取りをすぐに出してから、受け取った分を解釈する（その間の変更も記録されるように）
        if let Err(err) = reader.issue() {
            return Step::Broken(err.to_string());
        }
        if let Some(bytes) = received {
            reader.failures = 0;
            let changes = parse_notify(&bytes);
            if !changes.is_empty() && !send(Raw::Changes(changes)) {
                return Step::Stop;
            }
        }
        if !options.read_delay.is_zero() {
            std::thread::sleep(options.read_delay);
        }
        Step::Continue
    }

    /// 停止を頼まれない限り `delay` 待つ（頼まれたら false）
    fn sleep_unless_stopped(delay: Duration, stop: &AtomicBool) -> bool {
        let until = Instant::now() + delay;
        while Instant::now() < until {
            if stop.load(Ordering::SeqCst) {
                return false;
            }
            std::thread::sleep(Duration::from_millis(10).min(until - Instant::now()));
        }
        !stop.load(Ordering::SeqCst)
    }
}

#[cfg(not(windows))]
pub(crate) mod backend {
    //! Windows 以外は開発時のコンパイル用。監視はしない
    use std::io;
    use std::path::Path;
    use std::sync::mpsc::Sender;

    use super::{Msg, Options};

    pub struct Backend;

    impl Backend {
        pub fn start(_root: &Path, _tx: Sender<Msg>, _options: Options) -> io::Result<Backend> {
            Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "監視は Windows だけで動く",
            ))
        }
    }
}

#[cfg(test)]
mod tests;
