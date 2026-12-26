// @vitest-environment jsdom
// 実際の EditorView で、D3 の部品の DOM と、画像の読み込み・高さの記憶・外部画像を確かめる。
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { setIpcBackend } from "../../../ipc/ipc";
import type { IpcBackend } from "../../../ipc/ipc";
import type { EditorHooks } from "../../api";
import { refreshDecorations } from "../../livepreview";
import { noopEditorHooks } from "../../hooks";
import { createEditorState } from "../../setup";
import { patchLayoutApis, tick } from "../../testing/jsdom";
import { ImageWidget, rememberedImageHeight } from "../../widgets/image";
import type { ImageRef } from "../../widgets/image";
import { ipcImageResolver, joinVaultPath, setImageSourceResolver } from "../../widgets/imageSource";
import type { ImageRequest, ImageSourceResult } from "../../widgets/imageSource";
import { blockDecorations } from ".";

beforeAll(patchLayoutApis);

let view: EditorView | null = null;
let restore: (() => void) | null = null;
afterEach(() => {
  view?.destroy();
  view = null;
  restore?.();
  restore = null;
  document.body.innerHTML = "";
});

function open(doc: string, cursor = doc.length, path = "notes/n.md"): EditorView {
  const state = createEditorState({ docId: "d", path, text: doc, readOnly: false, decorations: blockDecorations() });
  view = new EditorView({ state, parent: document.body });
  ensureSyntaxTree(view.state, doc.length, 5000);
  view.dispatch({ selection: { anchor: cursor } });
  return view;
}

/** 解決を記録し、決めた結果を返す解決方法 */
function fakeResolver(answer: (r: ImageRequest) => ImageSourceResult) {
  const calls: ImageRequest[] = [];
  restore = setImageSourceResolver({
    resolve: (r) => {
      calls.push(r);
      return Promise.resolve(answer(r));
    },
  });
  return calls;
}

describe("表・コードブロックの DOM", () => {
  it("表の部品はセルを textContent で入れ（HTML を解釈しない）、クリックしたセルの編集を始める（TE1）", () => {
    const doc = "| a | <b>x</b> |\n| - | :-: |\n| <img src=x onerror=alert(1)> | d |\n\n後";
    const v = open(doc);
    const table = v.contentDOM.querySelector(".cm-lp-table");
    expect(table).not.toBeNull();
    expect(table?.querySelectorAll("img, b")).toHaveLength(0);
    expect([...(table?.querySelectorAll("th, td") ?? [])].map((c) => c.textContent)).toEqual([
      "a",
      "<b>x</b>",
      "<img src=x onerror=alert(1)>",
      "d",
    ]);
    expect((table?.querySelectorAll("th")[1] as HTMLElement).style.textAlign).toBe("center");
    const cell = table?.querySelectorAll("td")[1] as HTMLElement;
    cell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    // そのセルの末尾に本体のカーソルが入るが、表は部品のまま（TE1 の前は表全体が記法表示になった。設計書 9.3.2）
    expect(v.state.selection.main.head).toBe(doc.indexOf("d |") + 1);
    expect(v.contentDOM.querySelectorAll(".cm-lp-table-src")).toHaveLength(0);
    const editing = v.contentDOM.querySelector(".cm-lp-table .cm-lp-cell-editing");
    expect(editing).toBe(v.contentDOM.querySelectorAll(".cm-lp-table td")[1]);
    expect(editing?.querySelector(".cm-content")?.textContent).toBe("d");
  });

  it("コードブロックは外では言語名を出し、中に入ると囲みを表示する", () => {
    const doc = "```python\nprint(1)\n```\n\n後";
    const v = open(doc);
    expect(v.contentDOM.querySelector(".cm-lp-codelang")?.textContent).toBe("python");
    expect(v.contentDOM.textContent).not.toContain("```");
    v.dispatch({ selection: { anchor: doc.indexOf("print") } });
    expect(v.contentDOM.querySelector(".cm-lp-codelang")).toBeNull();
    expect(v.contentDOM.textContent).toContain("```python");
    expect(v.contentDOM.querySelectorAll(".cm-lp-codeblock")).toHaveLength(3);
  });

  it("ほかのブロックを編集しても、変わっていない表の部品の DOM は作り直さない（表示がずれない）", () => {
    const doc = "| a | b |\n| - | - |\n| 1 | 2 |\n\n```js\nlet x;\n```\n\n| c | d |\n| - | - |\n| 3 | 4 |\n\n後";
    const v = open(doc);
    const tables0 = [...v.contentDOM.querySelectorAll(".cm-lp-table")];
    expect(tables0).toHaveLength(2);
    const at = doc.indexOf("let x") + 5;
    v.dispatch({ changes: { from: at, insert: " = 1" }, selection: { anchor: doc.length + 4 } });
    const tables1 = [...v.contentDOM.querySelectorAll(".cm-lp-table")];
    expect(tables1[0]).toBe(tables0[0]);
    expect(tables1[1]).toBe(tables0[1]);
  });
});

