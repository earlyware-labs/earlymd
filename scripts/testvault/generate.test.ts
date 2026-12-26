// 試験用の Vault の生成（Q1・Q4）：同じ種なら同じ中身、件数の指定、書き方・改行の種類を一通り含むこと、リポジトリの中に作らないこと
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildVault, DEFAULT_COUNT, EDIT_FIXTURES, FIXED_NOTE_COUNT, PROJECT_ROOT, renameLinkerBody, writeVault, type VaultFiles } from "./generate.ts";

const notesOf = (files: VaultFiles) => [...files.keys()].filter((p) => p.endsWith(".md") && !p.startsWith(".obsidian/"));
const text = (files: VaultFiles, path: string) => {
  const b = files.get(path);
  if (b === undefined) throw new Error(`無い：${path}`);
  return b.toString("utf8");
};

/** バイト列の改行の種類 */
function eolKinds(b: Buffer): { crlf: number; lf: number; cr: number } {
  const s = b.toString("latin1");
  const crlf = (s.match(/\r\n/g) ?? []).length;
  return { crlf, lf: (s.match(/\n/g) ?? []).length - crlf, cr: (s.match(/\r/g) ?? []).length - crlf };
}
const hasBom = (b: Buffer) => b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf;

describe("buildVault", () => {
  const vault = buildVault({ count: DEFAULT_COUNT, seed: 1 });

  it("同じ種なら同じパス・同じバイト列、違う種なら違う中身", () => {
    const again = buildVault({ count: DEFAULT_COUNT, seed: 1 });
    expect([...again.keys()]).toEqual([...vault.keys()]);
    for (const [path, bytes] of vault) expect(again.get(path)?.equals(bytes), path).toBe(true);
    const other = buildVault({ count: DEFAULT_COUNT, seed: 2 });
    expect([...other.keys()]).not.toEqual([...vault.keys()]);
  });

  it("ノートの件数は count どおり（.obsidian の中を除く）。5,000 件も作れる。固定のノートより少なくはできない", () => {
    expect(notesOf(vault)).toHaveLength(DEFAULT_COUNT);
    expect(notesOf(buildVault({ count: 5000, seed: 1 }))).toHaveLength(5000);
    expect(notesOf(buildVault({ count: FIXED_NOTE_COUNT, seed: 1 }))).toHaveLength(FIXED_NOTE_COUNT);
    expect(() => buildVault({ count: FIXED_NOTE_COUNT - 1, seed: 1 })).toThrow();
    expect(() => buildVault({ count: 100.5, seed: 1 })).toThrow();
    expect(() => buildVault({ count: Number.NaN, seed: 1 })).toThrow();
  });

  it("Obsidian のよく使う書き方を一通り含む", () => {
    const all = notesOf(vault).map((p) => text(vault, p)).join("\n");
    const want: [string, RegExp][] = [
      ["フロントマターのタグ・別名", /^---\n[\s\S]*?aliases:[\s\S]*?tags:/m],
      ["Wiki リンクの別名", /\[\[[^\]|]+\|[^\]]+\]\]/],
      ["Wiki リンクの見出し", /\[\[[^\]#]+#[^\]^]+\]\]/],
      ["ブロック参照", /\[\[[^\]]*#\^[\w-]+\]\]/],
      ["ブロック ID", / \^block-1$/m],
      ["埋め込み", /!\[\[[^\]]+\]\]/],
      ["Markdown リンクの % エンコード", /\]\([^)]*%[0-9A-F]{2}[^)]*\)/],
      ["Markdown リンクの <...>", /\]\(<[^>]+>\)/],
      ["参照形式のリンク", /^\[ref1\]: /m],
      ["階層タグ", /#階層\/子\/孫/],
      ["タスクリスト", /^\s*- \[[ xX]\] /m],
      ["表", /^\|[-: |]+\|$/m],
      ["フェンスのコード", /^```python$/m],
      ["~~~ のコード", /^~~~yaml$/m],
      ["インデントのコード", /^ {4}インデントのコードブロック$/m],
      ["Mermaid", /^```mermaid$/m],
      ["コールアウト", /^> \[!note\]$/m],
      ["脚注", /^\[\^1\]: /m],
      ["インライン数式", /\$E = mc\^2\$/],
      ["ブロック数式", /^\$\$$/m],
      ["生の HTML", /<details>/],
      ["コメント %%", /%%行内のコメント%%/],
      ["絵文字（ZWJ）", /👨\u200d👩\u200d👧\u200d👦/],
      ["結合文字", /か\u3099/],
    ];
    for (const [name, re] of want) expect(re.test(all.replace(/\r\n?/g, "\n")), name).toBe(true);
  });

  it("改行（LF・CRLF・混在・孤立した CR）・BOM・末尾の改行・空のノート・不正な UTF-8 を含む（固定のノートと乱数のノートの両方）", () => {
    const random = notesOf(vault).filter((p) => p.startsWith("ノート/") && p !== "ノート/索引.md");
    const kinds = random.map((p) => eolKinds(vault.get(p) as Buffer));
    expect(kinds.some((k) => k.crlf > 0 && k.lf === 0)).toBe(true);
    expect(kinds.some((k) => k.lf > 0 && k.crlf === 0)).toBe(true);
    expect(kinds.some((k) => k.lf > 0 && k.crlf > 0)).toBe(true);
    expect(random.some((p) => hasBom(vault.get(p) as Buffer))).toBe(true);
    expect(random.some((p) => !(vault.get(p) as Buffer).toString("latin1").endsWith("\n"))).toBe(true);
    // 孤立した CR は乱数のノートでは稀なので、件数の多い Vault で確かめる
    const big = buildVault({ count: 2000, seed: 1 });
    expect(notesOf(big).filter((p) => p.startsWith("ノート/")).some((p) => eolKinds(big.get(p) as Buffer).cr > 0)).toBe(true);

    expect(eolKinds(vault.get(EDIT_FIXTURES.loneCr) as Buffer).cr).toBe(1);
    expect(vault.get("特殊/空.md")?.length).toBe(0);
    expect(hasBom(vault.get("改行/BOMと本文のFEFF.md") as Buffer)).toBe(true);
    expect((vault.get("改行/BOMと本文のFEFF.md") as Buffer).subarray(3, 6).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true);
    expect(() => new TextDecoder("utf-8", { fatal: true }).decode(vault.get(EDIT_FIXTURES.invalidUtf8))).toThrow();
    expect(text(vault, "特殊/長い行.md").split("\n").some((l) => l.length > 10000)).toBe(true);
    expect(text(vault, "特殊/長いノート.md").split("\n").length).toBeGreaterThan(4000);
  });

  it("添付・.obsidian・深いフォルダ・空白や記号を含む名前がある", () => {
    const paths = [...vault.keys()];
    for (const ext of ["png", "jpg", "pdf", "svg", "mp3", "canvas"]) expect(paths.some((p) => p.startsWith("attachments/") && p.endsWith(`.${ext}`)), ext).toBe(true);
    expect(vault.get("attachments/画像.png")?.subarray(1, 4).toString("latin1")).toBe("PNG");
    expect(vault.get("attachments/資料.pdf")?.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(() => JSON.parse(text(vault, ".obsidian/app.json"))).not.toThrow();
    expect(paths).toContain(".obsidian/plugins/sample-plugin/README.md");
    expect(paths.some((p) => p.split("/").length >= 12)).toBe(true);
    expect(paths.some((p) => /[ &()'+,;=@!~%]/.test(p) && p.endsWith(".md"))).toBe(true);
    // Windows で使えない文字を名前に使わない
    for (const p of paths) for (const part of p.split("/")) expect(/[<>:"\\|?*]/.test(part) || /[. ]$/.test(part), p).toBe(false);
  });

  it("Q1 の編集の対象がすべてあり、名前変更のリンク元はリンク先の名前でリンクする（コードの中は変えない）", () => {
    for (const [key, path] of Object.entries(EDIT_FIXTURES)) {
      if (key !== "renameNewName") expect(vault.has(path), path).toBe(true);
    }
    const after = renameLinkerBody("改名後");
    expect(after).toContain("[[改名後|表示名]]");
    expect(after).toContain("`[[改名前]]`");
    expect(after.match(/改名後/g)).toHaveLength(5);
  });
});

describe("writeVault", () => {
  it("一時フォルダにバイト列どおり書く。リポジトリの中・空でないフォルダには書かない", () => {
    const files = buildVault({ count: FIXED_NOTE_COUNT, seed: 3 });
    const dir = mkdtempSync(join(tmpdir(), "earlymd-testvault-test-"));
    try {
      writeVault(dir, files);
      for (const [path, bytes] of files) expect(readFileSync(join(dir, ...path.split("/"))).equals(bytes), path).toBe(true);
      expect(() => writeVault(dir, files)).toThrow(/空でない/);
      expect(() => writeVault(join(PROJECT_ROOT, "tmp-testvault"), files)).toThrow(/リポジトリの中/);
      expect(() => writeVault(PROJECT_ROOT, files)).toThrow(/リポジトリの中/);
      expect(readdirSync(PROJECT_ROOT)).not.toContain("tmp-testvault");
      // 空のフォルダには書ける
      const empty = join(dir, "..", `${dir.split(/[\\/]/).pop()}-empty`);
      rmSync(empty, { recursive: true, force: true });
      writeVault(empty, new Map([["a.md", Buffer.from("a")]]));
      expect(readFileSync(join(empty, "a.md"), "utf8")).toBe("a");
      rmSync(empty, { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
