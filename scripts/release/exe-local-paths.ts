// 配布物の exe に手元のフォルダのパスが残っていないかの確かめ（MV3b）。外部通信はしない。package.ps1 が使う。
// Rust のコンパイラは、依存のクレートのソースの絶対パスを panic の場所の情報として exe に残す。build.ps1 がそれを
// --remap-path-prefix で置き換える。この確かめは、置き換えが漏れていないことを、exe のバイト列で確かめる。
//
// 調べるもの（ASCII の大文字・小文字と、区切りの \ と / の違いを問わない）：
//   - Windows の利用者のフォルダの形（`C:\Users\<user>`・`c$\Users\<user>`・`/c/Users/<user>`。<user> は名前）。名前を問わずすべて
//   - 手元の場所：%USERPROFILE%、Cargo の置き場所（CARGO_HOME。無ければ %USERPROFILE%\.cargo）、rustup の置き場所
//     （RUSTUP_HOME。無ければ %USERPROFILE%\.rustup）、CARGO_TARGET_DIR、--repo で渡したリポジトリの場所
// 読み方：UTF-8（日本語などの名前の場所のため）、Latin-1、UTF-16LE・UTF-16BE（それぞれ 1 バイトずらした形も）。
// 手元の場所は、後ろにパスの区切りか、名前に使わない文字（NUL・空白・引用符など）が続くときだけ当たりにする
// （`D:\tools\cargo` を探すときに、別の場所 `D:\tools\cargo-example` で当たらないように）。
//
// 使い方：node scripts/release/exe-local-paths.ts [--repo <リポジトリの場所>] <exe>...
// 当たりがあれば当たりを出して終了コード 1。引数が違う・読めないときは終了コード 2。
import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** 1 つの当たり */
export interface LocalPathFinding {
  /** どの読み方で見つけたか */
  view: string;
  /** どの決まりに当たったか */
  rule: string;
  /** 一致した前後の文字（制御文字は空白にする） */
  excerpt: string;
  /** 同じ決まりと同じ一致の文字（区切りと ASCII の大文字・小文字をならす）が、最初に見つけた読み方で出てきた数 */
  count: number;
}

/**
 * 利用者のフォルダの形：ドライブ（`C:`）・管理共有（`c$`）・Git Bash の形（`/c`）の後に、区切り、`Users`、区切り、名前。
 * 名前は、パスの区切り・空白・引用符・C0 の制御文字の手前まで
 */
// eslint-disable-next-line no-control-regex -- 制御文字で名前を区切るため、わざと C0 の範囲を書く
const USERS_PATH = /(?:[A-Za-z][:$]|(?<![\w.])\/[A-Za-z])[\\/]+Users[\\/]+[^\\/\s"'`<>|*?:;,()[\]{}\x00-\x1f]+/gi;

/** 短すぎる場所（`C:\` など）は、exe のほかのバイトと偶然に一致するので調べない */
const MIN_ROOT_LENGTH = 6;

/** 比べるための形：ASCII の英字を小文字にし、\ を / にする（1 文字ずつ置き換えるので、長さと位置が変わらない） */
const normalize = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase()).replace(/\\/g, "/");
const normalizeRoot = (s: string): string => normalize(s).replace(/\/+$/, "");

function padEven(bytes: Buffer): Buffer {
  return bytes.length % 2 === 0 ? Buffer.from(bytes) : Buffer.concat([bytes, Buffer.alloc(1)]);
}

/** exe のバイト列の読み方 */
export function views(bytes: Buffer): [string, string][] {
  return [
    ["UTF-8", bytes.toString("utf8")],
    ["Latin-1", bytes.toString("latin1")],
    ["UTF-16LE", padEven(bytes).toString("utf16le")],
    ["UTF-16LE・1 バイトずらす", padEven(bytes.subarray(1)).toString("utf16le")],
    ["UTF-16BE", padEven(bytes).swap16().toString("utf16le")],
    ["UTF-16BE・1 バイトずらす", padEven(bytes.subarray(1)).swap16().toString("utf16le")],
  ];
}

function excerptOf(text: string, start: number, end: number): string {
  return text
    .slice(Math.max(0, start - 20), Math.min(text.length, end + 40))
    .replace(/[\x00-\x1f\x7f]/g, " ") // eslint-disable-line no-control-regex -- 制御文字を空白にする
    .trim();
}