describe("画像の部品", () => {
  it("Vault 内の画像は解決した URL（asset プロトコル）を <img> に入れる", async () => {
    const calls = fakeResolver(() => ({ kind: "ok", url: "http://asset.localhost/C%3A%5CV%5Ca.png", path: "a.png" }));
    const v = open("前 ![[a.png]] 後\n\n末尾");
    await tick();
    // 作り直し（記法表示 → 部品）のたびに問い合わせる。中身はいつも同じ
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c).toEqual({ kind: "wiki", target: "a.png", source: "notes/n.md" });
    const img = v.contentDOM.querySelector<HTMLImageElement>(".cm-lp-image-inline img");
    expect(img?.getAttribute("src")).toBe("http://asset.localhost/C%3A%5CV%5Ca.png");
    // 同じ行のほかの文字は残る
    expect(v.contentDOM.textContent).toContain("前 ");
    expect(v.contentDOM.textContent).not.toContain("![[a.png]]");
  });

  it("外部 URL の画像は <img> を作らず、プレースホルダーと URL を表示する（解決もしない）", async () => {
    const calls = fakeResolver(() => ({ kind: "notFound" }));
    const v = open("![](https://example.com/x.png)\n\n末尾");
    await tick();
    expect(calls).toEqual([]);
    expect(v.contentDOM.querySelector("img:not(.cm-widgetBuffer)")).toBeNull();
    const ph = v.contentDOM.querySelector(".cm-lp-image-external");
    expect(ph?.textContent).toContain("外部画像（読み込みません）");
    expect(ph?.querySelector(".cm-lp-image-url")?.textContent).toBe("https://example.com/x.png");
  });

  it("見つからない画像は、その旨とリンク先を文字で表示する", async () => {
    fakeResolver(() => ({ kind: "notFound" }));
    const v = open("![[無い.png]]\n\n末尾");
    await tick();
    const el = v.contentDOM.querySelector(".cm-lp-image-error");
    expect(el?.textContent).toBe("画像が見つかりません：無い.png");
    expect(v.contentDOM.querySelector("img:not(.cm-widgetBuffer)")).toBeNull();
  });

  it("読み込み後の高さを覚え、次に作る部品は最初からその高さで場所を取る", async () => {
    fakeResolver(() => ({ kind: "ok", url: "http://asset.localhost/h.png", path: "h.png" }));
    const ref: ImageRef = { kind: "wiki", target: "h.png", source: "notes/h.md", alt: "h.png", width: null, height: null, external: false };
    const v = open("x", 0, "notes/h.md");
    const widget = new ImageWidget(ref, "inline");
    expect(widget.estimatedHeight).toBe(-1);
    const dom = widget.toDOM(v);
    document.body.appendChild(dom);
    await tick();
    const measure = vi.spyOn(v, "requestMeasure");
    // 読み込み完了（jsdom は配置計算をしないので、高さを与える）
    dom.getBoundingClientRect = () => ({ height: 240 }) as DOMRect;
    dom.querySelector("img")?.dispatchEvent(new Event("load"));
    expect(rememberedImageHeight(ref)).toBe(240);
    expect(measure).toHaveBeenCalled();
    // 同じ画像の部品を作り直す（スクロールで見えなくなって戻った、記法表示から戻った など）
    const again = new ImageWidget(ref, "inline");
    expect(again.estimatedHeight).toBe(240);
    expect(again.toDOM(v).style.minHeight).toBe("240px");
  });

  it("見つからなかった画像は、索引の更新の後の refreshDecorations で解決し直して表示する", async () => {
    let indexed = false;
    const calls = fakeResolver(() => (indexed ? { kind: "ok", url: "http://asset.localhost/p.png", path: "p.png" } : { kind: "notFound" }));
    const doc = "前 ![[p.png]] 後\n\n末尾";
    const v = open(doc);
    await tick();
    expect(v.contentDOM.querySelector(".cm-lp-image-error")?.textContent).toBe("画像が見つかりません：p.png");
    const n = calls.length;
    // 索引が更新された（E7・D6 が refreshDecorations を送る）
    indexed = true;
    v.dispatch({ effects: refreshDecorations.of(null) });
    await tick();
    expect(calls.length).toBe(n + 1);
    expect(v.contentDOM.querySelector(".cm-lp-image-error")).toBeNull();
    expect(v.contentDOM.querySelector(".cm-lp-image-inline img")?.getAttribute("src")).toBe("http://asset.localhost/p.png?v=1");
  });

  it("一時的なエラー（IPC の失敗）からも refreshDecorations で復旧する。部品の DOM はそのまま使う", async () => {
    let fail = true;
    fakeResolver(() => (fail ? { kind: "error", message: "io" } : { kind: "ok", url: "http://asset.localhost/q.png", path: "q.png" }));
    const v = open("![[q.png]]\n\n末尾");
    await tick();
    const dom = v.contentDOM.querySelector(".cm-lp-image-line");
    expect(dom?.textContent).toContain("画像を表示できません（io）");
    fail = false;
    v.dispatch({ effects: refreshDecorations.of(null) });
    await tick();
    expect(v.contentDOM.querySelector(".cm-lp-image-line")).toBe(dom);
    expect(dom?.querySelector("img")?.getAttribute("src")).toBe("http://asset.localhost/q.png?v=1");
  });

  it("通常の入力では画像を解決し直さず、部品の DOM を使い回す", async () => {
    const calls = fakeResolver(() => ({ kind: "ok", url: "http://asset.localhost/r.png", path: "r.png" }));
    const doc = "![[r.png]]\n\n末尾";
    const v = open(doc);
    await tick();
    const dom = v.contentDOM.querySelector(".cm-lp-image-line");
    const n = calls.length;
    for (const ch of "追記") v.dispatch({ changes: { from: v.state.doc.length, insert: ch }, selection: { anchor: v.state.doc.length + 1 } });
    await tick();
    expect(calls.length).toBe(n);
    expect(v.contentDOM.querySelector(".cm-lp-image-line")).toBe(dom);
  });

  it("作り直しで解決している間に、さらに作り直しても、最後の結果だけが表示される", async () => {
    const answers: ImageSourceResult[] = [];
    const pending: ((r: ImageSourceResult) => void)[] = [];
    restore = setImageSourceResolver({ resolve: () => new Promise((r) => pending.push(r)) });
    const v = open("![[s.png]]\n\n末尾");
    const before = pending.length;
    v.dispatch({ effects: refreshDecorations.of(null) });
    expect(pending.length).toBe(before + 1);
    answers.push({ kind: "ok", url: "http://asset.localhost/new.png", path: "s.png" });
    pending[pending.length - 1](answers[0]);
    await tick();
    // 古い解決の結果が後から届いても上書きしない
    for (const p of pending.slice(0, -1)) p({ kind: "notFound" });
    await tick();
    expect(v.contentDOM.querySelector(".cm-lp-image-error")).toBeNull();
    expect(v.contentDOM.querySelector(".cm-lp-image-line img")?.getAttribute("src")).toBe("http://asset.localhost/new.png?v=1");
  });

  it("表示の状態（inline・block）が同じで、同じ画像なら eq で同じとみなす", () => {
    const ref: ImageRef = { kind: "markdown", target: "a.png", source: "n.md", alt: "", width: null, height: null, external: false };
    expect(new ImageWidget(ref, "inline").eq(new ImageWidget({ ...ref }, "inline"))).toBe(true);
    expect(new ImageWidget(ref, "inline").eq(new ImageWidget(ref, "block"))).toBe(false);
    expect(new ImageWidget(ref, "inline").eq(new ImageWidget({ ...ref, source: "m.md" }, "inline"))).toBe(false);
    expect(new ImageWidget(ref, "inline").eq(new ImageWidget({ ...ref, width: 10 }, "inline"))).toBe(false);
  });

  it("画像をクリックするとリンクの位置にカーソルが移り、記法表示（画像は行の下）に切り替わる", async () => {
    fakeResolver(() => ({ kind: "ok", url: "http://asset.localhost/a.png", path: "a.png" }));
    const doc = "![[a.png]]\n\n末尾";
    const v = open(doc);
    await tick();
    // 画像だけの行は行ごとの部品（line）
    const inline = v.contentDOM.querySelector(".cm-lp-image-line") as HTMLElement;
    inline.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(v.state.selection.main.head).toBe(0);
    expect(v.contentDOM.textContent).toContain("![[a.png]]");
    // <img> は URL の解決を待ってから作る
    expect(v.contentDOM.querySelector(".cm-lp-image-block img")).toBeNull();
    await tick();
    expect(v.contentDOM.querySelector(".cm-lp-image-block img")).not.toBeNull();
  });
});

