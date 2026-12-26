// アイコンの画像（src-tauri/icons/）を、元の SVG から作り直す（RN2・IC1。設計書 14.1.7）。外部通信はしない。
//
// 使い方（リポジトリ直下、Node.js 24 以上）：
//   node scripts/icons/build.ts
//
// - 元（IC1、2026-12-19。案 B）：フォルダ（留紺）とファイル（茜）の線画に、胡粉の縁取り。背景は透明。
//   - src-tauri/icons/app-icon.svg：256 px の形。64 px 以上はこの形を縮める。
//   - src-tauri/icons/app-icon-16.svg・-24・-32・-48：小さい大きさごとに画素の格子に合わせて描き分けた形。
//     ICO の同じ大きさの項目をここから作る（32 px の元は 32x32.png にも使う。SIZE_SOURCES。RN2 の初めの SMALL_SIZES と同じ考え）。
//   どれも path だけで描いてあり、フォントを使わない。
// - 各大きさの PNG は `tauri icon`（開発時の依存 @tauri-apps/cli。同梱されていて通信しない）で SVG から作る。
// - icon.ico は、16・24・32・48・64・256 px を PNG のまま入れた ICO に組み立てる（今までの icon.ico と同じ 6 つの大きさ）。
// - ほかに 32x32.png・128x128.png・128x128@2x.png（256 px）・icon.png（512 px）・app-icon.png（1024 px）を作る。
//   32x32.png は ICO の 32 px と同じ（app-icon-32.svg から作る）。
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
/** ICO に入れる 1 つの画像（PNG のバイト列と、その一辺の大きさ） */
export interface IcoImage {
  size: number;
  png: Uint8Array;
}

/** PNG の幅と高さ（IHDR）を読む。PNG でなければ例外 */
export function pngSize(png: Uint8Array): { width: number; height: number } {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (png.length < 24 || sig.some((b, i) => png[i] !== b)) throw new Error("PNG ではない");
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/** PNG を入れた ICO を作る。大きさは 1〜256 の正方形で、重ならないこと */
export function buildIco(images: readonly IcoImage[]): Uint8Array {
  const seen = new Set<number>();
  for (const { size, png } of images) {
    const { width, height } = pngSize(png);
    if (width !== size || height !== size) throw new Error(`${size} px の画像の大きさが ${width}x${height}`);
    if (size < 1 || size > 256) throw new Error(`ICO に入らない大きさ：${size}`);
    if (seen.has(size)) throw new Error(`大きさが重なっている：${size}`);
    seen.add(size);
  }
  const headerSize = 6 + 16 * images.length;
  const total = headerSize + images.reduce((n, i) => n + i.png.length, 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint16(0, 0, true); // 予約
  view.setUint16(2, 1, true); // 1 = アイコン
  view.setUint16(4, images.length, true);
  let offset = headerSize;
  images.forEach(({ size, png }, i) => {
    const e = 6 + 16 * i;
    out[e] = size === 256 ? 0 : size; // 256 は 0 と書く
    out[e + 1] = size === 256 ? 0 : size;
    out[e + 2] = 0; // パレットの色数（使わない）
    out[e + 3] = 0;
    view.setUint16(e + 4, 1, true); // 色の面
    view.setUint16(e + 6, 32, true); // 1 画素のビット数
    view.setUint32(e + 8, png.length, true);
    view.setUint32(e + 12, offset, true);
    out.set(png, offset);
    offset += png.length;
  });
  return out;
}

/** ICO に入れる大きさ（今までの icon.ico と同じ） */
export const ICO_SIZES = [16, 24, 32, 48, 64, 256] as const;

/** 大きさの決まった元の SVG（src-tauri/icons/ の中の名前）。ここに無い大きさは MAIN_SOURCE から作る */
export const SIZE_SOURCES: Readonly<Record<number, string>> = {
  16: "app-icon-16.svg",
  24: "app-icon-24.svg",
  32: "app-icon-32.svg",
  48: "app-icon-48.svg",
};
/** 64 px 以上の元（256 px の形） */
export const MAIN_SOURCE = "app-icon.svg";
/** 作る PNG の大きさ（ICO の項目と、別のファイルにする 128・512・1024 px） */
export const RENDER_SIZES = [16, 24, 32, 48, 64, 128, 256, 512, 1024] as const;

/** その大きさの PNG を作る元の SVG の名前 */
export function sourceFor(size: number): string {
  return SIZE_SOURCES[size] ?? MAIN_SOURCE;
}

/** 元の SVG ごとに、そこから作る大きさをまとめる（元の名前 → 大きさの並び） */
export function groupBySource(sizes: readonly number[]): Map<string, number[]> {
  const groups = new Map<string, number[]>();
  for (const s of sizes) {
    const name = sourceFor(s);
    groups.set(name, [...(groups.get(name) ?? []), s]);
  }
  return groups;
}

/** `tauri icon` で 1 つの SVG から指定の大きさの PNG を作る（work の下の一時フォルダに出す） */
export function renderPngs(tauriJs: string, svg: string, sizes: readonly number[], work: string): Map<number, Uint8Array> {
  const out = mkdtempSync(join(work, "png-"));
  const r = spawnSync(process.execPath, [tauriJs, "icon", svg, "-o", out, "-p", sizes.join(",")], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`tauri icon が失敗した（${svg}）：${r.stderr || r.stdout}`);
  return new Map(sizes.map((s) => [s, new Uint8Array(readFileSync(join(out, `${s}x${s}.png`)))]));
}

/** @tauri-apps/cli の入口（リポジトリの node_modules の中） */
export function tauriCliPath(repo: string): string {
  return createRequire(join(repo, "package.json")).resolve("@tauri-apps/cli/tauri.js");
}

function main(): void {
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const icons = join(repo, "src-tauri", "icons");
  const tauriJs = tauriCliPath(repo);
  const work = mkdtempSync(join(tmpdir(), "earlymd-icons-"));
  try {
    const pngs = new Map<number, Uint8Array>();
    for (const [name, sizes] of groupBySource(RENDER_SIZES)) {
      for (const [s, png] of renderPngs(tauriJs, join(icons, name), sizes, work)) pngs.set(s, png);
    }
    const pick = (s: number): Uint8Array => {
      const png = pngs.get(s);
      if (!png) throw new Error(`${s} px の画像が無い`);
      return png;
    };
    const files: [string, Uint8Array][] = [
      ["32x32.png", pick(32)],
      ["128x128.png", pick(128)],
      ["128x128@2x.png", pick(256)],
      ["icon.png", pick(512)],
      ["app-icon.png", pick(1024)],
      ["icon.ico", buildIco(ICO_SIZES.map((size) => ({ size, png: pick(size) })))],
    ];
    for (const [name, bytes] of files) {
      const tmp = join(work, name);
      writeFileSync(tmp, bytes);
      copyFileSync(tmp, join(icons, name));
      console.log(`${name}（${bytes.length} バイト）`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
