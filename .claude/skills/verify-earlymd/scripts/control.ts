// 開発ビルドの EarlyMD を、使い捨てのフォルダーで起動し、CDP で操作し、証拠を取り、止める（verify-earlymd）。
// 使い方は SKILL.md。Node.js の標準の機能と、同じフォルダーの native.ps1 だけを使う。
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { deflateSync } from "node:zlib";

const SCRIPTS = dirname(fileURLToPath(import.meta.url));
const SKILL = dirname(SCRIPTS);
const REPO = resolve(SKILL, "..", "..", "..");
const ARTIFACTS = join(SKILL, "artifacts");
const TMP = realpathSync.native(tmpdir());
const RUN_PREFIX = "earlymd-verify-";
const VITE_PORT = 1420;
const VAULT = "verify-vault";
const VAULT_2 = "verify-vault-2";
/** ドロップで渡すファイルの置き場所（ノート保管フォルダの外） */
const INCOMING = "incoming";
const MODES = ["vault", "welcome", "file"] as const;

type Mode = (typeof MODES)[number];
interface Proc { pid: number; ppid: number; exe: string; created: string; command: string }
interface Tracked { pid: number; created: string }
interface Run {
  id: string; mode: Mode; dir: string; startedAt: string; builtAt: string | null;
  vite: Tracked | null; app: Tracked | null; keeper: Tracked | null; owned: Tracked[];
  cdpPort: number | null; feature: string; entry: string;
  /** compose が最後に出した、まだ確定していない文字。変換中でなければ null */
  composing?: string | null;
}
interface Target { id: string; type: string; title: string; url: string; webSocketDebuggerUrl: string }
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Opts = Record<string, string | undefined>;

class Failure extends Error {}
const fail = (message: string): never => { throw new Failure(message); };
function isRunning(pid: number): boolean { try { process.kill(pid, 0); return true; } catch { return false; } }
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
async function until<T>(what: string, timeoutMs: number, probe: () => Promise<T | null | false>): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null && value !== false) return value as T;
    if (Date.now() > end) return fail(`${timeoutMs / 1000} 秒待っても次の状態にならない: ${what}`);
    await sleep(150);
  }
}

// ── 実行の記録 ──
const runDir = (id: string): string => join(TMP, RUN_PREFIX + id);
const dataDir = (run: Run): string => join(run.dir, "data");
const vaultDir = (run: Run): string => join(run.dir, VAULT);
const exePath = (run: Run): string => join(run.dir, "earlymd-verify.exe");
const evidenceRoot = (id: string): string => join(ARTIFACTS, id);
function evidenceDir(run: Run): string {
  const dir = join(evidenceRoot(run.id), run.feature);
  mkdirSync(dir, { recursive: true });
  return dir;
}
function saveRun(run: Run): void { writeFileSync(join(run.dir, "run.json"), JSON.stringify(run, null, 2)); }
function loadRun(id: string | undefined): Run {
  if (id === undefined || !/^\d{8}-\d{6}-[0-9a-f]{4}$/.test(id)) return fail("--run <実行 ID> が要る（launch が最初の行に出した値）");
  const file = join(runDir(id), "run.json");
  if (!existsSync(file)) return fail(`実行 ${id} は無い（起動していないか、もう stop した）`);
  const run = JSON.parse(readFileSync(file, "utf8")) as Run;
  if (run.id !== id || run.dir !== runDir(id)) return fail("run.json の中身が実行 ID と合わない");
  return run;
}

