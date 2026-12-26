// アイコンの ICO の組み立て（scripts/icons/build.ts。RN2・IC1）と、リポジトリの icon.ico・元の SVG の中身
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  buildIco,
  groupBySource,
  ICO_SIZES,
  MAIN_SOURCE,
  pngSize,
  RENDER_SIZES,
  renderPngs,
  SIZE_SOURCES,
  sourceFor,
  tauriCliPath,
} from "./build.ts";

/** 幅と高さだけを持つ最小の PNG の頭（IHDR まで）。中身の画像は読まない試験に使う */
function fakePng(size: number): Uint8Array {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const v = new DataView(b.buffer);
  v.setUint32(16, size);
  v.setUint32(20, size);
  return b;
}

/** ICO の項目（大きさ・データの位置）を読む */
function readIco(ico: Uint8Array): { size: number; png: Uint8Array }[] {
  const v = new DataView(ico.buffer, ico.byteOffset, ico.byteLength);
  expect(v.getUint16(0, true)).toBe(0);
  expect(v.getUint16(2, true)).toBe(1);
  const n = v.getUint16(4, true);
  return Array.from({ length: n }, (_, i) => {
    const e = 6 + 16 * i;
    const len = v.getUint32(e + 8, true);
    const off = v.getUint32(e + 12, true);
    return { size: ico[e] === 0 ? 256 : ico[e], png: ico.subarray(off, off + len) };
  });
}

/** RGBA 8 ビット・飛び越し無しの PNG を画素の並び（RGBA）に戻す（試験で色と透明を見るため） */
function decodeRgba(png: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const { width, height } = pngSize(png);
  expect([png[24], png[25], png[28]]).toEqual([8, 6, 0]); // ビット深度 8・RGBA・飛び越し無し
  const idat: Uint8Array[] = [];
  for (let p = 8; p < png.length; ) {
    const len = view.getUint32(p);
    const type = String.fromCharCode(...png.subarray(p + 4, p + 8));
    if (type === "IDAT") idat.push(png.subarray(p + 8, p + 8 + len));
    p += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const rgba = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? rgba[y * stride + x - 4] : 0;
      const b = y > 0 ? rgba[(y - 1) * stride + x] : 0;
      const c = x >= 4 && y > 0 ? rgba[(y - 1) * stride + x - 4] : 0;
      const pa = Math.abs(b - c);
      const pb = Math.abs(a - c);
      const pc = Math.abs(a + b - 2 * c);
      const predictor = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter];
      expect(predictor).toBeDefined();
      rgba[y * stride + x] = (line[x] + (predictor ?? 0)) & 0xff;
    }
  }
  return { width, height, rgba };
}

const hex = (r: number, g: number, b: number): string =>
  `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0").toUpperCase()).join("")}`;

/** 使ってよい色（デザイントークン。IC1 の案 B） */
const TOKEN_COLORS = {
  "留紺（brand.primary）": "#1B2A4A",
  "茜（brand.accent）": "#B7282E",
  "胡粉（neutral.base-bg）": "#FFFFFC",
};

describe("buildIco", () => {
  it("PNG をそのまま入れ、256 px は 0 と書く", () => {
    const images = ICO_SIZES.map((size) => ({ size, png: fakePng(size) }));
    const entries = readIco(buildIco(images));
    expect(entries.map((e) => e.size)).toEqual([...ICO_SIZES]);
    entries.forEach((e, i) => expect([...e.png]).toEqual([...images[i].png]));
  });

  it("大きさの違う PNG・重なる大きさ・PNG でないものは拒む", () => {
    expect(() => buildIco([{ size: 16, png: fakePng(32) }])).toThrow();
    expect(() => buildIco([{ size: 16, png: fakePng(16) }, { size: 16, png: fakePng(16) }])).toThrow();
    expect(() => buildIco([{ size: 16, png: new Uint8Array(40) }])).toThrow();
    expect(() => buildIco([{ size: 512, png: fakePng(512) }])).toThrow();
  });
});

describe("大きさごとの元の SVG の選び方（IC1）", () => {
  it("16・24・32・48 px は大きさごとの元、64 px 以上は 256 px の形の元から作る", () => {
    expect(sourceFor(16)).toBe("app-icon-16.svg");
    expect(sourceFor(24)).toBe("app-icon-24.svg");
    expect(sourceFor(32)).toBe("app-icon-32.svg");
    expect(sourceFor(48)).toBe("app-icon-48.svg");
    for (const s of [64, 128, 256, 512, 1024]) expect(sourceFor(s)).toBe(MAIN_SOURCE);
    expect(MAIN_SOURCE).toBe("app-icon.svg");
  });

  it("元ごとにまとめると、すべての大きさがちょうど 1 回ずつ入る", () => {
    const groups = groupBySource(RENDER_SIZES);
    expect(Object.fromEntries(groups)).toEqual({
      "app-icon-16.svg": [16],
      "app-icon-24.svg": [24],
      "app-icon-32.svg": [32],
      "app-icon-48.svg": [48],
      "app-icon.svg": [64, 128, 256, 512, 1024],
    });
    for (const s of ICO_SIZES) expect(RENDER_SIZES).toContain(s);
  });
});

