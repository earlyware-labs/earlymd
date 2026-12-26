// set_settings の検証のモックが Rust（config.rs）と同じ結果になることを、共通のテストデータ
// （tests/fixtures/settings-cases.json。Rust 側は src-tauri/src/config/tests.rs の shared_settings_cases）で確かめる。
import { beforeEach, describe, expect, it } from "vitest";
import { ipc, isIpcError, setIpcBackend } from "../ipc";
import type { Settings } from "../generated/contract";
import { MockBackend } from "./mockBackend";
import data from "../../../../tests/fixtures/settings-cases.json";

interface FolderCase {
  readonly input?: string;
  /** 長い名前：text を count 回並べたものを入力にする */
  readonly repeat?: { readonly text: string; readonly count: number };
  readonly expected?: string;
  readonly violation?: string;
}

/** 入力（repeat なら並べたもの） */
function folderInput(c: FolderCase): string {
  return c.input ?? (c.repeat ? c.repeat.text.repeat(c.repeat.count) : "");
}

/** テストの名前（長い名前は短く表す） */
function folderLabel(c: FolderCase): string {
  return c.repeat ? `${c.repeat.text} × ${c.repeat.count}` : JSON.stringify(c.input);
}
interface LastVaultCase {
  readonly input: string | null;
  readonly valid: boolean;
}
interface VersionCase {
  readonly input: number;
  readonly expected: number;
}

const cases = data as unknown as {
  attachmentFolder: FolderCase[];
  lastVault: LastVaultCase[];
  version: VersionCase[];
};

const BASE: Settings = {
  version: 1,
  lastVault: "C:\\Users\\me\\Notes",
  attachmentFolder: "attachments",
  autosaveDelayMs: 1500,
  layout: { leftWidth: 300, rightWidth: 200, leftOpen: false, rightOpen: true },
};

/** invalidSettings の message。成功したら null */
async function rejection(settings: Settings): Promise<string | null> {
  try {
    await ipc.setSettings(settings);
    return null;
  } catch (e) {
    if (isIpcError(e, "invalidSettings") && e.detail.kind === "invalidSettings") return e.detail.message;
    throw e;
  }
}

describe("set_settings の検証（共通のテストデータ）", () => {
  beforeEach(() => setIpcBackend(new MockBackend()));

  it.each(cases.attachmentFolder.map((c) => [folderLabel(c), c] as const))("attachmentFolder: %s", async (_, c) => {
    const input = folderInput(c);
    // expected も violation も無ければ、入力のまま通る
    const expected = c.expected ?? (c.violation === undefined ? input : undefined);
    if (expected !== undefined) {
      const saved = await ipc.setSettings({ ...BASE, attachmentFolder: input });
      expect(saved.attachmentFolder).toBe(expected);
      const { settings } = await ipc.getSettings();
      expect(settings.attachmentFolder).toBe(expected);
    } else {
      const message = await rejection({ ...BASE, attachmentFolder: input });
      expect(message?.startsWith(`attachmentFolder: ${c.violation ?? ""}`)).toBe(true);
      const { settings } = await ipc.getSettings();
      expect(settings.attachmentFolder).toBe("attachments"); // 拒否したら保存しない
    }
  });

  it.each(cases.lastVault)("lastVault: $input", async (c) => {
    const message = await rejection({ ...BASE, lastVault: c.input });
    if (c.valid) {
      expect(message).toBeNull();
    } else {
      expect(message?.startsWith("lastVault:")).toBe(true);
    }
  });

  it.each(cases.version)("version: $input → $expected", async (c) => {
    const saved = await ipc.setSettings({ ...BASE, version: c.input });
    expect(saved.version).toBe(c.expected);
  });
});