/** 証拠と出力に、ユーザーの名前を含むパスを残さない */
function redact(text: string, id: string): string {
  let out = text;
  for (const [path, label] of [[runDir(id), "<RUN>"], [REPO, "<REPO>"], [TMP, "<TMP>"], [homedir(), "<HOME>"]] as const) {
    for (const form of [path.replaceAll("\\", "\\\\\\\\"), path.replaceAll("\\", "\\\\"), path, path.replaceAll("\\", "/")]) {
      out = out.replace(new RegExp(form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), label);
    }
  }
  return out.replace(/([\\/]Users[\\/]+)[^\\/\s"'<>]+/gi, "$1<USER>");
}
let logId: string | null = null;
let logged = "";
function print(text: string): void {
  const line = logId === null ? text : redact(text, logId);
  logged += `${line}\n`;
  process.stdout.write(`${line}\n`);
}

// ── Windows ──
function native(action: string, args: readonly string[] = []): Json[] {
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(SCRIPTS, "native.ps1"), "-Action", action, ...args],
    { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) return fail(`native.ps1 ${action} が失敗した: ${(r.stderr || r.stdout).trim().split("\n").slice(0, 3).join(" ")}`);
  return JSON.parse(r.stdout) as Json[];
}
const processes = (): Proc[] => native("processes") as unknown as Proc[];
const listeners = (): { port: number; pid: number }[] => native("listeners") as unknown as { port: number; pid: number }[];
const alive = (all: readonly Proc[], t: Tracked | null): Proc | null => all.find((p) => t !== null && p.pid === t.pid && p.created === t.created) ?? null;
function track(pid: number | undefined): Tracked {
  const p = processes().find((x) => x.pid === pid);
  return p ? { pid: p.pid, created: p.created } : fail("起動したプロセスがすぐに終わった");
}
/** root と、その子孫（PID の使い回しを避けるため、親より後にできたものだけ） */
function family(all: readonly Proc[], root: Proc): Proc[] {
  const out = [root];
  for (const parent of out) {
    out.push(...all.filter((p) => p.ppid === parent.pid && p.created >= parent.created && !out.includes(p)));
  }
  return out;
}

/** 起動する node に付ける印（プロセスの題）。run.json に PID を書く前に止められても、実行 ID で見分けられる */
const mark = (run: Run): string => `--title=${RUN_PREFIX}${run.id}`;
/** この実行が起動したものを run.json に記録し、今も動いているものを返す */
function own(run: Run): Proc[] {
  const all = processes();
  // 実行 ID（乱数を含む）が実行ファイルの場所かコマンドラインにあり、この実行より後に始まったものだけを、起動したものとみなす
  const marked = all.filter((p) => Date.parse(p.created) >= Date.parse(run.startedAt) && (
    p.exe.toLowerCase() === exePath(run).toLowerCase()
    || (p.exe.toLowerCase() === process.execPath.toLowerCase() && p.command.includes(`${mark(run)} `))
    || (/\\msedgewebview2\.exe$/i.test(p.exe) && p.command.toLowerCase().includes(dataDir(run).toLowerCase() + sep))));
  const known = [run.app, run.keeper, run.vite, ...run.owned].flatMap((t) => alive(all, t) ?? []);
  const live = [...new Set([...known, ...marked].flatMap((r) => family(all, r)))].filter((p) => p.pid !== process.pid);
  for (const p of live) if (!run.owned.some((t) => t.pid === p.pid && t.created === p.created)) run.owned.push({ pid: p.pid, created: p.created });
  saveRun(run);
  return live;
}
/** native.ps1 に渡す操作の相手。作成日時も合うときだけ操作する */
const target = (t: Tracked): string[] => ["-AppPid", String(t.pid), "-Created", t.created];

// ── CDP ──
class Cdp {
  readonly #ws: WebSocket;
  readonly #waiting = new Map<number, (m: { result?: Json; error?: { message: string } }) => void>();
  #id = 0;
  onEvent: (method: string, params: Json) => void = () => {};
  onClose: () => void = () => {};
  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data)) as { id?: number; method?: string; params?: Json; result?: Json; error?: { message: string } };
      if (m.id === undefined) this.onEvent(m.method ?? "", m.params ?? null);
      else { this.#waiting.get(m.id)?.(m); this.#waiting.delete(m.id); }
    };
    ws.onclose = () => {
      for (const w of this.#waiting.values()) w({ error: { message: "CDP の接続が切れた" } });
      this.#waiting.clear();
      this.onClose();
    };
  }
  static async open(url: string): Promise<Cdp> {
    const ws = new WebSocket(url);
    await new Promise<void>((done, bad) => { ws.onopen = () => done(); ws.onerror = () => bad(new Failure("CDP に接続できない")); });
    return new Cdp(ws);
  }
  async send<T>(method: string, params: Json = {}): Promise<T> {
    const id = ++this.#id;
    const m = await new Promise<{ result?: Json; error?: { message: string } }>((done) => {
      this.#waiting.set(id, done);
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
    return m.error ? fail(`${method}: ${m.error.message}`) : (m.result as T);
  }
  async eval<T>(expression: string): Promise<T> {
    const r = await this.send<{ result: { value?: Json }; exceptionDetails?: { text: string; exception?: { description?: string } } }>(
      "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) return fail(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value as T;
  }
  close(): void { this.#ws.close(); }
}
const portFileOf = (run: Run): string => join(dataDir(run), "EBWebView", "EBWebView", "DevToolsActivePort");
async function targets(run: Run): Promise<Target[]> {
  if (run.cdpPort === null || !existsSync(portFileOf(run))) return fail("CDP のポートが分からない");
  // この実行の WebView2 が自分のデータフォルダーに書いた識別子と、ポートの応答が同じときだけつなぐ
  const [port, browser] = readFileSync(portFileOf(run), "utf8").split("\n").map((l) => l.trim());
  const version = (await (await fetch(`http://127.0.0.1:${run.cdpPort}/json/version`)).json()) as { webSocketDebuggerUrl?: string };
  if (Number(port) !== run.cdpPort || !browser || !version.webSocketDebuggerUrl?.endsWith(browser)) return fail("CDP のポートの相手が、この実行の WebView2 ではない");
  const list = (await (await fetch(`http://127.0.0.1:${run.cdpPort}/json`)).json()) as Target[];
  return list.filter((t) => t.type === "page" && t.url.startsWith(`http://localhost:${VITE_PORT}/`));
}
/** --window（main か file）のページ。省くと、開いているウィンドウが 1 つのときだけそれを使う */
async function page(run: Run, window: string | undefined, timeoutMs = 0): Promise<Cdp> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try { return await findPage(run, window); } catch (e) {
      if (!(e instanceof NotYet) || Date.now() > end) throw e;
      await sleep(150);
    }
  }
}
/** ウィンドウがまだ無いか、描画の途中 */
class NotYet extends Failure {}
async function findPage(run: Run, window: string | undefined): Promise<Cdp> {
  const found: { kind: string; cdp: Cdp }[] = [];
  for (const t of await targets(run)) {
    const cdp = await Cdp.open(t.webSocketDebuggerUrl);
    const kind = await cdp.eval<string>("document.querySelector('.shell.file-mode') ? 'file' : document.querySelector('.shell') ? 'main' : 'loading'");
    found.push({ kind, cdp });
  }
  const hits = window === undefined ? found : found.filter((f) => f.kind === window);
  for (const f of found) if (hits.length !== 1 || f !== hits[0]) f.cdp.close();
  if (hits.length !== 1) {
    const message = `操作するウィンドウを決められない（あるもの: ${found.map((f) => f.kind).join(", ") || "なし"}）。--window main か --window file を付ける`;
    throw hits.length === 0 || found.some((f) => f.kind === "loading") ? new NotYet(message) : new Failure(message);
  }
  return hits[0].cdp;
}

// ── 要素の指定 ──
const LOCATOR = "--role と --name（完全一致）、--css、--text（部分一致。--exact で完全一致）、--within（CSS）、--index（0 から）";
const VISIBLE = "const r=e.getBoundingClientRect(),s=getComputedStyle(e);if(!(r.width>0&&r.height>0&&s.visibility!=='hidden'))return false;";
function describe(o: Opts): string {
  return ["role", "name", "css", "text", "within", "index"].flatMap((k) => (o[k] === undefined ? [] : [`--${k} ${o[k]}`])).concat(o.exact === undefined ? [] : ["--exact"]).join(" ");
}
async function locate(cdp: Cdp, o: Opts): Promise<string[]> {
  let objects: string[];
  if (o.role !== undefined || o.name !== undefined) {
    if (o.css !== undefined) return fail("--css は --role・--name と一緒に使えない（--within を使う）");
    const root = await cdp.send<{ result: { objectId: string } }>("Runtime.evaluate", { expression: "document" });
    const q: { [key: string]: Json } = { objectId: root.result.objectId };
    if (o.role !== undefined) q.role = o.role;
    if (o.name !== undefined) q.accessibleName = o.name;
    const r = await cdp.send<{ nodes: { ignored: boolean; backendDOMNodeId?: number }[] }>("Accessibility.queryAXTree", q);
    objects = [];
    for (const n of r.nodes) {
      if (n.ignored || n.backendDOMNodeId === undefined) continue;
      const node = await cdp.send<{ object: { objectId: string } }>("DOM.resolveNode", { backendNodeId: n.backendDOMNodeId });
      objects.push(node.object.objectId);
    }
  } else {
    const css = o.css ?? (o.text === undefined ? fail(`要素の指定が要る: ${LOCATOR}`) : "body");
    const r = await cdp.send<{ result: { objectId: string }; exceptionDetails?: Json }>("Runtime.evaluate", { expression: `[...document.querySelectorAll(${JSON.stringify(css)})]` });
    if (r.exceptionDetails) return fail(`CSS セレクターが正しくない: ${css}`);
    const props = await cdp.send<{ result: { name: string; value?: { objectId?: string } }[] }>("Runtime.getProperties", { objectId: r.result.objectId, ownProperties: true });
    objects = props.result.flatMap((p) => (/^\d+$/.test(p.name) && p.value?.objectId ? [p.value.objectId] : []));
  }
  const kept: string[] = [];
  for (const objectId of objects) {
    const ok = await cdp.send<{ result: { value: boolean } }>("Runtime.callFunctionOn", {
      objectId, returnByValue: true, arguments: [{ value: o.text ?? null }, { value: o.within ?? null }, { value: o.exact !== undefined }],
      functionDeclaration: `function(text,within,exact){const e=this.nodeType===1?this:this.parentElement;if(!e)return false;${VISIBLE}if(within!==null&&!e.closest(within))return false;if(text!==null&&exact)return (e.matches('input,textarea')?e.value:(e.innerText??e.textContent??'').trim())===text;return text===null||(e.innerText??'').includes(text)||(e.value??'').includes?.(text)===true;}`,
    });
    if (ok.result.value) kept.push(objectId);
  }
  if (o.index === undefined) return kept;
  const one = kept[Number(o.index)];
  return one === undefined ? [] : [one];
}
async function textOf(cdp: Cdp, objectId: string): Promise<string> {
  const r = await cdp.send<{ result: { value: string } }>("Runtime.callFunctionOn", {
    objectId, returnByValue: true, functionDeclaration: "function(){const e=this.nodeType===1?this:this.parentElement;if(e.matches('img'))return `画像 ${e.alt}: 元の大きさ ${e.naturalWidth}×${e.naturalHeight}、表示の大きさ ${Math.round(e.getBoundingClientRect().width)}×${Math.round(e.getBoundingClientRect().height)}、${e.complete&&e.naturalWidth>0?'読み込み済み':'読み込めていない'}`;return e.matches('input,textarea')?e.value:(e.innerText??e.textContent);}",
  });
  return r.result.value;
}
/** ちょうど 1 つの要素が、画面の上で実際に押せる位置にあるまで待つ（ほかの要素に隠れていれば失敗） */
async function point(cdp: Cdp, o: Opts, timeoutMs: number): Promise<{ x: number; y: number }> {
  let why = "";
  try {
    return await until(describe(o), timeoutMs, async () => {
      const hits = await locate(cdp, o);
      if (hits.length !== 1) { why = `一致する要素が ${hits.length} 個ある`; return null; }
      const r = await cdp.send<{ result: { value: { x: number; y: number; hit: boolean; disabled: boolean } } }>("Runtime.callFunctionOn", {
        objectId: hits[0], returnByValue: true, arguments: [{ value: o.at ?? "center" }, { value: o.text ?? null }],
        functionDeclaration: `function(at,text){const e=this.nodeType===1?this:this.parentElement;e.scrollIntoView({block:'nearest',inline:'nearest'});let r=e.getBoundingClientRect();
          if(at==='text'){const w=document.createTreeWalker(e,NodeFilter.SHOW_TEXT),spots=[];let all='';while(w.nextNode()){for(let i=0;i<w.currentNode.data.length;i++)spots.push([w.currentNode,i]);all+=w.currentNode.data;}
            const i=all.indexOf(text);if(text===null||i<0)return {x:0,y:0,hit:false,disabled:false};const m=spots[i+Math.floor(text.length/2)],g=document.createRange();g.setStart(m[0],m[1]);g.setEnd(m[0],m[1]+1);r=g.getBoundingClientRect();}
          const x=at==='start'?r.left+Math.min(8,r.width/2):r.left+r.width/2,y=at==='bottom'?r.bottom-Math.min(8,r.height/2):r.top+r.height/2,h=document.elementFromPoint(x,y);
          return {x,y,hit:h!==null&&(e===h||(at!=='bottom'&&e.contains(h))),disabled:e.matches(':disabled')};}`,
      });
      const p = r.result.value;
      if (p.disabled) { why = "要素が無効（disabled）になっている"; return null; }
      if (!p.hit) { why = "要素がほかのものに隠れていて押せない"; return null; }
      return { x: p.x, y: p.y };
    });
  } catch (e) {
    return fail(`${(e as Error).message}（${why}）`);
  }
}

// ── キー ──
const KEYS: Record<string, readonly [key: string, code: string, vk: number]> = {
  Enter: ["Enter", "Enter", 13], Escape: ["Escape", "Escape", 27], Tab: ["Tab", "Tab", 9], Delete: ["Delete", "Delete", 46],
  Backspace: ["Backspace", "Backspace", 8], Home: ["Home", "Home", 36], End: ["End", "End", 35], F2: ["F2", "F2", 113], F10: ["F10", "F10", 121],
  ArrowUp: ["ArrowUp", "ArrowUp", 38], ArrowDown: ["ArrowDown", "ArrowDown", 40], ArrowLeft: ["ArrowLeft", "ArrowLeft", 37],
  ArrowRight: ["ArrowRight", "ArrowRight", 39], Space: [" ", "Space", 32], Backslash: ["\\", "Backslash", 220], ContextMenu: ["ContextMenu", "ContextMenu", 93],
};
async function press(cdp: Cdp, combo: string): Promise<void> {
  const parts = combo.split("+");
  const last = parts.pop() ?? "";
  const bits: Record<string, number> = { Alt: 1, Ctrl: 2, Shift: 8 };
  const modifiers = parts.reduce((n, p) => n | (bits[p] ?? fail(`知らない修飾キー: ${p}`)), 0);
  const [key, code, vk] = KEYS[last] ?? (/^[A-Za-z]$/.test(last)
    ? [(modifiers & 8) !== 0 ? last.toUpperCase() : last.toLowerCase(), `Key${last.toUpperCase()}`, last.toUpperCase().charCodeAt(0)]
    : fail(`知らないキー: ${last}（使えるもの: 英字 1 文字、${Object.keys(KEYS).join("、")}）`));
  const base = { key, code, windowsVirtualKeyCode: vk, modifiers };
  const enter = key === "Enter" && modifiers === 0;
  await cdp.send("Input.dispatchKeyEvent", enter ? { type: "keyDown", ...base, text: "\r" } : { type: "rawKeyDown", ...base });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

// ── 日本語入力の変換 ──
// 本物の IME は使わず、WebView に変換の文字を渡す。Windows の入力の設定にも、ほかのアプリにも触れない。
// IME が処理したキーは、本物と同じく keyCode 229（key は Process）で届ける
const imeKey = (cdp: Cdp, type: "rawKeyDown" | "keyUp", name: string): Promise<unknown> => {
  const [key, code, vk] = KEYS[name] ?? (/^[A-Za-z]$/.test(name) ? [name.toLowerCase(), `Key${name.toUpperCase()}`, name.toUpperCase().charCodeAt(0)] : fail(`知らないキー: ${name}`));
  return cdp.send("Input.dispatchKeyEvent", type === "keyUp" ? { type, key, code, windowsVirtualKeyCode: vk } : { type, key: "Process", code, windowsVirtualKeyCode: 229 });
};
interface Seen { type: string; data: string; key: string; code: number; composing: boolean; at: number; inside: boolean }
/** ページが受け取った出来事を記録しながら操作する */
async function watching(cdp: Cdp, act: () => Promise<unknown>): Promise<Seen[]> {
  await cdp.eval(`(() => { const seen = [], on = (e) => { seen.push({ type: e.type, data: e.data ?? '', key: e.key ?? '', code: e.keyCode ?? 0, composing: e.isComposing === true, at: e.timeStamp, inside: window.__verifyTarget?.contains(e.target) === true }); };
    const types = ['keydown', 'compositionstart', 'compositionupdate', 'compositionend', 'pointerdown', 'mousedown'];
    for (const t of types) window.addEventListener(t, on, true);
    window.__verifyIme = () => { for (const t of types) window.removeEventListener(t, on, true); delete window.__verifyIme; delete window.__verifyTarget; return seen; }; })()`);
  try { await act(); } catch (e) { await cdp.eval("window.__verifyIme?.()"); throw e; }
  // 出来事が届ききるまで、描画を 2 回待つ
  return cdp.eval<Seen[]>("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(window.__verifyIme()))))");
}
const told = (seen: readonly Seen[]): string => seen.map((s) => (s.type === "keydown" ? `keydown(${s.key} ${s.code}${s.composing ? "、変換中" : ""})` : s.type.startsWith("composition") ? `${s.type}「${s.data}」` : s.type)).join(" → ");
const composingText = (run: Run): string => run.composing ?? fail("変換中ではない。先に compose --value で変換を始める");
/** 変換を始めるか、変換中の文字を変える。--value がなければ、IME が処理するキーだけを届ける */
async function compose(run: Run, cdp: Cdp, o: Opts): Promise<void> {
  const text = o.value;
  if (text === "") fail("--value が空。取り消すには cancel を使う");
  if (text === undefined) { composingText(run); if (o.key === undefined) fail("--value か --key が要る"); }
  const target = await cdp.eval<boolean>("document.activeElement?.matches('input,textarea,[contenteditable=true]') === true");
  if (!target) fail("文字を入れられる要素にフォーカスが無い。先に click する");
  const seen = await watching(cdp, async () => {
    await imeKey(cdp, "rawKeyDown", o.key ?? "A");
    if (text !== undefined) await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
    await imeKey(cdp, "keyUp", o.key ?? "A");
  });
  print(`届いた出来事: ${told(seen)}`);
  if (text === undefined) {
    if (!seen.some((s) => s.type === "keydown" && s.composing)) fail("変換は、このキーの前に終わっていた");
  } else {
    if (!seen.some((s) => s.type === "compositionupdate" && s.data === text)) fail("変換の文字がページに届いていない");
    if (typeof run.composing === "string" && seen.some((s) => s.type === "compositionstart")) fail("前の変換が途中で終わり、新しい変換が始まった");
    run.composing = text;
    saveRun(run);
  }
  print(`変換中: ${JSON.stringify(run.composing)}`);
}
/** Enter で確定するか、Esc で取り消す */
async function endComposition(run: Run, cdp: Cdp, how: "commit" | "cancel", refused: boolean): Promise<void> {
  const text = composingText(run);
  const key = how === "commit" ? "Enter" : "Escape";
  run.composing = null;
  saveRun(run);
  const seen = await watching(cdp, async () => {
    await imeKey(cdp, "rawKeyDown", key);
    if (how === "commit") await cdp.send("Input.insertText", { text });
    else await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
    await imeKey(cdp, "keyUp", key);
  });
  print(`届いた出来事: ${told(seen)}`);
  const kept = seen.some((s) => s.type === "keydown" && s.composing) && seen.some((s) => s.type === "compositionend");
  if (refused) {
    // 分かるのは、キーがページに届いた時点で変換が続いていなかったことだけ。文字が入らないことは wait と note で確かめる
    if (!seen.some((s) => s.type === "keydown")) fail("キーがページに届いていない");
    if (seen.some((s) => s.composing || s.type.startsWith("composition"))) fail("変換は続いていた");
    return print(`${JSON.stringify(text)} の変換は、このキーの前に終わっていた`);
  }
  if (!kept) fail("変換は、このキーの前に終わっていた");
  print(how === "commit" ? `確定した: ${JSON.stringify(text)}` : `取り消した: ${JSON.stringify(text)}`);
}

// ── ファイル ──
/** 実行のフォルダーの中のパスだけを許す */
function inside(root: string, rel: string | undefined): string {
  if (rel === undefined || rel === "" || isAbsolute(rel)) return fail("--path には、使い捨てのフォルダーからの相対パスを書く");
  const full = resolve(root, rel);
  return full.startsWith(root + sep) ? full : fail("使い捨てのフォルダーの外は扱わない");
}
function hashes(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const full = join(e.parentPath, e.name);
    out[relative(root, full).split(sep).join("/")] = createHash("sha256").update(readFileSync(full)).digest("hex");
  }
  return out;
}
function diff(before: Record<string, string>, after: Record<string, string>): string[] {
  return [
    ...Object.keys(after).filter((p) => !(p in before)).map((p) => `追加 ${p}`),
    ...Object.keys(before).filter((p) => !(p in after)).map((p) => `削除 ${p}`),
    ...Object.keys(after).filter((p) => p in before && before[p] !== after[p]).map((p) => `変更 ${p}`),
  ].sort();
}
/** 同じ名前の証拠を上書きしない */
function evidenceFile(run: Run, name: string | undefined, ext: string): string {
  if (name === undefined || !/^[\w.-]+$/.test(name)) return fail("--as <証拠の名前>（英数字、-、_、.）が要る");
  const file = join(evidenceDir(run), `${name}${ext}`);
  return existsSync(file) ? fail(`証拠 ${name}${ext} はもうある。別の --as にする`) : file;
}

// ── 初期データ ──
/** 1 色で塗った PNG。generate.ts の画像は 1×1 で目に見えないので、大きさと色で見分けられるものを作る */
function solidPng(width: number, height: number, rgb: readonly [number, number, number]): Buffer {
  const crc = (b: Buffer): number => {
    let c = 0xffffffff;
    for (const x of b) { c ^= x; for (let i = 0; i < 8; i++) c = (c & 1) !== 0 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const head = Buffer.alloc(4), tail = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    tail.writeUInt32BE(crc(body));
    return Buffer.concat([head, body, tail]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => rgb).flat())]);
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]);
}
/** generate.ts のノートに、機能ファイルの手順で使うものを足す。ほかのノートの検索・リンク・タグに影響しない中身にする */
function addSamples(run: Run): void {
  const dir = join(vaultDir(run), "検証");
  mkdirSync(dir);
  writeFileSync(join(dir, "見本図.md"), "# 見本図\n\n図の前の行\n```mermaid\ngraph LR\n  A[受付] --> B[完了]\n```\n図の後の行\n\n```mermaid\ngraph LR\n  A[壊れた図\n```\n\n終わりの行\n");
  writeFileSync(join(dir, "見本画像.md"), "# 見本画像\n\n![[見本.png]]\n\n大きさの指定 ![[見本.png|60x40]] の行\n\n![Markdown の画像](./見本.png)\n\n![[見つからない見本.png]]\n\n![外部](https://example.com/sample.png)\n\nここに落とす\n");
  // 単独の CR があるので、読み取り専用で開く
  writeFileSync(join(dir, "読み取り専用の表.md"), "# 読み取り専用の表\n\n表の上の行\n\n| 品目 | 数 |\n|---|---:|\n| りんご | 3 |\n| **みかん** | 5 |\n\n表の下の行\n単独の CR の前\r単独の CR の後\n");
  writeFileSync(join(dir, "見本.png"), solidPng(120, 80, [39, 146, 195]));
  const incoming = join(run.dir, INCOMING);
  mkdirSync(join(incoming, "別の画像"), { recursive: true });
  writeFileSync(join(incoming, "落とす画像.png"), solidPng(90, 60, [158, 0, 94]));
  // 名前が同じで中身が違う画像。前のファイルを上書きしないことを見分けるのに使う
  writeFileSync(join(incoming, "別の画像", "落とす画像.png"), solidPng(60, 90, [46, 125, 80]));
}

