/**
 * ファイルモードのタブの名前（設計書 12.6.6）。
 *
 * ファイル名（拡張子 `.md` を除く）。同じ名前のタブが複数あれば、見分けられるまで親のフォルダの名前を後ろから足して
 * 「名前 — フォルダ」の形にする（`README — docs`、それでも同じなら `README — app\docs`。ドライブまで同じなら絶対パス）。
 */
import { vaultPathKey } from "../ipc/path";

/** 絶対パスを要素に分ける（区切りは `\` と `/`） */
function parts(path: string): string[] {
  return path.split(/[\\/]+/).filter((p) => p !== "");
}

/** ファイル名から拡張子 `.md` を除く */
export function stem(name: string): string {
  return /\.md$/i.test(name) ? name.slice(0, -3) : name;
}

/** ファイル名（拡張子 `.md` を除く） */
export function fileTabBase(path: string): string {
  const p = parts(path);
  return stem(p[p.length - 1] ?? path);
}

/** タブの名前の一覧（パス → 名前）。同じ名前のものにはフォルダ名を足す */
export function fileTabLabels(paths: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  const groups = new Map<string, string[]>();
  for (const path of paths) {
    const key = vaultPathKey(fileTabBase(path));
    const list = groups.get(key) ?? [];
    if (!list.some((p) => vaultPathKey(p) === vaultPathKey(path))) list.push(path);
    groups.set(key, list);
  }
  for (const list of groups.values()) {
    if (list.length === 1) {
      const only = list[0];
      if (only !== undefined) out.set(only, fileTabBase(only));
      continue;
    }
    const split = list.map((p) => parts(p).slice(0, -1));
    const maxDepth = Math.max(...split.map((s) => s.length));
    let depth = 1;
    for (; depth <= maxDepth; depth++) {
      const suffixes = split.map((s) => vaultPathKey(s.slice(-depth).join("\\")));
      if (new Set(suffixes).size === suffixes.length) break;
    }
    list.forEach((path, i) => {
      const folders = split[i] ?? [];
      const base = fileTabBase(path);
      if (depth > maxDepth || depth >= folders.length) {
        out.set(path, `${base} — ${path}`);
      } else {
        out.set(path, `${base} — ${folders.slice(-depth).join("\\")}`);
      }
    });
  }
  return out;
}
