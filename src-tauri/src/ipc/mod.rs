//! 画面（TypeScript）とネイティブ（Rust）の間の IPC 契約（実装計画 T02、設計書 7 章）
//!
//! - `types`：共通の型
//! - `commands`：コマンドの引数・戻り値と、コマンド名の一覧 `COMMANDS`
//! - `events`：イベントの名前と内容
//! - `error`：コマンドのエラー
//!
//! TypeScript の型（`src/lib/ipc/generated/contract.ts`）はここから生成する（`typegen`）。
//! 説明は `docs/contracts/ipc.md`。

// 型は後続のタスク（A・B・C）がコマンドを実装するときに使う。それまでは未使用になる
#![allow(dead_code)]

pub mod commands;
pub mod error;
pub mod events;
pub mod file_mode;
pub mod types;

#[cfg(test)]
pub(crate) mod typegen;

// 後続タスク（C2 の権限、A・B・C のコマンド）が使う
#[allow(unused_imports)]
pub use commands::COMMANDS;
#[allow(unused_imports)]
pub use error::IpcError;
#[allow(unused_imports)]
pub use events::EVENTS;