// ── 起動 ──
function newestSource(dir: string): number {
  return Math.max(...readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => statSync(join(e.parentPath, e.name)).mtimeMs));
}
const sourceTime = (): number =>
  Math.max(newestSource(join(REPO, "src-tauri", "src")), ...["Cargo.toml", "Cargo.lock", "tauri.conf.json", "build.rs"].map((f) => statSync(join(REPO, "src-tauri", f)).mtimeMs));

function childEnv(run: Run): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(EARLYMD_|WEBVIEW2_)/i.test(k)) env[k] = v;
  env.EARLYMD_DEV_DATA_DIR = dataDir(run);
  // wry が渡す引数（SmartScreen の無効化）は残り、これは後ろに足される
  env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=0";
  return env;
}
function startApp(run: Run, args: readonly string[]): number | undefined {
  if (!isAbsolute(dataDir(run)) || !existsSync(dataDir(run))) fail("使い捨てのデータフォルダーが無い");
  const log = openSync(join(run.dir, "app.log"), "a");
  const app = spawn(exePath(run), [...args], { cwd: run.dir, env: childEnv(run), detached: true, stdio: ["ignore", log, log] });
  app.unref();
  return app.pid;
}
/** 画面が使える状態か。使えなければ理由。starting は起動の直後だけの条件（ファイルツリーかファイルが出ていること） */
const ready = (starting: boolean): string => `(() => {
  const starting = ${starting};
  const q = (s) => document.querySelector(s);
  if (!q('.shell')) return '画面がまだ無い';
  if (q('.body')?.inert) return 'ノート保管フォルダを切り替え中';
  if (!starting && q('.shell.file-mode [role=region][aria-label="ファイルを開いていません"]')) return 'empty';
  if (q('.shell.file-mode')) return q('.editor-host .cm-content') && q('.save-status') && !q('.editor-area .loading') ? '' : 'ファイルを読み込み中';
  if (q('.welcome')) return q('.welcome button').disabled ? 'ノート保管フォルダを開いている途中' : 'welcome';
  if (starting && !q('[role=tree] [role=treeitem]')) return 'ファイルツリーにまだ何も無い';
  if (q('.index-status')) return q('.index-status').innerText;
  return '';
})()`;

