// get_backlinks のモックが Rust（src-tauri/src/index/mod.rs の Index::backlinks）と同じ結果になることを、共通のテストデータ
// （tests/fixtures/backlink-cases.json。Rust 側は src-tauri/src/index/tests.rs の shared_backlink_cases）で確かめる。
import { beforeAll, describe, expect, it } from "vitest";
import { ipc, setIpcBackend } from "../ipc";
import type { LinkSource } from "../generated/contract";
import { MockBackend } from "./mockBackend";
import data from "../../../../tests/fixtures/backlink-cases.json";

interface BacklinkCase {
  readonly note: string;
  readonly target: string;
  readonly expected: LinkSource[];
}

const fixture = data as unknown as { files: Record<string, string>; cases: BacklinkCase[] };

describe("get_backlinks の共通のテストデータ", () => {
  beforeAll(async () => {
    const mock = new MockBackend({ root: "C:\\Vault", files: fixture.files, autoIndex: false });
    setIpcBackend(mock);
    await ipc.openVault("C:\\Vault");
    mock.completeIndexing();
  });

  it("テストデータが読めている", () => {
    expect(fixture.cases.length).toBeGreaterThanOrEqual(8);
  });

  it.each(fixture.cases.map((c) => [`${c.note}：${c.target}`, c] as const))("%s", async (_label, c) => {
    expect(await ipc.getBacklinks(c.target)).toEqual(c.expected);
  });
});
