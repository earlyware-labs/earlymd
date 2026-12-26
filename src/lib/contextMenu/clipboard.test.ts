// @vitest-environment jsdom
// クリップボードを読む処理（clipboard.ts。設計書 12.7.5。CM1）のテスト。navigator.clipboard は差し替える。
// jsdom には DataTransfer・ClipboardEvent が無いので、createPasteEvent の確かめには最小の代わりを入れる。
import { afterEach, describe, expect, it } from "vitest";
import { createPasteEvent, readClipboard, readClipboardText, writeClipboardText } from "./clipboard";

interface FakeItem {
  types: string[];
  getType(type: string): Promise<Blob>;
}

function fakeItem(data: Record<string, Blob | string>): FakeItem {
  return {
    types: Object.keys(data),
    getType: (type) => {
      const v = data[type];
      if (v === undefined) return Promise.reject(new DOMException("無い", "NotFoundError"));
      return Promise.resolve(typeof v === "string" ? new Blob([v], { type }) : v);
    },
  };
}

function stubClipboard(value: {
  read?: () => Promise<FakeItem[]>;
  readText?: () => Promise<string>;
  writeText?: (text: string) => Promise<void>;
}): void {
  Object.defineProperty(navigator, "clipboard", { value, configurable: true });
}

afterEach(() => {
  Reflect.deleteProperty(navigator, "clipboard");
});

const isImage = (t: string): boolean => t === "image/png" || t === "image/jpeg";

describe("readClipboard", () => {
  it("text/plain と、受け付ける形式の最初の画像を読む", async () => {
    const png = new Blob([new Uint8Array([1, 2])], { type: "image/png" });
    stubClipboard({ read: () => Promise.resolve([fakeItem({ "text/html": "<b>x</b>", "text/plain": "x", "image/png": png })]) });
    const c = await readClipboard(isImage);
    expect(c.text).toBe("x");
    expect(c.image?.type).toBe("image/png");
    expect(c.image?.blob.size).toBe(2);
  });

  it("受け付けない形式の画像だけなら image は null。文字列が無ければ空", async () => {
    stubClipboard({ read: () => Promise.resolve([fakeItem({ "image/tiff": new Blob([new Uint8Array([1])]) })]) });
    expect(await readClipboard(isImage)).toEqual({ text: "", image: null });
  });

  it("複数の項目からそれぞれ最初のものを取る", async () => {
    const jpg = new Blob([new Uint8Array([7])], { type: "image/jpeg" });
    stubClipboard({ read: () => Promise.resolve([fakeItem({ "image/jpeg": jpg }), fakeItem({ "text/plain": "後" })]) });
    const c = await readClipboard(isImage);
    expect(c.text).toBe("後");
    expect(c.image?.type).toBe("image/jpeg");
  });

  it("読めなければ reject する（呼び出し元が知らせる）", async () => {
    stubClipboard({ read: () => Promise.reject(new DOMException("拒否", "NotAllowedError")) });
    await expect(readClipboard(isImage)).rejects.toThrow("拒否");
  });

  it("readClipboardText は readText の結果を返す", async () => {
    stubClipboard({ readText: () => Promise.resolve("文字") });
    expect(await readClipboardText()).toBe("文字");
  });
});

describe("createPasteEvent", () => {
  it("text/plain と画像の File を持つ、泡立ち・取り消しのできる paste イベントを作る", () => {
    class FakeDataTransfer {
      readonly store = new Map<string, string>();
      readonly files: File[] = [];
      readonly items = { add: (f: File) => void this.files.push(f) };
      setData(t: string, v: string): void {
        this.store.set(t, v);
      }
      getData(t: string): string {
        return this.store.get(t) ?? "";
      }
    }
    class FakeClipboardEvent extends Event {
      readonly clipboardData: FakeDataTransfer | null;
      constructor(type: string, init: EventInit & { clipboardData?: FakeDataTransfer }) {
        super(type, init);
        this.clipboardData = init.clipboardData ?? null;
      }
    }
    const g = globalThis as Record<string, unknown>;
    g.DataTransfer = FakeDataTransfer;
    g.ClipboardEvent = FakeClipboardEvent;
    try {
      const e = createPasteEvent({ text: "あ", image: { blob: new Blob([new Uint8Array([1])]), type: "image/svg+xml" } }) as FakeClipboardEvent;
      expect(e.type).toBe("paste");
      expect(e.bubbles).toBe(true);
      expect(e.cancelable).toBe(true);
      expect(e.clipboardData?.getData("text/plain")).toBe("あ");
      expect(e.clipboardData?.files.map((f) => [f.name, f.type])).toEqual([["image.svg", "image/svg+xml"]]);
      const empty = createPasteEvent({ text: "", image: null }) as FakeClipboardEvent;
      expect(empty.clipboardData?.store.size).toBe(0);
      expect(empty.clipboardData?.files).toEqual([]);
    } finally {
      delete g.DataTransfer;
      delete g.ClipboardEvent;
    }
  });
});

describe("writeClipboardText（設計書 12.8.4。CN1）", () => {
  it("navigator.clipboard.writeText に文字列をそのまま渡す", async () => {
    const written: string[] = [];
    stubClipboard({ writeText: (t) => (written.push(t), Promise.resolve()) });
    await writeClipboardText("2026-12-11 会議");
    expect(written).toEqual(["2026-12-11 会議"]);
  });

  it("書けなければ reject", async () => {
    stubClipboard({ writeText: () => Promise.reject(new DOMException("x", "NotAllowedError")) });
    await expect(writeClipboardText("x")).rejects.toThrow();
  });
});