/** アプリとつなぎ役を起動し、画面が使えるまで待つ */
async function bringUp(run: Run, args: readonly string[], wanted: string): Promise<void> {
  const portFile = portFileOf(run);
  rmSync(portFile, { force: true });
  run.app = track(startApp(run, args));
  saveRun(run);
  run.cdpPort = await until("WebView2 の CDP のポート", 60_000, async () => {
    if (!existsSync(portFile)) return null;
    const port = Number(readFileSync(portFile, "utf8").split("\n")[0]);
    return port > 0 ? port : null;
  });
  saveRun(run);
  const log = openSync(join(run.dir, "keeper.log"), "a");
  const child = spawn(process.execPath, [mark(run), fileURLToPath(import.meta.url), "keeper", "--run", run.id], { cwd: run.dir, detached: true, stdio: ["ignore", log, log] });
  child.unref();
  run.keeper = track(child.pid);
  own(run);
  let reason = "";
  const state = async (): Promise<string> => {
    const cdp = await page(run, undefined);
    try { return await cdp.eval<string>(ready(true)); } finally { cdp.close(); }
  };
  await until("画面が使えること", 120_000, async () => {
    try {
      reason = await state();
      if (reason !== wanted) return false;
      // 初めての依存の最適化で Vite がページを読み直すことがあるので、少し置いてもう一度確かめる
      await sleep(700);
      reason = await state();
      return reason === wanted;
    } catch (e) { reason = (e as Error).message; return false; }
  }).catch((e: unknown) => fail(`${(e as Error).message}（今の状態: ${reason}）`));
}
/** × と同じ方法でアプリを閉じ、同じデータフォルダーで引数なしで起動し直す */
async function restart(run: Run): Promise<void> {
  const app = alive(processes(), run.app) ?? fail("アプリが動いていない");
  own(run);
  native("close-windows", target(app));
  await until("アプリの終了", 15_000, async () => !isRunning(app.pid));
  const old = alive(processes(), run.keeper);
  if (old) process.kill(old.pid);
  const settings = join(dataDir(run), "earlymd", "settings.json");
  // 次の起動は lastVault のフォルダーを読むので、起動の前に使い捨てのものだと確かめる
  const last = existsSync(settings) ? (JSON.parse(readFileSync(settings, "utf8")) as { lastVault?: string | null }).lastVault ?? null : null;
  if (last !== null && ![VAULT, VAULT_2].some((v) => join(run.dir, v).toLowerCase() === resolve(last).toLowerCase())) {
    fail("設定の lastVault が使い捨てのノート保管フォルダではないので、起動しない。stop する");
  }
  await bringUp(run, [], last === null ? "welcome" : "");
  print(`起動し直した。設定の lastVault は${last === null ? "無い" : basename(last)}`);
  await doctor(run);
}