describe("リポジトリのアイコン", () => {
  const repo = join(import.meta.dirname, "..", "..");
  const icons = join(repo, "src-tauri", "icons");
  const sources = [MAIN_SOURCE, ...Object.values(SIZE_SOURCES)];
  const ico = (): { size: number; png: Uint8Array }[] =>
    readIco(new Uint8Array(readFileSync(join(icons, "icon.ico"))));

  it("icon.ico は 16・24・32・48・64・256 px の PNG を持ち、それぞれの大きさが合う", () => {
    const entries = ico();
    expect(entries.map((e) => e.size)).toEqual([...ICO_SIZES]);
    for (const e of entries) expect(pngSize(e.png)).toEqual({ width: e.size, height: e.size });
  });

  it("元の SVG は 5 つ（256 px の形と 16・24・32・48 px）で、フォント・文字の要素・外の資源を使わず、地を塗らない", () => {
    for (const name of sources) {
      const svg = readFileSync(join(icons, name), "utf8");
      expect(svg, name).not.toMatch(/<text|font|<image|href=|url\((?!#m\))/i);
      // フォルダ（縁取りと線）とファイル（外形と折った角、それぞれ縁取りと線）の path
      expect(svg.match(/<path d=/g), name).toHaveLength(6);
      // 塗りは無い（fill はマスクの中の白黒と、線の none だけ）。地の四角はマスクの中だけにある
      const outsideMask = svg.replace(/<defs>[\s\S]*?<\/defs>/, "");
      expect(outsideMask, name).not.toMatch(/<rect/);
      expect(outsideMask.match(/fill="[^"]*"/g)?.every((f) => f === 'fill="none"'), name).toBe(true);
    }
    // RN2 のときの小さい大きさの元は使わない
    expect(existsSync(join(icons, "app-icon-small.svg"))).toBe(false);
  });

  it("元の SVG の線の色はトークンの値だけ（留紺・茜・胡粉）", () => {
    const allowed = Object.values(TOKEN_COLORS);
    for (const name of sources) {
      const svg = readFileSync(join(icons, name), "utf8");
      const strokes = [...svg.matchAll(/stroke="(#[0-9A-Fa-f]{6})"/g)].map((m) => m[1].toUpperCase());
      expect(new Set(strokes), name).toEqual(new Set(allowed));
      expect(svg.match(/#[0-9A-Fa-f]{3,8}\b/g)?.filter((c) => !allowed.includes(c.toUpperCase())), name).toEqual(
        // マスクの中の白黒だけはトークンでない（色としては出ない）
        ["#fff", "#000"],
      );
    }
  });

  it("ICO の各大きさの地は透明で、いちばん多い色はトークンの値（留紺・茜・胡粉）", () => {
    for (const e of ico()) {
      const { width, rgba } = decodeRgba(e.png);
      // 右上と左下の隅は透明（地を塗っていない。左上はフォルダの、右下はファイルの縁取りが小さい大きさでは隅まで届く）
      for (const [x, y] of [
        [width - 1, 0],
        [0, width - 1],
      ]) {
        expect(rgba[(y * width + x) * 4 + 3], `${e.size} px の (${x},${y})`).toBe(0);
      }
      const transparent = rgba.filter((_, i) => i % 4 === 3 && rgba[i] === 0).length;
      expect(transparent / (width * width), `${e.size} px の透明な画素の割合`).toBeGreaterThan(0.3);
      const counts = new Map<string, number>();
      for (let i = 0; i < rgba.length; i += 4) {
        if (rgba[i + 3] !== 255) continue;
        const c = hex(rgba[i], rgba[i + 1], rgba[i + 2]);
        counts.set(c, (counts.get(c) ?? 0) + 1);
      }
      const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([c]) => c);
      expect(new Set(top), `${e.size} px`).toEqual(new Set(Object.values(TOKEN_COLORS)));
    }
  });

  it("icon.ico と PNG の各ファイルは、決まった元の SVG から作ったものと同じ（作り直し忘れ・元の取り違えが無い）", () => {
    const work = mkdtempSync(join(tmpdir(), "earlymd-icons-test-"));
    try {
      const tauriJs = tauriCliPath(repo);
      const rendered = new Map<string, Map<number, Uint8Array>>();
      for (const [name, sizes] of groupBySource(RENDER_SIZES)) {
        rendered.set(name, renderPngs(tauriJs, join(icons, name), sizes, work));
      }
      const expected = (s: number): number[] => [...(rendered.get(sourceFor(s))?.get(s) ?? [])];
      for (const e of ico()) expect([...e.png], `icon.ico の ${e.size} px`).toEqual(expected(e.size));
      for (const [file, s] of [
        ["32x32.png", 32],
        ["128x128.png", 128],
        ["128x128@2x.png", 256],
        ["icon.png", 512],
        ["app-icon.png", 1024],
      ] as const) {
        expect([...readFileSync(join(icons, file))], file).toEqual(expected(s));
      }
      // 小さい大きさは、256 px の形を縮めたものとは違う（大きさごとの元を実際に使っている）
      const shrunk = renderPngs(tauriJs, join(icons, MAIN_SOURCE), Object.keys(SIZE_SOURCES).map(Number), work);
      for (const s of Object.keys(SIZE_SOURCES).map(Number)) {
        const e = ico().find((x) => x.size === s);
        expect(e && [...e.png], `${s} px`).not.toEqual([...(shrunk.get(s) ?? [])]);
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 60_000);
});
