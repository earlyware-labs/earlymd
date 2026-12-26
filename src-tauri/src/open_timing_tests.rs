//! Vault を開く時間の計測（O2。`open_vault` と同じ手順を、画面を使わずに行う）
//!
//! `open_vault` が戻るまで（＝画面が編集できるようになるまで）の時間と、索引ができる（`index-ready`）までの
//! 時間を測る。ふだんの `cargo test` では動かない（`#[ignore]`）。動かすときは、`src-tauri` で
//!
//! ```text
//! EARLYMD_TIMING_VAULT=<Vault のフォルダ> EARLYMD_TIMING_REPEAT=5 \
//!   cargo test --release open_timing -- --ignored --nocapture --test-threads=1
//! ```
//!
//! 最後に `O2-TIMING {"opened":[…],"ready":[…],"search":{…}}`（ミリ秒）を出す。Vault の中身は読むだけで、書き換えない。
//!
//! `search` は、索引ができた後に、Q4 の検索の 5 つの語（Q4 の性能試験と同じ）を `search` コマンドの本体
//! （`Indexes::search`。未保存のノートなし・件数の上限は既定）で 1 回ずつ検索した時間（R1b で追加）。
//! 語ごとに、繰り返しの回数だけ値が並ぶ。画面の描画は含まない。

use std::sync::mpsc;
use std::time::{Duration, Instant};

use crate::index::sync::IndexedSink;
use crate::index::{IndexSink, Indexes};
use crate::ipc::commands::SearchArgs;
use crate::ipc::events::{IndexReadyPayload, VaultChangedPayload, VaultRescanPayload};
use crate::vault::CurrentVault;
use crate::watcher::{EventSink, Watchers};

/// 画面の代わり（何もしない）
struct Quiet;

impl EventSink for Quiet {
    fn changed(&self, _payload: VaultChangedPayload) {}
    fn rescan(&self, _payload: VaultRescanPayload) {}
}

/// Q4 の検索の語（Q4 の性能試験の「検索」と同じ）
const SEARCH_QUERIES: [&str; 5] = [
    "会議",
    "議事録 alpha rust",
    "ａｌｐｈａ",
    "ｶﾀｶﾅ",
    "存在しない語ZYXWV",
];

/// `index-ready` を知らせる
struct Ready(mpsc::Sender<IndexReadyPayload>);

impl IndexSink for Ready {
    fn ready(&self, payload: IndexReadyPayload) {
        let _ = self.0.send(payload);
    }
}

#[test]
#[ignore = "計測用（EARLYMD_TIMING_VAULT）"]
fn open_timing() {
    let path =
        std::env::var("EARLYMD_TIMING_VAULT").expect("EARLYMD_TIMING_VAULT に Vault を指定する");
    let repeat: usize = std::env::var("EARLYMD_TIMING_REPEAT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(5);
    let mut opened = Vec::new();
    let mut ready = Vec::new();
    let mut search: Vec<Vec<u128>> = vec![Vec::new(); SEARCH_QUERIES.len()];
    for i in 0..repeat {
        let indexes = Indexes::default();
        let sink: Box<dyn EventSink> = Box::new(IndexedSink::new(Box::new(Quiet), indexes.clone()));
        let current = CurrentVault::default();
        let watchers = Watchers::default();
        let (tx, rx) = mpsc::channel();
        let t0 = Instant::now();
        let scanned = crate::vault::open_and_scan_with(&path, Some(sink)).unwrap();
        let result = crate::vault::install_linked(
            scanned,
            &current,
            &watchers,
            &indexes,
            Box::new(Ready(tx)),
        );
        let t_open = t0.elapsed();
        let payload = rx.recv_timeout(Duration::from_secs(900)).unwrap();
        let t_ready = t0.elapsed();
        println!(
            "{} 回目：一覧 {} 件、戻るまで {} ms、索引 {} ms（ノート {} 件）",
            i + 1,
            result.entries.len(),
            t_open.as_millis(),
            t_ready.as_millis(),
            payload.note_count
        );
        opened.push(t_open.as_millis());
        ready.push(t_ready.as_millis());
        let vault = current.get().unwrap();
        for (q, times) in SEARCH_QUERIES.iter().zip(search.iter_mut()) {
            let t = Instant::now();
            let found = indexes
                .search(
                    &vault,
                    SearchArgs {
                        query: (*q).to_string(),
                        unsaved: Vec::new(),
                        max_notes: None,
                    },
                )
                .unwrap();
            let ms = t.elapsed().as_millis();
            println!("  検索「{q}」：{} 件、{ms} ms", found.notes.len());
            times.push(ms);
        }
        // 監視を止める
        watchers.switch(None, &[]);
    }
    let search_json: Vec<String> = SEARCH_QUERIES
        .iter()
        .zip(search.iter())
        .map(|(q, times)| format!("\"{q}\":{times:?}"))
        .collect();
    println!(
        "O2-TIMING {{\"opened\":{opened:?},\"ready\":{ready:?},\"search\":{{{}}}}}",
        search_json.join(",")
    );
}
