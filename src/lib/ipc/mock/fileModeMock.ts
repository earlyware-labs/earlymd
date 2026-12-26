// ファイルモードのモック（IPC 契約 1.8、設計書 12.6。FM1）。
// 絶対パス（`C:\…`）→ 本文の仮のファイル群を持ち、ファイルモードのコマンドと、Vault のウィンドウへの頼みに答える。
// MockBackend が持ち、コマンドの中身をここに任せる。
//
// 実物との違い（簡略化）：
// - リンクの解決は字面だけ（シンボリックリンク・ジャンクションは無い）。`setInVault` で「今の Vault の中」を決める
// - ダイアログの結果は `setOpenDialogResult`・`setSaveDialogResult` で決める
// - 監視は無く、`externalWrite`・`externalRemove` で `file-changed` を起こす

import type {
  CreateNewFileOutcome,
  EventName,
  EventPayloads,
  FileContent,
  FileImageResolution,
  FileLinkOutcome,
  FileModeState,
  FilePath,
  FileWindowRequest,
  FileWindowRequests,
  Fingerprint,
  IpcError,
  OpenProblem,
  PickFilesOutcome,
  SaveFileOutcome,
  VaultPath,
  VaultWindowRequest,
  WindowRequestOutcome,
} from "../generated/contract";
import { countEols, mockHash, utf8Length } from "./text";

const BOM = "\ufeff";
const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"]);
const OPENABLE = new Set([
  "pdf", "txt", "csv", "docx", "xlsx", "pptx",
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "mp3", "wav", "mp4",
]);

interface MockFile {
  path: string;
  text: string;
  bom: boolean;
  invalidUtf8: boolean;
  modified: number;
}

function fail(error: IpcError): never {
  throw error;
}

/** パスの比較のキー（1 文字ずつ小文字。IPC 契約 3.1） */
export function fileKey(path: string): string {
  return [...path].map((c) => c.toLowerCase()).join("");
}

/** 絶対パスの親フォルダ */
export function folderOf(path: string): string {
  const i = path.lastIndexOf("\\");
  return i < 0 ? "" : path.slice(0, i);
}

/** 絶対パスの名前 */
export function nameOf(path: string): string {
  const i = path.lastIndexOf("\\");
  return i < 0 ? path : path.slice(i + 1);
}

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i < 0 ? "" : name.slice(i + 1).toLowerCase();
}

function isMd(name: string): boolean {
  return name.toLowerCase().endsWith(".md") && name.length > 3;
}

/** 呼び出し元（MockBackend）が渡すもの */
export interface FileModeHost {
  emit<E extends EventName>(event: E, payload: EventPayloads[E], target: "main" | "file"): void;
  openExternalFile(path: string): void;
}

export class MockFileMode {
  /** ファイルモードのウィンドウの番号 */
  session = 1;
  /** 既定のアプリで開いた添付（絶対パス） */
  readonly openedAttachments: string[] = [];
  /** エクスプローラーで場所を開いた添付 */
  readonly revealed: string[] = [];
  /** Vault のウィンドウが返した頼みの結果 */
  readonly reports: Array<{ id: number; outcome: WindowRequestOutcome }> = [];
  /** 保存した状態 */
  state: FileModeState = { version: 1, layout: { rightWidth: 240, rightOpen: true } };

  private readonly files = new Map<string, MockFile>();
  private readonly registered = new Set<string>();
  private fileRequests: FileWindowRequest[] = [];
  private vaultRequests: VaultWindowRequest[] = [];
  private nextId = 0;
  private clock = 1_000_000;
  /** 今の Vault の中のノート（キー → Vault の中のパス） */
  private readonly inVault = new Map<string, VaultPath>();
  private vaultSession = 1;
  private openDialog: string[] | null = null;
  private saveDialog: string | null = null;
  /** ファイルモードのタブが持つ Vault のノート（キー → そのファイルの絶対パス。focus_if_open_in_file_mode の答え） */
  private readonly owned = new Map<string, string>();
  /** 「このフォルダを Vault として開く」の頼みの番号 → 元のファイル */
  private readonly pendingOpenVault = new Map<number, string>();

