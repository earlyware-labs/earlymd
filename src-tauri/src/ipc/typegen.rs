//! Rust の型から TypeScript の型を生成する（テストのときだけコンパイルする）
//!
//! - `generated_ts_is_up_to_date`：生成した内容とリポジトリの `src/lib/ipc/generated/contract.ts` が
//!   一致することを確かめる（`npm run verify` で走る）。
//! - `write_contract_ts`（`#[ignore]`）：ファイルを書き直す。`npm run gen:ipc` から実行する。

use std::path::PathBuf;

use ts_rs::{Config, TS};

use super::commands::*;
use super::error::*;
use super::events::*;
use super::file_mode::*;
use super::types::*;

/// コマンド 1 つの型の情報（`commands::command_specs` が作る）
pub(crate) struct CommandSpec {
    pub name: &'static str,
    pub doc: &'static str,
    pub args: String,
    pub ok: String,
    pub task: &'static str,
}

/// 生成先（リポジトリ直下からの相対パス）
const OUTPUT: &str = "src/lib/ipc/generated/contract.ts";

fn output_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join(OUTPUT)
}

/// 型の宣言を `export` 付きで返す
fn decl<T: TS>(cfg: &Config) -> String {
    let mut out = String::new();
    if let Some(docs) = T::docs() {
        out.push_str(&docs);
    }
    out.push_str("export ");
    out.push_str(&T::decl(cfg));
    out.push('\n');
    out
}

/// ドキュメントコメントを JSDoc にする
fn jsdoc(text: &str, indent: &str) -> String {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if lines.is_empty() {
        return String::new();
    }
    let mut out = format!("{indent}/**\n");
    for line in lines {
        out.push_str(&format!("{indent} * {line}\n"));
    }
    out.push_str(&format!("{indent} */\n"));
    out
}

