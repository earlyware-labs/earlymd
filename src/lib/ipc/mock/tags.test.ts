// get_tags のモックの規則（設計書 11.6、IPC 契約 1.2）：大文字・小文字を区別せず、件数はノートの数。
// 表示の綴りはパスの順で最初のノートの綴り（階層ごと）。Rust 側は src-tauri/src/index/tests.rs の
// tags_ignore_case_and_use_first_spelling で同じ例を確かめている。
import { beforeAll, describe, expect, it } from "vitest";
import { ipc, setIpcBackend } from "../ipc";
import { MockBackend } from "./mockBackend";

describe("get_tags（モック）", () => {
  beforeAll(async () => {
    const mock = new MockBackend({
      root: "C:\\Vault",
      files: {
        "b.md": "#work/Meeting #TODO",
        "a.md": "#Work #todo #todo/X",
        "c.md": "#WORK/meeting/議事録",
      },
      autoIndex: false,
    });
    setIpcBackend(mock);
    await ipc.openVault("C:\\Vault");
    mock.completeIndexing();
  });

  it("大文字・小文字を区別せず、最初のノートの綴りで表示する", async () => {
    const tags = await ipc.getTags();
    expect(tags.map((t) => [t.tag, t.count, t.notes])).toEqual([
      ["todo", 2, ["a.md", "b.md"]],
      ["todo/X", 1, ["a.md"]],
      ["Work", 3, ["a.md", "b.md", "c.md"]],
      ["Work/Meeting", 2, ["b.md", "c.md"]],
      ["Work/Meeting/議事録", 1, ["c.md"]],
    ]);
  });
});