async function launch(o: Opts): Promise<void> {
  const mode = MODES.find((m) => m === (o.mode ?? "vault")) ?? fail(`--mode は ${MODES.join("、")} のどれか`);
  const used = listeners().filter((l) => l.port === VITE_PORT);
  if (used.length > 0) {
    fail(`ポート ${VITE_PORT} を PID ${used.map((l) => l.pid).join(", ")} が使っている。並べては起動できない。自分が起動したものなら、その実行 ID で stop する。違うなら止めずに報告する`);
  }
  if (!existsSync(join(REPO, "node_modules", "vite", "bin", "vite.js"))) fail("node_modules がない。npm ci が済んでいない（SKILL.md の「起動」の前提）");
  const now = new Date();
  const p2 = (n: number): string => String(n).padStart(2, "0");
  const id = `${now.getFullYear()}${p2(now.getMonth() + 1)}${p2(now.getDate())}-${p2(now.getHours())}${p2(now.getMinutes())}${p2(now.getSeconds())}-${randomBytes(2).toString("hex")}`;
  const run: Run = {
    id, mode, dir: runDir(id), startedAt: now.toISOString(), builtAt: null,
    vite: null, app: null, keeper: null, owned: [], cdpPort: null, feature: "session", entry: "launch",
  };
  mkdirSync(join(dataDir(run), "earlymd"), { recursive: true });
  saveRun(run);
  logId = id;
  print(`実行 ID: ${id}`);
  try {
    print("ビルド中（初回は数分かかる）…");
    const cargoBin = join(homedir(), ".cargo", "bin");
    // debug_assertions が無効のビルドは EARLYMD_DEV_DATA_DIR を見ず、本物の設定に触れる。上書きの指定を外し、結果も確かめる
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) if (!/^(CARGO_(?!HOME$)|RUSTFLAGS$|RUSTC|PATH$)/i.test(k)) env[k] = v;
    env.PATH = `${cargoBin};${process.env.PATH ?? process.env.Path ?? ""}`;
    env.CARGO_ENCODED_RUSTFLAGS = "";
    const cargo = spawnSync("cargo", ["build", "--manifest-path", join(REPO, "src-tauri", "Cargo.toml"), "--target-dir", join(REPO, "src-tauri", "target"), "--config", "profile.dev.debug-assertions=true", "--message-format", "json-render-diagnostics"], { cwd: REPO, env, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    if (cargo.error) fail("cargo を起動できない。Rust が入っていない（SKILL.md の「起動」の前提）");
    writeFileSync(join(run.dir, "build.log"), stripVTControlCharacters(cargo.stderr));
    if (cargo.status !== 0) fail(`cargo build が失敗した（終了コード ${cargo.status}）:\n${cargo.stderr.split("\n").slice(-25).join("\n")}`);
    run.builtAt = new Date().toISOString();
    const built = cargo.stdout.split("\n").filter((l) => l.startsWith("{"))
      .map((l) => JSON.parse(l) as { reason: string; target?: { name: string; kind: string[] }; profile?: { debug_assertions: boolean }; executable?: string | null })
      .find((m) => m.reason === "compiler-artifact" && m.target?.name === "earlymd" && m.target.kind.includes("bin"));
    if (!built?.executable || built.profile?.debug_assertions !== true) return fail("debug_assertions が有効な exe を cargo が作っていない。EARLYMD_DEV_DATA_DIR が効かないので起動しない");
    copyFileSync(built.executable, exePath(run));

    execFileSync(process.execPath, [join(REPO, "scripts", "testvault", "generate.ts"), "--out", vaultDir(run)], { cwd: REPO, stdio: "pipe" });
    addSamples(run);
    const second = join(run.dir, VAULT_2);
    mkdirSync(second);
    writeFileSync(join(second, "はじめに.md"), "# はじめに\n\n[[二つ目]] へのリンク。\n");
    writeFileSync(join(second, "二つ目.md"), "# 二つ目\n\n本文。\n");
    for (const v of [VAULT, VAULT_2]) writeFileSync(join(run.dir, `${v}.initial.json`), JSON.stringify(hashes(join(run.dir, v))));
    if (mode === "vault") {
      // 前回このノート保管フォルダを開いて終了したユーザーの設定と同じもの。アプリは 2 回目以降の起動の経路で開く
      writeFileSync(join(dataDir(run), "earlymd", "settings.json"), JSON.stringify({
        version: 1, lastVault: vaultDir(run), attachmentFolder: "attachments", autosaveDelayMs: 2000,
        layout: { leftWidth: 260, rightWidth: 280, leftOpen: true, rightOpen: true },
      }));
    }

    const viteLog = openSync(join(run.dir, "vite.log"), "a");
    const vite = spawn(process.execPath, [mark(run), join(REPO, "node_modules", "vite", "bin", "vite.js")], { cwd: REPO, detached: true, stdio: ["ignore", viteLog, viteLog] });
    vite.unref();
    run.vite = track(vite.pid);
    saveRun(run);
    await until("Vite の開発サーバーの応答", 60_000, async () => {
      if (vite.exitCode !== null) return fail("Vite が終わった（vite.log を見る）");
      try { return (await fetch(`http://localhost:${VITE_PORT}/`)).ok; } catch { return false; }
    });
    if (!listeners().some((l) => l.port === VITE_PORT && l.pid === run.vite?.pid)) fail(`ポート ${VITE_PORT} を使っているのが、起動した Vite ではない`);

    const file = mode === "file" ? inside(vaultDir(run), o.path ?? "編集/入力-混在.md") : null;
    await bringUp(run, file === null ? [] : [file], mode === "welcome" ? "welcome" : "");
    print(`準備ができた: mode=${mode}、ノート保管フォルダ=${VAULT}、証拠=artifacts/${id}/`);
  } catch (e) {
    print(`起動に失敗した: ${(e as Error).message}`);
    await stop(run);
    return fail("起動に失敗したので後片付けをした。ログは証拠のフォルダーの session/ にある");
  }
}

/** つないだまま待つ役。フォーカスの模擬（ウィンドウが背面でも画面が操作を受ける）を保ち、画面のエラーを記録する */
async function keeper(run: Run): Promise<void> {
  const known = new Set<string>();
  let misses = 0;
  while (misses < 20) {
    try {
      for (const t of await targets(run)) {
        if (known.has(t.id)) continue;
        known.add(t.id);
        const cdp = await Cdp.open(t.webSocketDebuggerUrl);
        cdp.onClose = () => known.delete(t.id);
        cdp.onEvent = (method, params) => {
          const p = params as { type?: string; exceptionDetails?: { text?: string; exception?: { description?: string } }; args?: { value?: Json; description?: string }[]; frame?: { url?: string } };
          let line: string | null = null;
          if (method === "Runtime.exceptionThrown") line = `exception ${p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? ""}`;
          else if (method === "Runtime.consoleAPICalled" && (p.type === "error" || p.type === "warning")) line = `${p.type} ${(p.args ?? []).map((a) => a.description ?? String(a.value)).join(" ")}`;
          else if (method === "Page.frameNavigated") line = `navigated ${p.frame?.url ?? ""}`;
          if (line !== null) appendFileSync(join(run.dir, "page.log"), `${new Date().toISOString()} ${redact(line, run.id).replaceAll("\n", " | ")}\n`);
        };
        await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
        await cdp.send("Runtime.enable");
        await cdp.send("Page.enable");
      }
      misses = 0;
    } catch { misses += 1; }
    await sleep(500);
  }
  process.exit(0);
}

// ── 診断 ──
async function doctor(run: Run): Promise<void> {
  const all = processes();
  const ports = listeners();
  let bad = 0;
  const check = (ok: boolean, label: string, detail: string): void => {
    if (!ok) bad += 1;
    print(`${ok ? "OK" : "NG"}  ${label}: ${detail}`);
  };
  const app = alive(all, run.app);
  check(app !== null && app.exe.toLowerCase() === exePath(run).toLowerCase(), "アプリのプロセス", app ? `PID ${app.pid}、${app.exe}` : "動いていない");
  const webview = app ? family(all, app).find((p) => p.command.includes("--embedded-browser-webview=1") && !p.command.includes("--type=")) : undefined;
  const udf = join(dataDir(run), "EBWebView");
  check(webview?.command.toLowerCase().includes(udf.toLowerCase()) === true, "EARLYMD_DEV_DATA_DIR", webview ? `WebView2（PID ${webview.pid}）が使い捨てのデータフォルダー ${udf} を使っている` : "WebView2 のプロセスが見つからない");
  check(webview?.command.includes("msSmartScreenProtection") === true, "SmartScreen の無効化", "wry の起動引数が残っているか");
  const cdpOwner = ports.find((l) => l.port === run.cdpPort)?.pid;
  check(webview !== undefined && cdpOwner === webview.pid, "CDP のポート", `${run.cdpPort} を PID ${cdpOwner ?? "なし"} が使っている`);
  const viteOwner = ports.find((l) => l.port === VITE_PORT)?.pid;
  check(alive(all, run.vite) !== null && viteOwner === run.vite?.pid, "Vite のポート", `${VITE_PORT} を PID ${viteOwner ?? "なし"} が使っている`);
  const keeperOk = alive(all, run.keeper) !== null;
  check(keeperOk, "フォーカスを保つプロセス", `PID ${run.keeper?.pid ?? "なし"}`);
  check(run.builtAt !== null && sourceTime() <= Date.parse(run.builtAt), "ビルドの新しさ", `ビルド ${run.builtAt}。src-tauri のソースがその後に変わっていないか`);
  const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { version: string; releaseCandidate?: string };
  const want = pkg.releaseCandidate ? `${pkg.version}-${pkg.releaseCandidate}` : pkg.version;
  if (bad > 0) fail(`${bad} 件が NG。画面にはつながない。このインスタンスは操作しない`);
  const pages = await targets(run);
  check(pages.length > 0, "ウィンドウ", `${pages.length} 個`);
  for (const t of pages) {
    const cdp = await Cdp.open(t.webSocketDebuggerUrl);
    const s = await cdp.eval<{ version: string; kind: string; path: string; ready: string; focus: boolean }>(`(async () => ({
      version: (await import('/src/lib/appInfo.ts')).APP_DISPLAY_VERSION,
      kind: document.querySelector('.shell.file-mode') ? 'file' : 'main',
      path: (document.querySelector('.vault-name') ?? document.querySelector('.file-name'))?.title ?? '',
      ready: ${ready(false)}, focus: document.hasFocus() }))()`);
    cdp.close();
    check(s.version === want, `画面の版（${s.kind}）`, `${s.version}（package.json は ${want}）`);
    const blank = s.ready === "welcome" || s.ready === "empty";
    check(s.path === "" ? blank : s.path.toLowerCase().startsWith(run.dir.toLowerCase() + sep), `開いているもの（${s.kind}）`, s.path || (blank ? "何も開いていない" : "パスを読めない"));
    check(s.ready === "" || blank, `画面の状態（${s.kind}）`, s.ready === "" ? "使える" : s.ready === "welcome" ? "使える（初回の画面）" : blank ? "使える（空のファイルモード）" : s.ready);
    check(s.focus, `フォーカス（${s.kind}）`, s.focus ? "あり" : "なし");
  }
  const log = join(run.dir, "page.log");
  const errors = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((l) => / (exception|error) /.test(l)) : [];
  print(`参考  画面のエラーの記録: ${errors.length} 件${errors.length > 0 ? `\n${errors.slice(-5).join("\n")}` : ""}`);
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: REPO, encoding: "utf8" }).trim();
  print(`参考  リビジョン: ${git("rev-parse", "--short", "HEAD")}${git("status", "--porcelain") === "" ? "" : "（未コミットの変更あり）"}`);
  if (bad > 0) fail(`${bad} 件が NG。このインスタンスは操作しない`);
  print("操作してよい");
}