/// 生成する TypeScript の全文
pub(crate) fn generate() -> String {
    let cfg = Config::new();
    let mut out = String::from(
        "// このファイルは自動生成したもの。手で書き換えない。\n\
         // 生成元：src-tauri/src/ipc/（Rust の型が正）。更新：リポジトリ直下で `npm run gen:ipc`\n\
         // 説明：docs/contracts/ipc.md\n\n",
    );

    out.push_str("// ───── 共通の型 ─────\n\n");
    for d in [
        decl::<VaultPath>(&cfg),
        decl::<Fingerprint>(&cfg),
        decl::<EntryKind>(&cfg),
        decl::<FileEntry>(&cfg),
        decl::<VaultInfo>(&cfg),
        decl::<LeftoverKind>(&cfg),
        decl::<LeftoverFile>(&cfg),
        decl::<RestoredNote>(&cfg),
        decl::<EolCounts>(&cfg),
        decl::<ReadOnlyReason>(&cfg),
        decl::<UnsavedNote>(&cfg),
        decl::<OpenNote>(&cfg),
        decl::<LineRef>(&cfg),
        decl::<LinkKind>(&cfg),
    ] {
        out.push_str(&d);
        out.push('\n');
    }

    out.push_str("// ───── エラー ─────\n\n");
    for d in [decl::<PathViolation>(&cfg), decl::<IpcError>(&cfg)] {
        out.push_str(&d);
        out.push('\n');
    }

    out.push_str("// ───── コマンドの引数と戻り値 ─────\n\n");
    for d in [
        decl::<OpenVaultArgs>(&cfg),
        decl::<OpenVaultResult>(&cfg),
        decl::<PathArgs>(&cfg),
        decl::<NoteContent>(&cfg),
        decl::<SaveNoteArgs>(&cfg),
        decl::<SaveOutcome>(&cfg),
        decl::<RenameEntryArgs>(&cfg),
        decl::<MovedNote>(&cfg),
        decl::<RenameResult>(&cfg),
        decl::<UpdateLinksArgs>(&cfg),
        decl::<LinkEdit>(&cfg),
        decl::<OpenNoteEdits>(&cfg),
        decl::<LinkUpdateSkipReason>(&cfg),
        decl::<LinkUpdateIssue>(&cfg),
        decl::<LinkUpdateConflictCopy>(&cfg),
        decl::<LinkUpdateReport>(&cfg),
        decl::<PreviewRenameArgs>(&cfg),
        decl::<LinkSource>(&cfg),
        decl::<RenamePreview>(&cfg),
        decl::<TrashBlockReason>(&cfg),
        decl::<TrashOutcome>(&cfg),
        decl::<SaveAttachmentArgs>(&cfg),
        decl::<OpenAttachmentOutcome>(&cfg),
        decl::<OpenExternalArgs>(&cfg),
        decl::<SearchArgs>(&cfg),
        decl::<SearchLineMatch>(&cfg),
        decl::<SearchNoteHit>(&cfg),
        decl::<SearchResult>(&cfg),
        decl::<TagEntry>(&cfg),
        decl::<ResolveLinkArgs>(&cfg),
        decl::<LinkResolution>(&cfg),
        decl::<NoteName>(&cfg),
        decl::<Layout>(&cfg),
        decl::<Settings>(&cfg),
        decl::<ConfigProblem>(&cfg),
        decl::<ConfigNotice>(&cfg),
        decl::<SettingsLoad>(&cfg),
        decl::<SetSettingsArgs>(&cfg),
        decl::<FileSortOrder>(&cfg),
        decl::<TagSortOrder>(&cfg),
        decl::<VaultState>(&cfg),
        decl::<SetVaultStateArgs>(&cfg),
    ] {
        out.push_str(&d);
        out.push('\n');
    }

    out.push_str("// ───── ファイルモード（1.8） ─────\n\n");
    for d in [
        decl::<FilePath>(&cfg),
        decl::<FilePathArgs>(&cfg),
        decl::<FileContent>(&cfg),
        decl::<SaveFileArgs>(&cfg),
        decl::<SaveFileOutcome>(&cfg),
        decl::<PickFileSavePathArgs>(&cfg),
        decl::<PickFromArgs>(&cfg),
        decl::<OpenProblemReason>(&cfg),
        decl::<OpenProblem>(&cfg),
        decl::<PickFilesOutcome>(&cfg),
        decl::<CreateNewFileOutcome>(&cfg),
        decl::<SaveFileAttachmentArgs>(&cfg),
        decl::<SavedFileAttachment>(&cfg),
        decl::<FileLinkArgs>(&cfg),
        decl::<LinkUnsupportedReason>(&cfg),
        decl::<FileLinkOutcome>(&cfg),
        decl::<FileImageResolution>(&cfg),
        decl::<WindowRequestOutcome>(&cfg),
        decl::<FileWindowRequest>(&cfg),
        decl::<FileWindowRequests>(&cfg),
        decl::<VaultWindowRequest>(&cfg),
        decl::<ReportVaultWindowRequestArgs>(&cfg),
        decl::<HandOverStarted>(&cfg),
        decl::<FocusIfOpenArgs>(&cfg),
        decl::<FileModeLayout>(&cfg),
        decl::<FileModeState>(&cfg),
        decl::<SetFileModeStateArgs>(&cfg),
    ] {
        out.push_str(&d);
        out.push('\n');
    }

    out.push_str("// ───── イベントの内容 ─────\n\n");
    for d in [
        decl::<ChangeOrigin>(&cfg),
        decl::<VaultChange>(&cfg),
        decl::<VaultChangedPayload>(&cfg),
        decl::<IndexReadyPayload>(&cfg),
        decl::<RescanReason>(&cfg),
        decl::<VaultRescanPayload>(&cfg),
        decl::<WindowRequestsPayload>(&cfg),
        decl::<FileChange>(&cfg),
        decl::<FileChangedPayload>(&cfg),
        decl::<FileVaultMembershipPayload>(&cfg),
    ] {
        out.push_str(&d);
        out.push('\n');
    }

    // コマンドの一覧と、名前から型への対応
    let specs = command_specs(&cfg);
    out.push_str("// ───── コマンドの一覧 ─────\n\n");
    out.push_str("/** 画面から呼べるコマンドの名前（Rust の `ipc::COMMANDS` と同じ順） */\n");
    out.push_str("export const COMMAND_NAMES = [\n");
    for s in &specs {
        out.push_str(&format!("  \"{}\",\n", s.name));
    }
    out.push_str("] as const;\n\n");
    out.push_str("export type CommandName = (typeof COMMAND_NAMES)[number];\n\n");
    out.push_str(
        "/** コマンドごとの引数（`args`。無ければ null）と戻り値（`result`） */\n\
         export interface CommandSignatures {\n",
    );
    for s in &specs {
        let doc = format!("{}実装：{}", s.doc, s.task);
        out.push_str(&jsdoc(&doc, "  "));
        out.push_str(&format!(
            "  {}: {{ args: {}; result: {} }};\n",
            s.name, s.args, s.ok
        ));
    }
    out.push_str("}\n\n");

    // イベント
    let events: [(&str, String); 6] = [
        (VAULT_CHANGED, VaultChangedPayload::name(&cfg)),
        (INDEX_READY, IndexReadyPayload::name(&cfg)),
        (VAULT_RESCAN, VaultRescanPayload::name(&cfg)),
        (WINDOW_REQUESTS, WindowRequestsPayload::name(&cfg)),
        (FILE_CHANGED, FileChangedPayload::name(&cfg)),
        (
            FILE_VAULT_MEMBERSHIP,
            FileVaultMembershipPayload::name(&cfg),
        ),
    ];
    out.push_str("// ───── イベントの一覧 ─────\n\n");
    out.push_str("/** Rust から画面へのイベントの名前（Rust の `ipc::EVENTS` と同じ順） */\n");
    out.push_str("export const EVENT_NAMES = [\n");
    for (name, _) in &events {
        out.push_str(&format!("  \"{name}\",\n"));
    }
    out.push_str("] as const;\n\n");
    out.push_str("export type EventName = (typeof EVENT_NAMES)[number];\n\n");
    out.push_str("/** イベントごとの内容の型 */\nexport interface EventPayloads {\n");
    for (name, ty) in &events {
        out.push_str(&format!("  \"{name}\": {ty};\n"));
    }
    out.push_str("}\n");
    out
}