  constructor(private readonly host: FileModeHost) {}

  // ───────────── テスト・開発用の操作 ─────────────

  /** 仮のファイルを置く（登録はしない） */
  addFile(path: string, text: string, options: { bom?: boolean; invalidUtf8?: boolean } = {}): void {
    this.files.set(fileKey(path), {
      path,
      text,
      bom: options.bom ?? false,
      invalidUtf8: options.invalidUtf8 ?? false,
      modified: this.tick(),
    });
  }

  /** 起動・2 つ目の起動で開いたことにする（登録して `openTab` を積み、`window-requests` を送る） */
  launch(...paths: string[]): OpenProblem[] {
    const problems: OpenProblem[] = [];
    for (const p of paths) {
      const r = this.route(p, null);
      if (typeof r === "object") {
        problems.push(r);
      }
    }
    return problems;
  }

  /** 今の Vault の中のノートを決める（`path` は絶対パス、`vaultPath` は Vault の中のパス） */
  setInVault(path: string, vaultPath: VaultPath | null, session = this.vaultSession): void {
    this.vaultSession = session;
    if (vaultPath === null) {
      this.inVault.delete(fileKey(path));
    } else {
      this.inVault.set(fileKey(path), vaultPath);
    }
    this.host.emit("file-vault-membership", { session: this.session }, "file");
  }

  setOpenDialogResult(paths: string[] | null): void {
    this.openDialog = paths;
  }

  setSaveDialogResult(path: string | null): void {
    this.saveDialog = path;
  }

  /** Vault のウィンドウへの頼みを積む（Vault のウィンドウの画面のテスト用） */
  pushVaultRequest(request: VaultWindowRequest): void {
    this.vaultRequests.push(request);
    this.host.emit("window-requests", {}, "main");
  }

  /** ファイルモードのウィンドウへの頼みを積む */
  pushFileRequest(request: FileWindowRequest): void {
    this.fileRequests.push(request);
    this.host.emit("window-requests", {}, "file");
  }

  /** focus_if_open_in_file_mode が true を返す Vault のノート（`filePath` はファイルモードのタブのファイル。null で外す） */
  setOwnedByFileMode(path: VaultPath, filePath: string | null): void {
    if (filePath !== null) {
      this.owned.set(fileKey(path), filePath);
    } else {
      this.owned.delete(fileKey(path));
    }
  }

  /** 外部の書き換え（`file-changed` の `modified`） */
  externalWrite(path: string, text: string): void {
    const f = this.mustFile(path);
    f.text = text;
    f.modified = this.tick();
    if (this.registered.has(fileKey(path))) {
      this.host.emit(
        "file-changed",
        { session: this.session, changes: [{ type: "modified", path: f.path, fingerprint: this.fp(f) }] },
        "file",
      );
    }
  }

  /** 外部の削除（`file-changed` の `removed`） */
  externalRemove(path: string): void {
    const f = this.mustFile(path);
    this.files.delete(fileKey(path));
    if (this.registered.has(fileKey(path))) {
      this.host.emit("file-changed", { session: this.session, changes: [{ type: "removed", path: f.path }] }, "file");
    }
  }

  fileText(path: string): string | null {
    return this.files.get(fileKey(path))?.text ?? null;
  }

  isRegistered(path: string): boolean {
    return this.registered.has(fileKey(path));
  }

  exists(path: string): boolean {
    return this.files.has(fileKey(path));
  }

  // ───────────── 振り分け ─────────────

