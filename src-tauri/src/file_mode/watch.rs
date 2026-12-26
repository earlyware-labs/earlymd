//! ファイルモードの監視（設計書 12.6.7）
//!
//! 開いたファイルの親フォルダごとに 1 つ、そのフォルダの直下だけを `ReadDirectoryChangesW` で監視する
//! （Vault の監視の読み取りの部分 `watcher::backend` を、配下を見ない設定で使う）。フォルダの中のほかのファイルは読まない。
//! 記録は 200 ミリ秒まとめ、名前の一覧（あふれ・エラーなら「全部」）を `notify` に渡す。登録したファイルの
//! 調べ直しとイベントの送り出しは、呼び出し側（`FileMode`）が行う。

use std::collections::HashSet;
use std::path::Path;
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::watcher::{backend::Backend, Msg, Options, Raw};

/// まとめる時間（設計書 8.5 と同じ）
const DEBOUNCE: Duration = Duration::from_millis(200);

/// 変わったかもしれない名前（小文字のキー）。None は「全部調べ直す」（あふれ・エラー・再開）
pub type Notify = Arc<dyn Fn(Option<HashSet<String>>) + Send + Sync>;

/// 1 つのフォルダの監視。落とすと止まる
pub struct FolderWatch {
    backend: Option<Backend>,
    tx: Sender<Msg>,
    worker: Option<JoinHandle<()>>,
}

impl FolderWatch {
    /// `folder`（実体のパス）の直下の監視を始める
    pub fn start(folder: &Path, notify: Notify) -> std::io::Result<FolderWatch> {
        let (tx, rx) = mpsc::channel::<Msg>();
        let options = Options {
            subtree: false,
            ..Options::default()
        };
        let backend = Backend::start(folder, tx.clone(), options)?;
        let worker = std::thread::Builder::new()
            .name("earlymd-file-watch".into())
            .spawn(move || {
                let mut names: HashSet<String> = HashSet::new();
                let mut all = false;
                let mut deadline: Option<Instant> = None;
                loop {
                    let msg = match deadline {
                        Some(at) => {
                            let wait = at.saturating_duration_since(Instant::now());
                            match rx.recv_timeout(wait) {
                                Ok(m) => Some(m),
                                Err(RecvTimeoutError::Timeout) => None,
                                Err(RecvTimeoutError::Disconnected) => break,
                            }
                        }
                        None => match rx.recv() {
                            Ok(m) => Some(m),
                            Err(_) => break,
                        },
                    };
                    match msg {
                        Some(Msg::Stop) => break,
                        Some(Msg::Raw(raw)) => {
                            match raw {
                                Raw::Changes(list) => {
                                    for c in list {
                                        // 直下だけを見ているので名前そのもの（念のため最後の要素を使う）
                                        let name = c.rel.rsplit('/').next().unwrap_or(&c.rel);
                                        names.insert(super::check::path_key(name));
                                    }
                                }
                                Raw::Overflow | Raw::Error(_) => all = true,
                            }
                            deadline.get_or_insert_with(|| Instant::now() + DEBOUNCE);
                        }
                        Some(_) => {}
                        None => {
                            deadline = None;
                            let batch = std::mem::take(&mut names);
                            notify(if std::mem::take(&mut all) {
                                None
                            } else {
                                Some(batch)
                            });
                        }
                    }
                }
            })?;
        Ok(FolderWatch {
            backend: Some(backend),
            tx,
            worker: Some(worker),
        })
    }
}

impl Drop for FolderWatch {
    fn drop(&mut self) {
        // 先に読み取りを止めてから処理役を止める
        drop(self.backend.take());
        let _ = self.tx.send(Msg::Stop);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}