// ── 証拠 ──
async function snapshot(run: Run, cdp: Cdp, o: Opts): Promise<void> {
  interface Ax { nodeId: string; parentId?: string; ignored: boolean; role?: { value: string }; name?: { value: string }; value?: { value: Json }; properties?: { name: string; value: { value?: Json } }[]; childIds?: string[] }
  const file = evidenceFile(run, o.as, ".aria.txt");
  const { nodes } = await cdp.send<{ nodes: Ax[] }>("Accessibility.getFullAXTree");
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const lines: string[] = [];
  const walk = (n: Ax, depth: number): void => {
    const role = n.role?.value ?? "";
    const show = !n.ignored && !["none", "generic", "InlineTextBox", "LineBreak"].includes(role);
    if (show) {
      const states = (n.properties ?? []).filter((p) => ["selected", "expanded", "disabled", "pressed", "checked", "focused"].includes(p.name) && p.value.value !== undefined && p.value.value !== false)
        .map((p) => ` [${p.name}=${String(p.value.value)}]`).join("");
      const value = n.value?.value === undefined || n.value.value === "" ? "" : ` value=${JSON.stringify(n.value.value)}`;
      lines.push(`${"  ".repeat(depth)}${role} ${JSON.stringify(n.name?.value ?? "")}${value}${states}`);
    }
    for (const c of n.childIds ?? []) { const child = byId.get(c); if (child) walk(child, show ? depth + 1 : depth); }
  };
  for (const n of nodes) if (n.parentId === undefined) walk(n, 0);
  writeFileSync(file, `${redact(lines.join("\n"), run.id)}\n`);
  print(`保存した: ${file}`);
}
async function screenshot(run: Run, cdp: Cdp, o: Opts): Promise<void> {
  const file = evidenceFile(run, o.as, ".png");
  // ファイルモードのステータスバーなどに出る絶対パス（ユーザーの名前を含む）だけを、撮る間だけ覆う
  const covered = await cdp.eval<number>(`(() => {
    const home = ${JSON.stringify(homedir().toLowerCase())}; let n = 0;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const boxes = [];
    while (walker.nextNode()) if (walker.currentNode.data.toLowerCase().includes(home)) { const g = document.createRange(); g.selectNodeContents(walker.currentNode); boxes.push(...g.getClientRects()); }
    for (const e of document.querySelectorAll('input')) if (e.value.toLowerCase().includes(home)) boxes.push(e.getBoundingClientRect());
    for (const r of boxes) { const d = document.createElement('div'); d.className = 'verify-earlymd-cover'; d.popover = 'manual';
      d.style.cssText = 'position:fixed;inset:auto;margin:0;border:0;padding:0;background:#888;left:' + r.left + 'px;top:' + r.top + 'px;width:' + r.width + 'px;height:' + r.height + 'px';
      document.body.append(d); d.showPopover(); n++; }
    return n; })()`);
  try {
    const shot = await cdp.send<{ data: string }>("Page.captureScreenshot", { format: "png" });
    writeFileSync(file, Buffer.from(shot.data, "base64"));
  } finally {
    await cdp.eval("document.querySelectorAll('.verify-earlymd-cover').forEach((e) => e.remove())");
  }
  print(`保存した: ${file}${covered > 0 ? `（ユーザーの名前を含むパス ${covered} か所を灰色で覆った）` : ""}`);
}
async function note(run: Run, o: Opts, timeoutMs: number): Promise<void> {
  const file = inside(run.dir, o.path);
  // アプリは保存のときにファイルを置き換える。その一瞬は無いことがあるので、無いものとして扱い、until に読み直させる
  const read = (): Buffer | null => {
    try { return readFileSync(file); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
  };
  if (o.missing !== undefined) {
    await until(`${o.path} が無いこと`, timeoutMs, async () => read() === null);
    print(`無い: ${o.path}`);
    return;
  }
  if (o.unchanged !== undefined) {
    const seconds = Number(o.unchanged);
    if (!(seconds > 0)) fail("--unchanged は秒数");
    // --same の複製があれば、それと比べる。無ければ今の中身と比べる
    const base = o.same === undefined ? null : join(evidenceDir(run), `${o.same}-${basename(file)}`);
    if (base !== null && !existsSync(base)) fail(`証拠 ${o.same} が無い。先に note --as で複製を取る`);
    const first = base === null ? read() ?? fail(`${o.path} が無い`) : readFileSync(base);
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(100)) {
      if (read()?.equals(first) !== true) fail(`${o.path} が${o.same === undefined ? "" : `、証拠 ${o.same} と違う。または、`} ${seconds} 秒のうちに変わった`);
    }
    print(`${seconds} 秒の間、${o.same === undefined ? "変わらない" : `証拠 ${o.same} と同じ`}: ${o.path}`);
  }
  const bytes = await until(`${o.path}${o.contains === undefined ? "" : ` が「${o.contains}」を含むこと`}`, timeoutMs, async () => {
    const b = read();
    return b !== null && (o.contains === undefined || b.toString("utf8").includes(o.contains)) ? b : null;
  });
  const text = bytes.toString("utf8");
  const crlf = text.split("\r\n").length - 1;
  print(`${o.path}: ${bytes.length} バイト、sha256 ${createHash("sha256").update(bytes).digest("hex")}、BOM ${text.startsWith("\ufeff") ? "あり" : "なし"}、CRLF ${crlf}、LF だけ ${text.split("\n").length - 1 - crlf}`);
  print(text.length > 3000 ? `${JSON.stringify(text.slice(0, 3000))}…（先頭だけ）` : JSON.stringify(text));
  if (o.as !== undefined) {
    const out = evidenceFile(run, o.as, `-${basename(file)}`);
    // 設定のファイルなど、ユーザーの名前を含むパスがあるものは伏せて保存する。ほかはバイト列のまま複製する
    const safe = redact(text, run.id);
    writeFileSync(out, safe === text ? bytes : safe);
    print(`保存した: ${out}`);
  }
}

