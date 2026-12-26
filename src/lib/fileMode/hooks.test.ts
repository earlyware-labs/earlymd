// ファイルモードのリンク・画像（設計書 12.6.5・12.6.14）

import { describe, expect, it, vi } from "vitest";
import type { EditorLink } from "../editor/api";
import type { FileLinkOutcome } from "../ipc/generated/contract";
import { activateFileLink, createFileEditorHooks, fileImageResolver, type FileLinkDeps } from "./hooks";
import { MockBackend } from "../ipc/mock/mockBackend";
import { setIpcBackend } from "../ipc/ipc";

function link(kind: EditorLink["kind"], target: string, heading: string | null = null): EditorLink {
  return { kind, target, heading, from: 0, to: 1 } as EditorLink;
}

function deps(outcome: FileLinkOutcome, confirm = true): FileLinkDeps & {
  calls: string[];
  notes: string[];
  revealed: Array<{ line: number }>;
} {
  const calls: string[] = [];
  const notes: string[] = [];
  const revealed: Array<{ line: number }> = [];
  return {
    calls,
    notes,
    revealed,
    pathOf: () => "C:\\d\\a.md",
    openFileLink: (from, target) => {
      calls.push(`open ${from} ${target}`);
      return Promise.resolve(outcome);
    },
    revealFileAttachment: (_from, target) => {
      calls.push(`reveal ${target}`);
      return Promise.resolve(null);
    },
    openExternal: (url) => {
      calls.push(`external ${url}`);
      return Promise.resolve(null);
    },
    getOutline: () => [{ level: 1, text: "見出し", line: 3, from: 10 }],
    reveal: (_docId, target) => revealed.push(target),
    notify: (_level, message) => notes.push(message),
    confirm: () => Promise.resolve(confirm),
    describeError: (e) => String(e),
  };
}

describe("ファイルモードのリンクのクリック", () => {
  it("Markdown リンクは字面によらず open_file_link を呼ぶ（.pdf も）", async () => {
    const d = deps({ status: "attachmentOpened" });
    expect(await activateFileLink(d, "doc-1", link("markdown", "report.pdf"))).toBe("attachmentOpened");
    expect(await activateFileLink(d, "doc-1", link("markdown", "sub/b", "h"))).toBe("attachmentOpened");
    expect(d.calls).toEqual(["open C:\\d\\a.md report.pdf", "open C:\\d\\a.md sub/b#h"]);
  });

  it("ウィキリンク・埋め込みはクリックしても何も呼ばない", async () => {
    const d = deps({ status: "notFound" });
    expect(await activateFileLink(d, "doc-1", link("wiki", "ノート"))).toBe("ignored");
    expect(await activateFileLink(d, "doc-1", link("embed", "x.pdf"))).toBe("ignored");
    expect(d.calls).toEqual([]);
  });

  it("外部 URL は open_external、ほかのスキームは開かない", async () => {
    const d = deps({ status: "notFound" });
    expect(await activateFileLink(d, "doc-1", link("external", "https://example.com/"))).toBe("external");
    expect(await activateFileLink(d, "doc-1", link("external", "javascript:alert(1)"))).toBe("forbidden");
    expect(d.calls).toEqual(["external https://example.com/"]);
  });

  it("見出しだけのリンクは同じタブの見出しへ移動する（IPC を呼ばない）", async () => {
    const d = deps({ status: "notFound" });
    expect(await activateFileLink(d, "doc-1", link("markdown", "", "見出し"))).toBe("heading");
    expect(d.revealed).toEqual([{ line: 3 }]);
    expect(d.calls).toEqual([]);
  });

  it("結果ごとに知らせる", async () => {
    for (const [outcome, expected] of [
      [{ status: "openedInFileMode", path: "C:\\d\\b.md", heading: null }, "openedInFileMode"],
      [{ status: "openedInVault" }, "openedInVault"],
      [{ status: "notFound" }, "notFound"],
      [{ status: "unsupported", reason: "reparsePoint" }, "unsupported"],
    ] as const) {
      const d = deps(outcome);
      expect(await activateFileLink(d, "doc-1", link("markdown", "x.md"))).toBe(expected);
    }
  });

  it("許可リストに無い形式は Vault モードと同じ確認を出し、選べばエクスプローラーで場所を開く", async () => {
    const yes = deps({ status: "attachmentUnsupportedType", extension: "exe" }, true);
    const confirm = vi.spyOn(yes, "confirm");
    expect(await activateFileLink(yes, "doc-1", link("markdown", "run.exe"))).toBe("attachmentRevealed");
    expect(confirm.mock.calls[0]?.[0]).toMatchObject({
      title: "この形式は開けません",
      confirmLabel: "エクスプローラーで場所を開く",
    });
    expect(yes.calls).toContain("reveal run.exe");
    const no = deps({ status: "attachmentUnsupportedType", extension: "" }, false);
    expect(await activateFileLink(no, "doc-1", link("markdown", "noext"))).toBe("attachmentNotOpened");
    expect(no.calls.some((c) => c.startsWith("reveal"))).toBe(false);
  });

  it("フックは存在表示をせず（ふつうのリンク）、補完も Vault の場所も無い", () => {
    const hooks = createFileEditorHooks(() => deps({ status: "notFound" }));
    expect(hooks.linkStatus("doc-1", link("wiki", "x"))).toBe("exists");
    expect(hooks.extensions).toEqual([]);
    expect(hooks.vaultRoot()).toBeNull();
  });
});

describe("ファイルモードの画像", () => {
  it("フォルダの中は URL、外は「このフォルダの外の画像は表示しません」", async () => {
    const mock = new MockBackend({ windowLabel: "file", autoIndex: false });
    setIpcBackend(mock);
    mock.fileMode.addFile("C:\\d\\a.md", "x");
    mock.fileMode.addFile("C:\\d\\p.png", "png");
    mock.fileMode.addFile("C:\\up.png", "png");
    mock.fileMode.launch("C:\\d\\a.md");
    const resolver = fileImageResolver((p) => `asset:${p}`);
    const env = { vaultRoot: () => null };
    expect(await resolver.resolve({ kind: "markdown", target: "p.png", source: "C:\\d\\a.md" }, env)).toEqual({
      kind: "ok",
      url: "asset:C:\\d\\p.png",
      path: "C:\\d\\p.png",
    });
    expect(await resolver.resolve({ kind: "markdown", target: "../up.png", source: "C:\\d\\a.md" }, env)).toEqual({
      kind: "error",
      message: "このフォルダの外の画像は表示しません",
    });
    expect(await resolver.resolve({ kind: "markdown", target: "none.png", source: "C:\\d\\a.md" }, env)).toEqual({
      kind: "notFound",
    });
  });
});