  private route(raw: string, heading: string | null): FilePath | "vault" | OpenProblem {
    const f = this.files.get(fileKey(raw));
    if (f === undefined) {
      return { path: raw, reason: "notFound" };
    }
    if (!isMd(nameOf(f.path))) {
      return { path: raw, reason: "notMarkdown" };
    }
    const key = fileKey(f.path);
    if (!this.registered.has(key)) {
      const rel = this.inVault.get(key);
      if (rel !== undefined) {
        this.pushVaultRequest({ kind: "openNote", id: ++this.nextId, session: this.vaultSession, path: rel, heading, handOver: false });
        return "vault";
      }
      this.registered.add(key);
    }
    this.pushFileRequest({ kind: "openTab", path: f.path, name: nameOf(f.path), heading });
    return f.path;
  }

  // ───────────── コマンド ─────────────

  takeFileRequests(): FileWindowRequests {
    const requests = this.fileRequests;
    this.fileRequests = [];
    const inVault = [...this.registered].filter((k) => this.inVault.has(k)).map((k) => this.files.get(k)?.path ?? k);
    return { session: this.session, requests, inVault };
  }

  takeVaultRequests(): VaultWindowRequest[] {
    const r = this.vaultRequests;
    this.vaultRequests = [];
    return r;
  }

  readFile(path: FilePath): FileContent {
    const f = this.requireRegistered(path);
    const eol = countEols(f.text);
    return {
      path: f.path,
      text: f.text,
      bom: f.bom,
      eol,
      fingerprint: this.fp(f),
      readOnly: f.invalidUtf8 ? "invalidUtf8" : eol.loneCr > 0 ? "loneCr" : null,
      leftovers: [],
      restoredFrom: null,
    };
  }

  saveFile(path: FilePath, text: string, bom: boolean, expected: Fingerprint | null): SaveFileOutcome {
    this.requireRegistered(path, true);
    const f = this.files.get(fileKey(path));
    if (f === undefined) {
      if (expected !== null) {
        return { status: "missing" };
      }
      const created: MockFile = { path, text, bom, invalidUtf8: false, modified: this.tick() };
      this.files.set(fileKey(path), created);
      return { status: "saved", fingerprint: this.fp(created), created: String(created.modified) };
    }
    const disk = this.fp(f);
    if (expected === null || !sameFp(expected, disk)) {
      return { status: "conflict", disk };
    }
    f.text = text;
    f.bom = bom;
    f.invalidUtf8 = false;
    f.modified = this.tick();
    return { status: "saved", fingerprint: this.fp(f), created: null };
  }

  pickFileSavePath(from: FilePath): FilePath | null {
    // 外部で削除されたファイルのタブからも選べる（登録だけを確かめる。実物と同じ）
    this.requireRegistered(from, true);
    const chosen = this.saveDialog;
    if (chosen === null) {
      return null;
    }
    const path = withMdExtension(chosen);
    this.registered.add(fileKey(path));
    return path;
  }

  closeFile(path: FilePath): null {
    if (!this.registered.delete(fileKey(path))) {
      fail({ kind: "invalidPath", path, violation: "notOpenedFile" });
    }
    return null;
  }

  saveAttachment(from: FilePath, fileName: string, bytes: Uint8Array): { name: string } {
    this.requireRegistered(from);
    if (!IMAGE_EXT.has(extOf(fileName))) {
      fail({ kind: "invalidPath", path: fileName, violation: "notOpenedFile" });
    }
    const folder = folderOf(from);
    let name = fileName;
    for (let n = 1; this.files.has(fileKey(`${folder}\\${name}`)); n += 1) {
      const dot = fileName.lastIndexOf(".");
      name = dot < 0 ? `${fileName} ${n}` : `${fileName.slice(0, dot)} ${n}${fileName.slice(dot)}`;
    }
    this.files.set(fileKey(`${folder}\\${name}`), {
      path: `${folder}\\${name}`,
      text: `(${bytes.length} bytes)`,
      bom: false,
      invalidUtf8: false,
      modified: this.tick(),
    });
    return { name };
  }