// ── 後片付け ──
async function stop(run: Run): Promise<void> {
  // 起動して run.json に PID と作成日時を記録したものと、その子だけを対象にする（own）
  own(run);
  const app = alive(processes(), run.app);
  if (app) {
    native("close-windows", target(app));
    const closed = await until("アプリの終了", 10_000, async () => !isRunning(app.pid)).catch(() => false);
    print(closed ? "アプリはウィンドウを閉じて終わった" : "アプリがウィンドウを閉じても終わらないので、PID を指定して止める（未保存の確認やダイアログが開いている可能性がある）");
  }
  let left: Proc[] = [];
  for (let i = 0; i < 20; i++) {
    left = own(run);
    if (left.length === 0) break;
    for (const p of left) { try { process.kill(p.pid); } catch { /* もう終わっている */ } }
    await sleep(300);
  }
  if (left.length > 0) fail(`止められないプロセスがある: PID ${left.map((p) => p.pid).join(", ")}`);

  const session = join(evidenceRoot(run.id), "session");
  mkdirSync(session, { recursive: true });
  for (const f of readdirSync(run.dir).filter((n) => n.endsWith(".log"))) {
    writeFileSync(join(session, f), redact(stripVTControlCharacters(readFileSync(join(run.dir, f), "utf8")), run.id));
  }
  const diagnostics = join(dataDir(run), "logs", "diagnostics.log");
  if (existsSync(diagnostics)) writeFileSync(join(session, "diagnostics.log"), redact(readFileSync(diagnostics, "utf8"), run.id));
  for (const v of [VAULT, VAULT_2]) {
    const initial = join(run.dir, `${v}.initial.json`);
    if (!existsSync(initial) || !existsSync(join(run.dir, v))) continue;
    const lines = diff(JSON.parse(readFileSync(initial, "utf8")) as Record<string, string>, hashes(join(run.dir, v)));
    writeFileSync(join(session, `${v}.changes.txt`), `${lines.join("\n") || "変更なし"}\n`);
  }
  // 名前と run.json で、launch が作ったフォルダーだと確かめてから消す
  if (dirname(run.dir) !== TMP || !basename(run.dir).startsWith(RUN_PREFIX) || !existsSync(join(run.dir, "run.json"))) fail(`消してよいフォルダーか分からない: ${run.dir}`);
  rmSync(run.dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });

  const others = run.vite === null ? listeners().filter((l) => l.port === VITE_PORT) : [];
  if (others.length > 0) print(`参考  ポート ${VITE_PORT} を PID ${others.map((l) => l.pid).join(", ")} が使っている。この実行が起動した印はないので、止めずに報告する`);
  const ports = listeners().filter((l) => (run.vite !== null && l.port === VITE_PORT) || l.port === run.cdpPort);
  if (existsSync(run.dir)) fail(`一時フォルダーが残った: ${run.dir}`);
  if (ports.length > 0) fail(`ポートが残った: ${ports.map((l) => `${l.port}（PID ${l.pid}）`).join(", ")}`);
  const kept = readdirSync(evidenceRoot(run.id), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length;
  print(`後片付けが終わった: プロセスとポートは残っていない。一時フォルダーを消した。証拠 ${kept} 件は ${evidenceRoot(run.id)} に残っている`);
}