describe("resolve_link による画像の場所の解決", () => {
  function backend(handler: (args: { target: string; kind: string; source: string }) => unknown): IpcBackend {
    return {
      invoke: ((command: string, args: { target: string; kind: string; source: string }) => {
        if (command !== "resolve_link") return Promise.reject(new Error(command));
        try {
          return Promise.resolve(handler(args));
        } catch (e) {
          return Promise.reject(e);
        }
      }) as IpcBackend["invoke"],
      saveAttachment: () => Promise.reject(new Error("unused")),
      listen: () => Promise.resolve(() => {}),
    };
  }

  it("resolve_link の最初の候補を Vault の絶対パスにつなぎ、asset の URL にする", async () => {
    const seen: unknown[] = [];
    setIpcBackend(
      backend((args) => {
        seen.push(args);
        return { candidates: ["attachments/a b.png", "x/a b.png"], heading: null, createPath: null };
      }),
    );
    const r = ipcImageResolver({ toUrl: (p) => `asset:${p}` });
    const res = await r.resolve(
      { kind: "markdown", target: "a%20b.png", source: "notes/n.md" },
      { vaultRoot: () => "C:\\Users\\me\\Vault" },
    );
    expect(seen).toEqual([{ target: "a%20b.png", kind: "markdown", source: "notes/n.md" }]);
    expect(res).toEqual({ kind: "ok", url: "asset:C:\\Users\\me\\Vault\\attachments\\a b.png", path: "attachments/a b.png" });
  });

  it("候補が無ければ notFound、Vault を開いていなければ error", async () => {
    setIpcBackend(backend(() => ({ candidates: [], heading: null, createPath: "a.png" })));
    const req: ImageRequest = { kind: "wiki", target: "a.png", source: "n.md" };
    expect(await ipcImageResolver().resolve(req, { vaultRoot: () => "C:\\V" })).toEqual({ kind: "notFound" });
    setIpcBackend(backend(() => ({ candidates: ["a.png"], heading: null, createPath: null })));
    expect((await ipcImageResolver().resolve(req, { vaultRoot: () => null })).kind).toBe("error");
  });

  it("索引の作成中（indexNotReady）は待って問い合わせ直す", async () => {
    let n = 0;
    setIpcBackend(
      backend(() => {
        n++;
        // Tauri から届くのと同じ形（IpcError のオブジェクト）で失敗させる
        if (n < 3) throw { kind: "indexNotReady" };
        return { candidates: ["a.png"], heading: null, createPath: null };
      }),
    );
    const res = await ipcImageResolver({ toUrl: (p) => p, retryIntervalMs: 1 }).resolve(
      { kind: "wiki", target: "a.png", source: "n.md" },
      { vaultRoot: () => "C:\\V" },
    );
    expect(n).toBe(3);
    expect(res).toEqual({ kind: "ok", url: "C:\\V\\a.png", path: "a.png" });
  });

  it("部品は、エディタに渡された EditorHooks の vaultRoot（解決の時点の値）で URL を作る", async () => {
    setIpcBackend(backend(() => ({ candidates: ["attachments/a.png"], heading: null, createPath: null })));
    restore = setImageSourceResolver(ipcImageResolver({ toUrl: (p) => `asset:${p}` }));
    let root: string | null = "C:\\Old";
    const hooks: EditorHooks = { ...noopEditorHooks, vaultRoot: () => root };
    const doc = "![[a.png]]\n\n末尾";
    const state = createEditorState({ docId: "d", path: "n.md", text: doc, readOnly: false, hooks, decorations: blockDecorations() });
    view = new EditorView({ state, parent: document.body });
    ensureSyntaxTree(view.state, doc.length, 5000);
    root = "C:\\Vault";
    view.dispatch({ selection: { anchor: doc.length } });
    await tick();
    expect(view.contentDOM.querySelector("img:not(.cm-widgetBuffer)")?.getAttribute("src")).toBe(
      "asset:C:\\Vault\\attachments\\a.png",
    );
  });

  it("何もしない EditorHooks（Vault の場所が無い）では、画像を表示できない旨を出す", async () => {
    setIpcBackend(backend(() => ({ candidates: ["a.png"], heading: null, createPath: null })));
    restore = setImageSourceResolver(ipcImageResolver({ toUrl: (p) => p }));
    const v = open("![[a.png]]\n\n末尾");
    await tick();
    expect(v.contentDOM.querySelector(".cm-lp-image-error")?.textContent).toContain("ノート保管フォルダを開いていません");
  });

  it("パスのつなぎ方", () => {
    expect(joinVaultPath("C:\\V\\", "a/b.png")).toBe("C:\\V\\a\\b.png");
    expect(joinVaultPath("/home/v", "a/b.png")).toBe("/home/v/a/b.png");
  });
});