  /** 字面で解決する（リンク元のフォルダからの相対パス）。範囲の中か、と結果のパス */
  private resolveTarget(from: FilePath, target: string): { path: string; heading: string | null; within: boolean } | "absolute" {
    const hash = target.indexOf("#");
    const raw = hash < 0 ? target : target.slice(0, hash);
    const heading = hash < 0 || hash === target.length - 1 ? null : decodeURIComponent(target.slice(hash + 1));
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return "absolute";
    }
    if (decoded === "" || /^[a-z][a-z0-9+.-]*:/i.test(decoded) || decoded.startsWith("/") || decoded.startsWith("\\")) {
      return "absolute";
    }
    const base = folderOf(from).split("\\");
    const parts = [...base];
    for (const p of decoded.split(/[/\\]/)) {
      if (p === "" || p === ".") continue;
      if (p === "..") {
        if (parts.length > 1) parts.pop();
        continue;
      }
      parts.push(p);
    }
    const within = parts.length > base.length && base.every((b, i) => fileKey(b) === fileKey(parts[i] ?? ""));
    return { path: parts.join("\\"), heading, within };
  }

  openLink(from: FilePath, target: string): FileLinkOutcome {
    this.requireRegistered(from);
    const r = this.resolveTarget(from, target);
    if (r === "absolute") {
      return { status: "unsupported", reason: "absolute" };
    }
    const candidates = isMd(nameOf(r.path)) ? [r.path] : [`${r.path}.md`, r.path];
    const found = candidates.find((c) => this.files.has(fileKey(c)));
    if (found === undefined) {
      return { status: "notFound" };
    }
    const f = this.files.get(fileKey(found));
    if (f === undefined) {
      return { status: "notFound" };
    }
    if (isMd(nameOf(f.path))) {
      const routed = this.route(f.path, r.heading);
      if (routed === "vault") return { status: "openedInVault" };
      if (typeof routed === "object") return { status: "notFound" };
      return { status: "openedInFileMode", path: routed, heading: r.heading };
    }
    if (!r.within) {
      return { status: "unsupported", reason: "outside" };
    }
    const ext = extOf(nameOf(f.path));
    if (!OPENABLE.has(ext)) {
      return { status: "attachmentUnsupportedType", extension: ext };
    }
    this.openedAttachments.push(f.path);
    this.host.openExternalFile(f.path);
    return { status: "attachmentOpened" };
  }

  resolveImage(from: FilePath, target: string): FileImageResolution {
    this.requireRegistered(from);
    const r = this.resolveTarget(from, target);
    if (r === "absolute" || !r.within || !IMAGE_EXT.has(extOf(nameOf(r.path)))) {
      return { status: "outside" };
    }
    const f = this.files.get(fileKey(r.path));
    return f === undefined ? { status: "notFound" } : { status: "found", path: f.path };
  }

  revealAttachment(from: FilePath, target: string): null {
    this.requireRegistered(from);
    const r = this.resolveTarget(from, target);
    if (r === "absolute" || !r.within) {
      fail({ kind: "invalidPath", path: from, violation: "notOpenedFile" });
    }
    if (!this.files.has(fileKey(r.path))) {
      fail({ kind: "notFound", path: target });
    }
    this.revealed.push(r.path);
    return null;
  }

  openFolderAsVault(path: FilePath): null {
    this.requireRegistered(path);
    const id = ++this.nextId;
    this.pendingOpenVault.set(id, path);
    this.pushVaultRequest({ kind: "openVault", id, path: folderOf(path) });
    return null;
  }

  handOver(path: FilePath): { id: number } {
    this.requireRegistered(path);
    const rel = this.inVault.get(fileKey(path));
    if (rel === undefined) {
      fail({ kind: "invalidPath", path, violation: "notOpenedFile" });
    }
    const id = ++this.nextId;
    this.pushVaultRequest({ kind: "openNote", id, session: this.vaultSession, path: rel, heading: null, handOver: true });
    this.pendingHandOver.set(id, path);
    return { id };
  }

  private readonly pendingHandOver = new Map<number, string>();

  report(id: number, outcome: WindowRequestOutcome): null {
    this.reports.push({ id, outcome });
    const path = this.pendingHandOver.get(id);
    if (path !== undefined) {
      this.pendingHandOver.delete(id);
      this.pushFileRequest({ kind: "handOverFinished", id, path, outcome });
    }
    // 「このフォルダを Vault として開く」が開けたら、そのファイルが Vault の中なら引き継ぎを始める（実物と同じ）
    const opened = this.pendingOpenVault.get(id);
    if (opened !== undefined) {
      this.pendingOpenVault.delete(id);
      const key = fileKey(opened);
      if (outcome === "opened" && this.registered.has(key) && this.inVault.has(key)) {
        this.pushFileRequest({ kind: "startHandOver", path: opened });
      }
    }
    return null;
  }

  /** テスト用：引き継ぎの結果を Vault のウィンドウの代わりに返す */
  finishHandOver(id: number, outcome: WindowRequestOutcome): void {
    this.report(id, outcome);
  }

  pickFilesToOpen(): PickFilesOutcome {
    if (this.openDialog === null) {
      return { status: "cancelled" };
    }
    return { status: "done", problems: this.launch(...this.openDialog) };
  }

  createNewFile(): CreateNewFileOutcome {
    const chosen = this.saveDialog;
    if (chosen === null) {
      return { status: "cancelled" };
    }
    const path = withMdExtension(chosen);
    const key = fileKey(path);
    if (this.registered.has(key)) {
      this.pushFileRequest({ kind: "openTab", path, name: nameOf(path), heading: null });
      return { status: "alreadyOpen" };
    }
    if (this.files.has(key)) {
      fail({ kind: "alreadyExists", path });
    }
    const rel = this.inVault.get(key);
    if (rel !== undefined) {
      this.pushVaultRequest({ kind: "createNote", id: ++this.nextId, session: this.vaultSession, path: rel });
      return { status: "delegatedToVault" };
    }
    this.addFile(path, "");
    this.registered.add(key);
    this.pushFileRequest({ kind: "openTab", path, name: nameOf(path), heading: null });
    return { status: "openedInFileMode", path };
  }

  focusIfOpen(path: VaultPath, focus: boolean): boolean {
    const file = this.owned.get(fileKey(path));
    if (file === undefined) return false;
    // 引き継ぎ中のファイルは Vault のウィンドウに開かせる
    if ([...this.pendingHandOver.values()].some((p) => fileKey(p) === fileKey(file))) return false;
    if (focus) {
      this.pushFileRequest({ kind: "openTab", path: file, name: nameOf(file), heading: null });
    }
    return true;
  }

  // ───────────── 内部 ─────────────

  private requireRegistered(path: FilePath, allowMissing = false): MockFile {
    if (!this.registered.has(fileKey(path))) {
      fail({ kind: "invalidPath", path, violation: "notOpenedFile" });
    }
    const f = this.files.get(fileKey(path));
    if (f === undefined) {
      if (allowMissing) {
        return { path, text: "", bom: false, invalidUtf8: false, modified: 0 };
      }
      fail({ kind: "notFound", path });
    }
    return f;
  }

  private mustFile(path: string): MockFile {
    const f = this.files.get(fileKey(path));
    if (f === undefined) {
      throw new Error(`モックにファイルが無い: ${path}`);
    }
    return f;
  }

  private tick(): number {
    this.clock += 1;
    return this.clock;
  }

  private fp(f: MockFile): Fingerprint {
    const content = (f.bom ? BOM : "") + f.text;
    return { modified: String(f.modified), size: utf8Length(content), sha256: mockHash(content) };
  }
}

/** 拡張子が無ければ `.md` を付ける。`.md` 以外の拡張子は断る（実物の check_new_target と同じ） */
function withMdExtension(chosen: string): string {
  const name = nameOf(chosen);
  if (isMd(name)) return chosen;
  if (name.includes(".")) {
    fail({ kind: "invalidPath", path: chosen, violation: "invalidName" });
  }
  return `${chosen}.md`;
}

function sameFp(a: Fingerprint, b: Fingerprint): boolean {
  return a.modified === b.modified && a.size === b.size && a.sha256 === b.sha256;
}