// ── コマンド ──
async function main(): Promise<void> {
  const [command = "", ...rest] = process.argv.slice(2);
  const str = { type: "string" } as const;
  const { values } = parseArgs({
    args: rest, strict: true, allowPositionals: false,
    options: {
      run: str, mode: str, path: str, feature: str, entry: str, window: str, role: str, name: str, css: str, text: str, within: str, index: str,
      at: str, button: str, key: str, as: str, contains: str, unchanged: str, same: str, title: str, vault: str, timeout: str, value: str,
      gone: { type: "boolean" }, missing: { type: "boolean" }, ctrl: { type: "boolean" }, commit: { type: "boolean" }, refused: { type: "boolean" }, exact: { type: "boolean" },
    },
  });
  const o: Opts = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v === true ? "yes" : (v as string | undefined)]));
  const timeoutMs = Number(o.timeout ?? "10") * 1000;
  if (!(timeoutMs >= 0)) fail("--timeout は秒数");
  if (command === "launch") return launch(o);
  const run = loadRun(o.run);
  if (command === "keeper") return keeper(run);
  logId = run.id;
  if (command === "stop") return stop(run);
  if (command === "restart") return restart(run);
  if (command === "doctor") return doctor(run);
  if (command === "record") {
    if (!/^[a-z0-9-]+$/.test(o.feature ?? "") || !o.entry) fail("--feature <機能の ID> と --entry <入り口> が要る");
    run.feature = o.feature ?? "";
    run.entry = o.entry ?? "";
    saveRun(run);
    print(`記録先: artifacts/${run.id}/${run.feature}/、入り口: ${run.entry}`);
    return;
  }
  if (command === "note") return note(run, o, timeoutMs);
  if (command === "changes") {
    const v = o.vault ?? VAULT;
    if (v !== VAULT && v !== VAULT_2) fail(`--vault は ${VAULT} か ${VAULT_2}`);
    const lines = diff(JSON.parse(readFileSync(join(run.dir, `${v}.initial.json`), "utf8")) as Record<string, string>, hashes(join(run.dir, v)));
    print(`${v}（起動の前との差）:\n${lines.join("\n") || "変更なし"}`);
    return;
  }
  // 操作のたびの軽い確かめ。くわしくは doctor（自動保存より速く次の操作へ進めるよう、プロセスの一覧は取らない）
  const portFile = portFileOf(run);
  const app = run.app !== null && isRunning(run.app.pid) && existsSync(portFile) && Number(readFileSync(portFile, "utf8").split("\n")[0]) === run.cdpPort
    ? run.app : fail("アプリが動いていない。doctor で確かめる");
  if (command === "dialogs") return print(JSON.stringify(native("dialogs", target(app)), null, 2));
  if (command === "dialog") {
    const title = o.title ?? fail("--title <ダイアログの題> が要る");
    const open = (): boolean => (native("dialogs", target(app)) as { title: string }[]).some((d) => d.title === title);
    await until(`ダイアログ「${title}」が出ること`, timeoutMs, async () => open());
    const accept = o.path === undefined ? null : inside(run.dir, o.path);
    print(JSON.stringify(native(accept === null ? "dialog-cancel" : "dialog-accept", [...target(app), "-Title", title, ...(accept === null ? [] : ["-Path", accept])])));
    await until(`ダイアログ「${title}」が閉じること`, timeoutMs, async () => !open());
    return;
  }
  if (command === "open-file") {
    const pid = startApp(run, [inside(run.dir, o.path)]);
    own(run);
    await until("2 つ目の起動が引き渡して終わること", timeoutMs, async () => pid !== undefined && !isRunning(pid));
    print("2 つ目の起動は、動いているアプリにファイルを渡して終わった");
    return;
  }

  const cdp = await page(run, o.window, timeoutMs);
  try {
    if (command === "click") {
      const p = await point(cdp, o, timeoutMs);
      const button = o.button ?? "left";
      if (!["left", "right", "middle"].includes(button)) fail("--button は left、right、middle のどれか");
      const base = { x: p.x, y: p.y, modifiers: o.ctrl === undefined ? 0 : 2 };
      const committed = o.commit === undefined ? null : composingText(run);
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...base });
      const down = { type: "mousePressed", ...base, button, clickCount: 1 };
      if (committed === null) await cdp.send("Input.dispatchMouseEvent", down);
      else {
        // Microsoft IME は、ボタンを押した時点で変換を確定する。compositionend の直後に mousedown が届く順を作る
        run.composing = null;
        saveRun(run);
        const [element] = await locate(cdp, o);
        if (element !== undefined) await cdp.send("Runtime.callFunctionOn", { objectId: element, functionDeclaration: "function(){window.__verifyTarget=this.nodeType===1?this:this.parentElement;}" });
        const seen = await watching(cdp, () => Promise.all([cdp.send("Input.insertText", { text: committed }), cdp.send("Input.dispatchMouseEvent", down)]));
        print(`届いた出来事: ${told(seen)}`);
        const end = seen.findIndex((s) => s.type === "compositionend"), press = seen.findIndex((s) => s.type === "mousedown");
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...base, button, clickCount: 1 });
        if (end < 0 || press < end) fail("確定の直後に押した順にならなかった。この操作は証拠にしない");
        if (!seen[press].inside) fail("押下が指定した要素に届かなかった。この操作は証拠にしない");
        const gap = seen[press].at - seen[end].at;
        print(`確定から押すまで ${gap.toFixed(1)} ミリ秒`);
        // アプリは、確定から 20 ミリ秒より後の押下を、変換と関係のない別の押下として扱う
        if (gap > 20) fail("間が空いたので、押して確定したことにならない。この操作は証拠にしない");
      }
      if (committed === null) await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...base, button, clickCount: 1 });
      print(`押した: ${describe(o)}（${button}）`);
    } else if (command === "drop") {
      const file = inside(run.dir, o.path);
      if (!existsSync(file)) fail(`ファイルが無い: ${o.path}`);
      const p = await point(cdp, o, timeoutMs);
      const data = { items: [], files: [file], dragOperationsMask: 1 };
      for (const type of ["dragEnter", "dragOver", "drop"]) await cdp.send("Input.dispatchDragEvent", { type, x: p.x, y: p.y, data });
      print(`落とした: ${o.path} を ${describe(o)} へ`);
    } else if (command === "press") {
      await press(cdp, o.key ?? fail("--key が要る（例: Ctrl+S）"));
      print(`キー: ${o.key}`);
    } else if (command === "compose") await compose(run, cdp, o);
    else if (command === "commit" || command === "cancel") await endComposition(run, cdp, command, o.refused !== undefined);
    else if (command === "type") {
      const value = o.value ?? fail("--value が要る");
      const target = await cdp.eval<string>("(() => { const e = document.activeElement; return e && e.matches('input,textarea,[contenteditable=true]') ? (e.getAttribute('aria-label') ?? e.className) : ''; })()");
      if (target === "") fail("文字を入れられる要素にフォーカスが無い。先に click する");
      await cdp.send("Input.insertText", { text: value });
      print(`入力した: ${JSON.stringify(value)}（${target}）`);
    } else if (command === "wait") {
      if (o.gone !== undefined) {
        await until(`${describe(o)} が無いこと`, timeoutMs, async () => (await locate(cdp, o)).length === 0);
        print(`無い: ${describe(o)}`);
      } else {
        const hits = await until(describe(o), timeoutMs, async () => { const h = await locate(cdp, o); return h.length > 0 ? h : null; });
        print(`${hits.length} 個ある: ${describe(o)}`);
        if (o.css !== undefined || o.role !== undefined || o.name !== undefined) for (const h of hits.slice(0, 20)) print(`- ${JSON.stringify((await textOf(cdp, h)).slice(0, 500))}`);
      }
    } else if (command === "snapshot") await snapshot(run, cdp, o);
    else if (command === "screenshot") await screenshot(run, cdp, o);
    else fail(`知らないコマンド: ${command || "（なし）"}。SKILL.md の「操作」と「補助スクリプト」を見る`);
  } finally {
    cdp.close();
  }
}

let code = 0;
try {
  await main();
} catch (e) {
  code = 1;
  const message = e instanceof Error ? (e instanceof Failure || ("code" in e && String(e.code).startsWith("ERR_PARSE_ARGS")) ? e.message : (e.stack ?? e.message)) : String(e);
  const line = `失敗: ${logId === null ? message : redact(message, logId)}`;
  logged += `${line}\n`;
  process.stderr.write(`${line}\n`);
}
if (logId !== null) {
  const id = logId;
  let feature = "session";
  let entry = "";
  try { const run = loadRun(id); feature = run.feature; entry = run.entry; } catch { /* stop の後は session に書く */ }
  const dir = join(evidenceRoot(id), feature);
  mkdirSync(dir, { recursive: true });
  const args = process.argv.slice(2).map((a) => (/[\s"']/.test(a) ? JSON.stringify(a) : a)).join(" ");
  appendFileSync(join(dir, "commands.log"), `[${new Date().toISOString()}] 入り口: ${entry}\n$ control ${redact(args, id)}\n${logged}終了コード: ${code}\n\n`);
}
process.exitCode = code;