/// 改行コードの違い（Git の設定による変換）を無視して比べる
fn normalize(s: &str) -> String {
    s.replace("\r\n", "\n")
}

#[test]
fn generated_ts_is_up_to_date() {
    let path = output_path();
    let current = std::fs::read_to_string(&path).unwrap_or_else(|e| {
        panic!(
            "{} を読めない（{e}）。リポジトリ直下で `npm run gen:ipc` を実行する",
            path.display()
        )
    });
    assert!(
        normalize(&current) == normalize(&generate()),
        "{OUTPUT} が Rust の型と一致しない。リポジトリ直下で `npm run gen:ipc` を実行して生成し直す"
    );
}

#[test]
#[ignore = "生成物を書き直す。`npm run gen:ipc` から実行する"]
fn write_contract_ts() {
    let path = output_path();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).expect("生成先のフォルダを作れる");
    }
    std::fs::write(&path, generate()).expect("生成物を書ける");
}

/// コマンド・イベントの一覧の形を確かめる
#[test]
fn command_and_event_names_are_unique_and_well_formed() {
    let mut seen = std::collections::BTreeSet::new();
    for name in super::COMMANDS {
        assert!(seen.insert(*name), "コマンド名の重複：{name}");
        assert!(
            name.chars().all(|c| c.is_ascii_lowercase() || c == '_'),
            "コマンド名は snake_case：{name}"
        );
    }
    let specs = command_specs(&Config::new());
    assert_eq!(specs.len(), super::COMMANDS.len());
    for s in &specs {
        assert!(!s.doc.trim().is_empty(), "{} に説明がある", s.name);
        assert!(!s.task.is_empty(), "{} に実装するタスクがある", s.name);
    }
    let mut seen = std::collections::BTreeSet::new();
    for name in super::EVENTS {
        assert!(seen.insert(*name), "イベント名の重複：{name}");
        assert!(
            name.chars().all(|c| c.is_ascii_lowercase() || c == '-'),
            "イベント名は kebab-case：{name}"
        );
    }
}

