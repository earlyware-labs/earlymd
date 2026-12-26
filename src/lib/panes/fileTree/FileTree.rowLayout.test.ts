// ファイルツリーの行の部品の幅（TA1。設計書 12.11.8）を、CSS の書き方で確かめる。
// 名前が入りきらない（「…」が出る）ときに縮むのは名前だけで、開閉の印（.twisty）とアイコン（.icon）は縮まない。
// 縮むと、ノート・添付の行は印が空（最小の幅 0）なので 12px が 0 に向かってつぶれ、アイコンと名前が左へずれる（フォルダの行も ▸▾ の字の幅まで縮む。E2 からの作り）。
// 実際の画面での位置（行ごとのアイコン・名前の左端）は、TA1 で実物の画面を撮って確かめた。
import { describe, expect, it } from "vitest";
import FILE_TREE from "./FileTree.svelte?raw";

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

/** flex の宣言（flex・flex-shrink）から、縮む割合（flex-shrink）を読む。指定が無ければ既定の 1 */
function flexShrink(d: Map<string, string> | null): number {
  const shrink = d?.get("flex-shrink");
  if (shrink !== undefined) return Number(shrink);
  const flex = d?.get("flex");
  if (flex === undefined) return 1;
  if (flex === "none") return 0;
  const parts = flex.split(/\s+/);
  // 「flex: 1」「flex: 1 1 auto」など。2 つ目が数なら縮む割合
  return parts.length >= 2 && /^\d+(\.\d+)?$/.test(parts[1] ?? "") ? Number(parts[1]) : 1;
}

const style = /<style>([\s\S]*?)<\/style>/.exec(FILE_TREE)?.[1] ?? "";
const plainStyle = style.replace(/\/\*[\s\S]*?\*\//g, "");

describe("ファイルツリーの行の部品の幅（TA1）", () => {
  it("行は 1 行の flex（部品を横に並べ、折り返さない）", () => {
    const row = declarations(style, ".row");
    expect(row?.get("display")).toBe("flex");
    expect(row?.get("white-space")).toBe("nowrap");
  });

  it("開閉の印（.twisty）は縮まない（ノート・添付の行の空の印が 12px のまま残る）", () => {
    const twisty = declarations(style, ".twisty");
    expect(twisty).not.toBeNull();
    expect(twisty?.get("width")).toBe("12px");
    expect(flexShrink(twisty)).toBe(0);
  });

  it("アイコン（.icon）は縮まない（名前の入力中の行のアイコンも同じ規則）", () => {
    const icon = declarations(style, ".icon");
    expect(icon).not.toBeNull();
    expect(flexShrink(icon)).toBe(0);
    // 入力中の行のアイコンは .icon のまま（別の規則で縮むようにしていない）
    expect(FILE_TREE.match(/<span class="icon" aria-hidden="true">/g)?.length).toBe(3);
  });

  it("縮むのは名前（.name）だけで、「…」で切る", () => {
    const name = declarations(style, ".name");
    expect(name).not.toBeNull();
    expect(flexShrink(name)).toBe(1);
    expect(name?.get("min-width")).toBe("0");
    expect(name?.get("overflow")).toBe("hidden");
    expect(name?.get("text-overflow")).toBe("ellipsis");
  });

  it("印・アイコン・名前を縮めてよいとする上書き（状態ごとの規則）が無い", () => {
    for (const m of plainStyle.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selector = (m[1] ?? "").trim();
      if (!/\.(twisty|icon)\b/.test(selector) || selector === ".twisty" || selector === ".icon") continue;
      expect(m[2] ?? "", selector).not.toMatch(/\bflex(-shrink)?\s*:/);
    }
  });
});
