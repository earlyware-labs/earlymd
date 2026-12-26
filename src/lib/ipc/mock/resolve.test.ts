// resolve_link のモックが Rust（src-tauri/src/index/resolve.rs）と同じ結果になることを、共通のテストデータ
// （tests/fixtures/link-resolution-cases.json。Rust 側は src-tauri/src/index/resolve/tests.rs の
// shared_link_resolution_cases）で確かめる。
import { beforeAll, describe, expect, it } from "vitest";
import { ipc, setIpcBackend } from "../ipc";
import type { LinkKind, LinkResolution } from "../generated/contract";
import { MockBackend } from "./mockBackend";
import data from "../../../../tests/fixtures/link-resolution-cases.json";

interface ResolveCase {
  readonly note: string;
  readonly target: string;
  readonly kind: LinkKind;
  readonly source: string;
  readonly expected: LinkResolution;
}

const fixture = data as unknown as { files: string[]; cases: ResolveCase[] };

describe("resolve_link の共通のテストデータ（設計書 11.3）", () => {
  beforeAll(async () => {
    const mock = new MockBackend({
      root: "C:\\Vault",
      files: Object.fromEntries(fixture.files.map((f) => [f, ""])),
      autoIndex: false,
    });
    setIpcBackend(mock);
    await ipc.openVault("C:\\Vault");
    mock.completeIndexing();
  });

  it("テストデータが読めている", () => {
    expect(fixture.cases.length).toBeGreaterThanOrEqual(40);
  });

  it.each(fixture.cases.map((c) => [`${c.note}：${JSON.stringify(c.target)}（${c.kind}）`, c] as const))(
    "%s",
    async (_label, c) => {
      expect(await ipc.resolveLink(c.target, c.kind, c.source)).toEqual(c.expected);
    },
  );
});