/// 設計書 7 章の表にあるコマンドがすべて一覧にある
#[test]
fn all_design_commands_are_listed() {
    let design = [
        "open_vault",
        "pick_vault_folder",
        "read_note",
        "save_note",
        "create_note",
        "create_folder",
        "rename_entry",
        "preview_rename",
        "trash_entry",
        "save_attachment",
        "open_attachment",
        "open_external",
        "search",
        "get_tags",
        "get_backlinks",
        "resolve_link",
        "list_note_names",
        "get_settings",
        "set_settings",
    ];
    for name in design {
        assert!(super::COMMANDS.contains(&name), "{name} が一覧に無い");
    }
}

/// 契約の説明（docs/contracts/ipc.md）に、すべてのコマンドとイベントの節がある
#[test]
fn contract_doc_covers_all_commands_and_events() {
    let doc_path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../docs/contracts/ipc.md");
    let doc = std::fs::read_to_string(&doc_path).expect("docs/contracts/ipc.md を読める");
    for name in super::COMMANDS.iter().chain(super::EVENTS) {
        assert!(
            doc.contains(&format!("### `{name}`")),
            "docs/contracts/ipc.md に `### `{name}`` の節が無い"
        );
    }
}

/// 代表的な値が、TypeScript の型どおりの JSON になる（serde と ts-rs の解釈が一致する）
#[test]
fn json_shape_matches_generated_types() {
    use serde_json::json;

    let fp = Fingerprint {
        modified: "133000000000000000".into(),
        size: 3,
        sha256: "00".repeat(32),
    };
    assert_eq!(
        serde_json::to_value(SaveOutcome::SavedWithConflictCopy {
            fingerprint: fp.clone(),
            conflict_copy: VaultPath("a (競合 20261116).md".into()),
            created: Some("132999999999999999".into()),
        })
        .expect("JSON にできる"),
        json!({
            "status": "savedWithConflictCopy",
            "fingerprint": { "modified": "133000000000000000", "size": 3, "sha256": "00".repeat(32) },
            "conflictCopy": "a (競合 20261116).md",
            "created": "132999999999999999",
        })
    );
    assert_eq!(
        serde_json::to_value(IpcError::InvalidPath {
            path: "../x".into(),
            violation: PathViolation::OutsideVault,
        })
        .expect("JSON にできる"),
        json!({ "kind": "invalidPath", "path": "../x", "violation": "outsideVault" })
    );
    assert_eq!(
        serde_json::to_value(VaultChange::Renamed {
            from: VaultPath("a.md".into()),
            to: VaultPath("b/a.md".into()),
            kind: EntryKind::Note,
            origin: ChangeOrigin::External,
        })
        .expect("JSON にできる"),
        json!({ "type": "renamed", "from": "a.md", "to": "b/a.md", "kind": "note", "origin": "external" })
    );
    assert_eq!(
        serde_json::to_value(TrashOutcome::NotTrashed {
            reason: TrashBlockReason::TooLarge { size: 10, limit: 5 },
        })
        .expect("JSON にできる"),
        json!({ "status": "notTrashed", "reason": { "kind": "tooLarge", "size": 10, "limit": 5 } })
    );
    // 画面から来る引数（camelCase）を読める
    let args: SaveNoteArgs = serde_json::from_value(json!({
        "path": "a.md", "text": "x\r\n", "bom": true, "expected": null
    }))
    .expect("引数を読める");
    assert_eq!(args.expected, None);
    assert!(args.bom);
    let args: RenameEntryArgs = serde_json::from_value(json!({
        "from": "a.md", "to": "b.md", "updateLinks": true,
        "openNotes": [{ "path": "c.md", "unsavedText": null }]
    }))
    .expect("引数を読める");
    assert_eq!(args.open_notes[0].unsaved_text, None);
}