/**
 * 場所の名前の終わりになる文字：区切り（\ は / にならしてある）、C0 の制御文字（NUL を含む）、空白、引用符、
 * Windows のファイル名に使えない文字（< > : | ? *）、読めないバイト（U+FFFD）。ほかの文字（+ @ など）は名前の続きとみなす
 */
// eslint-disable-next-line no-control-regex -- 制御文字で名前を区切るため、わざと C0 の範囲を書く
const NAME_ENDS = /[/\x00-\x1f\s"'`<>:|?*\ufffd]/u;

/** at の位置で場所の名前が切れる（文字列の終わりか、名前の終わりになる文字） */
function endsAtBoundary(text: string, at: number): boolean {
  return at >= text.length || NAME_ENDS.test(text[at]);
}

/** バイト列の中の、手元のフォルダのパスの当たり。roots は手元の場所（空と短すぎるものは使わない） */
export function localPathFindings(bytes: Buffer, roots: readonly string[]): LocalPathFinding[] {
  const wanted = [...new Set(roots.map(normalizeRoot).filter((r) => r.length >= MIN_ROOT_LENGTH))];
  const found: LocalPathFinding[] = [];
  const seen = new Map<string, LocalPathFinding>();
  const add = (view: string, rule: string, text: string, start: number, end: number): void => {
    const key = `${rule}\u0000${normalize(text.slice(start, end)).replace(/\/+/g, "/")}`;
    const before = seen.get(key);
    if (before !== undefined) {
      if (before.view === view) before.count++;
      return;
    }
    const f = { view, rule, excerpt: excerptOf(text, start, end), count: 1 };
    seen.set(key, f);
    found.push(f);
  };
  for (const [view, text] of views(bytes)) {
    for (const m of text.matchAll(USERS_PATH)) add(view, "利用者のフォルダ", text, m.index, m.index + m[0].length);
    // 1 文字ずつの置き換えなので、位置は元の文字列と同じ
    const flat = normalize(text);
    for (const root of wanted) {
      for (let at = flat.indexOf(root); at !== -1; at = flat.indexOf(root, at + 1)) {
        if (!endsAtBoundary(flat, at + root.length)) continue;
        add(view, `手元の場所（${root}）`, text, at, at + root.length);
      }
    }
  }
  return found;
}

/** 環境変数とリポジトリの場所から、調べる手元の場所を作る */
export function localRoots(env: NodeJS.ProcessEnv, repo: string | undefined): string[] {
  const roots: string[] = [];
  const profile = env.USERPROFILE ?? "";
  if (profile !== "") roots.push(profile);
  const cargoHome = env.CARGO_HOME ?? "";
  roots.push(cargoHome !== "" ? cargoHome : profile !== "" ? join(profile, ".cargo") : "");
  const rustupHome = env.RUSTUP_HOME ?? "";
  roots.push(rustupHome !== "" ? rustupHome : profile !== "" ? join(profile, ".rustup") : "");
  if ((env.CARGO_TARGET_DIR ?? "") !== "") roots.push(resolve(env.CARGO_TARGET_DIR ?? ""));
  if (repo !== undefined) roots.push(resolve(repo));
  return roots.filter((r) => r !== "");
}

/** 引数：[--repo <場所>] <exe>... */
export function parseArgs(argv: readonly string[]): { repo: string | undefined; files: string[] } {
  let repo: string | undefined;
  const files: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--repo") {
      const v = argv[++i];
      if (v === undefined || v === "") throw new Error("--repo の後に場所が要る");
      repo = v;
    } else files.push(argv[i]);
  }
  if (files.length === 0) throw new Error("使い方：node scripts/release/exe-local-paths.ts [--repo <リポジトリの場所>] <exe>...");
  return { repo, files };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let args: { repo: string | undefined; files: string[] };
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(2);
  }
  const roots = localRoots(process.env, args.repo);
  let total = 0;
  for (const file of args.files) {
    let found: LocalPathFinding[];
    try {
      found = localPathFindings(readFileSync(file), roots);
    } catch (e) {
      console.error(`NG 読めない：${file}（${e instanceof Error ? e.message : String(e)}）`);
      process.exit(2);
    }
    total += found.length;
    for (const f of found) console.log(`NG ${basename(file)} [${f.rule}（${f.view}）・${f.count} か所] ${f.excerpt}`);
    console.log(`${basename(file)}：手元のフォルダのパスの当たり ${found.length} 件（調べた手元の場所 ${roots.length} か所）`);
  }
  process.exit(total === 0 ? 0 : 1);
}
