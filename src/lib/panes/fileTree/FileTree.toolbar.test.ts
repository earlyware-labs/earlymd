// ファイルツリーの上の欄（＋ノート・＋フォルダ・折りたたむ・並び順）の並び方（TW1。設計書 12.11.7）を、CSS の書き方で確かめる。
// 1 行のまま（flex-wrap で次の行へ送らない）、ボタンの字はボタンの中で改行し、同じ行のボタンの高さをそろえる。
// 色・枠・角丸・字の大きさと太さは ghost の sm（controls.css）のまま、ほかの所の .btn の nowrap は変えない。
// 実際の画面での並び方（行の数・高さ・字のはみ出し・メニューの位置）は、TW1 で実物の画面を撮って確かめた。
import { describe, expect, it } from "vitest";
import FILE_TREE from "./FileTree.svelte?raw";
import CONTROLS from "../../shell/controls.css?raw";

/** CSS の中の、セレクタがちょうど selector の規則の宣言（コメントを除く）。無ければ null */
function declarations(css: string, selector: string): Map<string, string> | null {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const m of plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if ((m[1] ?? "").trim().replace(/\s+/g, " ") !== selector) continue;
    const out = new Map<string, string>();
    for (const d of (m[2] ?? "").split(";")) {
      const i = d.indexOf(":");
      if (i > 0) out.set(d.slice(0, i).trim(), d.slice(i + 1).trim());
    }
    return out;
  }
  return null;
}

const style = /<style>([\s\S]*?)<\/style>/.exec(FILE_TREE)?.[1] ?? "";

describe("ファイルツリーの上の欄の並び方（TW1）", () => {
  it("上の欄は折り返さない 1 行（flex-wrap を指定しない）", () => {
    const bar = declarations(style, ".toolbar");
    expect(bar).not.toBeNull();
    expect(bar?.get("display")).toBe("flex");
    expect(bar?.has("flex-wrap")).toBe(false);
    expect(style).not.toMatch(/flex-wrap:\s*wrap/);
  });

  it("上の欄のボタンは字をボタンの中で折り、高さは中身に合わせて（最小 28px）同じ行のいちばん高いボタンにそろう", () => {
    const btn = declarations(style, ".toolbar > :global(.btn)");
    expect(btn).not.toBeNull();
    expect(btn?.get("white-space")).toBe("normal");
    expect(btn?.get("overflow-wrap")).toBe("anywhere");
    expect(btn?.get("height")).toBe("auto");
    expect(btn?.get("min-height")).toBe("28px");
    expect(btn?.get("text-align")).toBe("center");
    // 横の余白は DS2 の前と同じ 6px
    expect(btn?.get("padding")).toBe("4px 6px");
    // 上の欄がボタンを stretch 以外に並べると、高さがそろわない
    expect(declarations(style, ".toolbar")?.has("align-items")).toBe(false);
  });

  it("ボタンの色・枠・角丸・字の大きさと太さは ghost の sm のまま（上の欄では変えない）", () => {
    const btn = declarations(style, ".toolbar > :global(.btn)");
    for (const p of ["color", "background", "background-color", "border", "border-color", "border-radius", "font-size", "font-weight", "font"]) {
      expect(btn?.has(p), p).toBe(false);
    }
    expect(FILE_TREE.match(/class="btn btn-ghost btn-sm"/g)?.length).toBe(3);
  });

  it("並び順のボタンは右端に寄せず、「折りたたむ」の次に並べる（左寄せ。2026-12-19 に決めた）", () => {
    // 右端へ寄せる指定（margin-left: auto など）が上の欄の中のどこにも無い。上の欄は左から詰める（justify-content を変えない）
    expect(declarations(style, ".toolbar > :global(.sort-button)")).toBeNull();
    const toolbarRules = [...style.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => (m[1] ?? "").includes(".toolbar"));
    expect(toolbarRules.length).toBeGreaterThanOrEqual(2);
    for (const m of toolbarRules) expect(m[2] ?? "", (m[1] ?? "").trim()).not.toMatch(/margin[\w-]*:[^;]*\bauto\b/);
    expect(declarations(style, ".toolbar")?.has("justify-content")).toBe(false);
    // 並べる順は ＋ノート・＋フォルダ・折りたたむ・並び順（SortMenu）
    const bar = /<div class="toolbar">([\s\S]*?)<\/div>/.exec(FILE_TREE)?.[1] ?? "";
    const at = ["＋ノート</button", "＋フォルダ</button", "折りたたむ</button", "<SortMenu"].map((s) => bar.indexOf(s));
    expect(at.every((i) => i >= 0), JSON.stringify(at)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it("ほかの所のボタン（controls.css の .btn）は字を折らないまま", () => {
    expect(declarations(CONTROLS, ".btn, .cm-editor .cm-panels .cm-button")?.get("white-space")).toBe("nowrap");
  });
});
