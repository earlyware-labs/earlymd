// 画面用のモック IPC（実装計画 T02）。
// メモリ上の仮の Vault を持ち、契約（docs/contracts/ipc.md）どおりに答える。外部変更・監視のあふれ・
// 索引の完成などのイベントも、テストや開発用の画面から起こせる。
//
// 実物との違い（モックの簡略化）：
// - リンク・タグの抽出は簡易版（コードブロック内も拾う。フロントマターのタグは見ない）
// - 指紋の sha256 は本物の SHA-256 ではない
// - イベントは同期で届く（実物は非同期）。コマンドの結果は構造化複製して返す

import type { CommandArgs, CommandResult, IpcBackend, Unlisten } from "../backend";
import type {
  ChangeOrigin,
  CommandName,
  ConfigNotice,
  EntryKind,
  EventName,
  EventPayloads,
  FileEntry,
  Fingerprint,
  IpcError,
  LeftoverFile,
  LinkEdit,
  LinkKind,
  LinkResolution,
  LinkSource,
  LinkUpdateIssue,
  LinkUpdateReport,
  LinkUpdateSkipReason,
  OpenNote,
  OpenNoteEdits,
  RescanReason,
  SaveAttachmentArgs,
  SaveFileAttachmentArgs,
  SavedFileAttachment,
  SearchLineMatch,
  SearchNoteHit,
  Settings,
  TagEntry,
  TrashOutcome,
  VaultChange,
  VaultPath,
  VaultState,
} from "../generated/contract";
import {
  baseName,
  checkPath,
  countEols,
  findLinks,
  findTags,
  endsWithMd,
  compareKeys,
  normalizeAttachmentFolder,
  isAbsoluteWindowsPath,
  isHidden,
  isSameOrUnder,
  joinPath,
  isSyncableNewName,
  lastNormalizedName,
  leftoverInfo,
  lower,
  decodeComponent,
  encodeLinkPath,
  matchedSubstrings,
  mockHash,
  normalizeForSearch,
  parentOf,
  relativePath,
  resolveRelative,
  searchTerms,
  splitLines,
  splitMarkdownTarget,
  stripMd,
  stripUnsyncablePrefix,
  utf8Length,
  type FoundLink,
} from "./text";
import { sameFingerprint } from "../fingerprint";
import { MockFileMode } from "./fileModeMock";

/** Vault のイベント（`main` にだけ届く。IPC 契約 1.8） */
const VAULT_EVENTS: ReadonlySet<EventName> = new Set<EventName>(["vault-changed", "index-ready", "vault-rescan"]);

/** ファイルの日時の初期値（TS1。指定が無ければ files の並びの順に決まった値） */
export interface MockSeedTimes {
  modified?: number;
  created?: number;
}

/** ファイル 1 つの初期値。文字列ならその本文のノート、null ならフォルダ */
export type MockFileSeed =
  | string
  | null
  | ({ text: string; bom?: boolean; invalidUtf8?: boolean } & MockSeedTimes)
  /** ファイルの中身を UTF-8 で読んだままの文字列（BOM を含みうる）。BOM の判定は読み込み時の 1 回だけ */
  | ({ raw: string } & MockSeedTimes)
  | ({ bytes: Uint8Array } & MockSeedTimes);

export interface MockOptions {
  /** Vault のフォルダの絶対パス */
  root?: string;
  /** Vault の中身（Vault からの相対パス → 初期値）。親フォルダは自動で作る */
  files?: Record<string, MockFileSeed>;
  /** true（既定）なら、`open_vault` の後に非同期で索引を完成させて `index-ready` を送る */
  autoIndex?: boolean;
  /** `pick_vault_folder` の戻り値（既定は root） */
  pickResult?: string | null;
  settings?: Partial<Settings>;
  /** 最初の `get_settings` が返す設定ファイルの問題の知らせ（既定は無し） */
  settingsNotices?: ConfigNotice[];
  /**
   * このモックが演じるウィンドウ（IPC 契約 1.8）。既定は `main`。Vault のイベントは `main` にだけ、
   * ファイルモードのイベントは `file` にだけ届く（実物の `emit_to` と自分のウィンドウあての受け取りと同じ）
   */
  windowLabel?: "main" | "file";
}

interface Entry {
  path: string;
  kind: EntryKind;
  text: string;
  bom: boolean;
  invalidUtf8: boolean;
  bytes: Uint8Array | null;
  modified: number;
  /** 作成日時（IPC 契約 1.7。モックでは作ったときの時計の値。名前変更・移動・保存では変えない） */
  created: number;
}

type Handlers = { [K in CommandName]: (args: CommandArgs<K>) => CommandResult<K> };

const DEFAULT_SETTINGS: Settings = {
  version: 1,
  lastVault: null,
  attachmentFolder: "attachments",
  autosaveDelayMs: 2000,
  layout: { leftWidth: 260, rightWidth: 280, leftOpen: true, rightOpen: true },
};

/** `open_attachment` が開く拡張子（設計書 10 章） */
const OPENABLE = new Set([
  "pdf", "txt", "csv", "docx", "xlsx", "pptx",
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "mp3", "wav", "mp4",
]);

const BOM = "\ufeff";

function fail(error: IpcError): never {
  throw error;
}

function kindOf(path: string): EntryKind {
  return path.toLowerCase().endsWith(".md") ? "note" : "file";
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0");
}

export class MockBackend implements IpcBackend {
  readonly root: string;
  /** 呼ばれたコマンドの記録（テストで確かめる） */
  readonly calls: Array<{ command: CommandName; args: unknown }> = [];
  /** `open_attachment` で開いたパス */
  readonly openedAttachments: VaultPath[] = [];
  /** `reveal_in_explorer` で示したパス */
  readonly revealed: VaultPath[] = [];
  /** `open_external` で開いた URL */
  readonly openedUrls: string[] = [];

  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Map<EventName, Set<(payload: never) => void>>();
  private readonly failures = new Map<CommandName, IpcError[]>();
  private readonly trashOutcomes = new Map<string, TrashOutcome>();
  private readonly saveRaces = new Map<string, string>();
  private readonly linkFailures = new Map<string, LinkUpdateSkipReason>();
  private readonly autoIndex: boolean;
  private pickResult: string | null;
  private settings: Settings;
  /** まだ返していない設定ファイルの問題の知らせ（最初の get_settings だけが返す） */
  private settingsNotices: ConfigNotice[];
  private vaultState: VaultState = {
    version: 1,
    openTabs: [],
    activeTab: null,
    expandedFolders: [],
    fileSortOrder: "nameAsc",
    tagSortOrder: "nameAsc",
  };
  private vaultOpen = false;
  /** 開いている Vault の番号（`VaultInfo.session`）。開くたびに 1 増える（0 は未オープン） */
  private sessionNo = 0;
  private indexReady = false;
  private rescanning = false;
  private clock = 0;
  private readonly handlers: Handlers;
  /** このモックが演じるウィンドウ（IPC 契約 1.8） */
  readonly windowLabel: "main" | "file";
  /** ファイルモード（IPC 契約 1.8）の仮のファイル群と頼みの列 */
  readonly fileMode: MockFileMode;

  constructor(options: MockOptions = {}) {
    this.windowLabel = options.windowLabel ?? "main";
    this.fileMode = new MockFileMode({
      emit: (event, payload, target) => {
        if (target === this.windowLabel) {
          this.deliver(event, payload);
        }
      },
      openExternalFile: () => {},
    });
    this.root = options.root ?? "C:\\Users\\me\\Notes";
    this.autoIndex = options.autoIndex ?? true;
    this.pickResult = options.pickResult === undefined ? this.root : options.pickResult;
    this.settings = { ...DEFAULT_SETTINGS, ...options.settings };
    this.settingsNotices = [...(options.settingsNotices ?? [])];
    for (const [path, seed] of Object.entries(options.files ?? {})) {
      this.putSeed(path, seed);
    }
    this.handlers = this.createHandlers();
  }

  // ───────────── IpcBackend ─────────────

  invoke<K extends CommandName>(command: K, args: CommandArgs<K>): Promise<CommandResult<K>> {
    this.calls.push({ command, args: structuredClone(args) });
    try {
      const injected = this.failures.get(command)?.shift();
      if (injected !== undefined) {
        fail(injected);
      }
      const handler = this.handlers[command] as (a: CommandArgs<K>) => CommandResult<K>;
      return Promise.resolve(structuredClone(handler(structuredClone(args))));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  saveAttachment(args: SaveAttachmentArgs, bytes: Uint8Array): Promise<VaultPath> {
    this.calls.push({ command: "save_attachment", args: { ...args, size: bytes.length } });
    try {
      const injected = this.failures.get("save_attachment")?.shift();
      if (injected !== undefined) {
        fail(injected);
      }
      // 先頭の空白・`~$` は取り除いて保存する（Rust と同じ。設計書 6.4。O1）
      return Promise.resolve(this.storeAttachment(stripUnsyncablePrefix(args.fileName), bytes, args.fileName));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  saveFileAttachment(args: SaveFileAttachmentArgs, bytes: Uint8Array): Promise<SavedFileAttachment> {
    this.calls.push({ command: "save_file_attachment", args: { ...args, size: bytes.length } });
    try {
      const injected = this.failures.get("save_file_attachment")?.shift();
      if (injected !== undefined) {
        fail(injected);
      }
      return Promise.resolve(this.fileMode.saveAttachment(args.from, args.fileName, bytes));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  listen<E extends EventName>(event: E, handler: (payload: EventPayloads[E]) => void): Promise<Unlisten> {
    let set = this.listeners.get(event);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const h = handler as (payload: never) => void;
    set.add(h);
    return Promise.resolve(() => {
      set.delete(h);
    });
  }

  // ───────────── テスト・開発用の操作 ─────────────

  /** 開いている Vault の番号（`VaultInfo.session`。未オープンなら 0） */
  get session(): number {
    return this.sessionNo;
  }

  /**
   * イベントをそのまま送る（前の Vault の番号を付けた遅れたイベントなど、実物でだけ起きる順序を作るため）。
   * 一覧などの中身は変えない
   */
  emitEvent<E extends EventName>(event: E, payload: EventPayloads[E]): void {
    this.deliver(event, payload);
  }

  /** 次に `command` を呼んだとき、1 回だけ `error` で失敗させる */
  failNext(command: CommandName, error: IpcError): void {
    const list = this.failures.get(command) ?? [];
    list.push(error);
    this.failures.set(command, list);
  }

  /** `trash_entry(path)` の結果を決める（既定は `trashed`） */
  setTrashOutcome(path: VaultPath, outcome: TrashOutcome): void {
    this.trashOutcomes.set(lower(path), outcome);
  }

  /** 次の `save_note(path)` の置き換え直前に、外部が `text` を書き込んだことにする（設計書 8.3 の 4） */
  injectSaveRace(path: VaultPath, text: string): void {
    this.saveRaces.set(lower(path), text);
  }

  /** リンクの一括書き換えで、このノート（移動後のパス）を書き換えなかったことにする */
  failLinkUpdate(path: VaultPath, reason: LinkUpdateSkipReason): void {
    this.linkFailures.set(lower(path), reason);
  }

  setPickResult(path: string | null): void {
    this.pickResult = path;
  }

  /** 初回の索引を完成させ、`index-ready` を送る */
  completeIndexing(): void {
    if (!this.vaultOpen || this.indexReady) {
      return;
    }
    this.indexReady = true;
    this.emit("index-ready", { session: this.sessionNo, noteCount: this.notes().length });
  }

  /** 監視のあふれなどで再走査を始めたことにする（`finishRescan` まで続く） */
  startRescan(reason: RescanReason = { kind: "overflow" }): void {
    this.rescanning = true;
    this.emit("vault-rescan", { phase: "started", session: this.sessionNo, reason });
  }

  finishRescan(): void {
    this.rescanning = false;
    this.emit("vault-rescan", { phase: "finished", session: this.sessionNo, entries: this.listEntries() });
  }

  /** 外部のアプリがノートを書いた（無ければ作った）ことにする */
  externalWrite(path: VaultPath, text: string, options: { bom?: boolean } = {}): void {
    const changes: VaultChange[] = this.ensureParents(path, "external");
    const existing = this.entries.get(lower(path));
    if (existing === undefined) {
      const entry = this.newEntry(path, kindOf(path), text, options.bom ?? false);
      changes.push(this.createdChange(entry, "external"));
    } else {
      existing.text = text;
      existing.bom = options.bom ?? existing.bom;
      existing.invalidUtf8 = false;
      existing.bytes = null;
      existing.modified = this.tick();
      changes.push(this.modifiedChange(existing, "external"));
    }
    this.emitChanges(changes);
  }

  /**
   * ファイルの日時を変える（テスト用。TS1）。`notify` が true なら、外部の変更として `modified`（同じ指紋のことがある）を送る。
   * false なら知らせない（監視が気づかない変化。再走査の `finished` の一覧で届く）。
   */
  setTimes(path: VaultPath, times: { modified?: number; created?: number }, notify = false): void {
    const entry = this.mustGet(path);
    if (times.modified !== undefined) entry.modified = times.modified;
    if (times.created !== undefined) entry.created = times.created;
    this.clock = Math.max(this.clock, entry.modified, entry.created);
    if (notify && entry.kind !== "folder") this.emitChanges([this.modifiedChange(entry, "external")]);
  }

  /** 外部のアプリが削除したことにする */
  externalRemove(path: VaultPath): void {
    const entry = this.mustGet(path);
    this.removeTree(entry.path);
    this.emitChanges([{ type: "removed", path: entry.path, kind: entry.kind, origin: "external" }]);
  }

  /** 外部のアプリが名前変更・移動したことにする */
  externalRename(from: VaultPath, to: VaultPath): void {
    const entry = this.mustGet(from);
    const fromPath = entry.path;
    const changes = this.ensureParents(to, "external");
    this.moveTree(fromPath, to);
    changes.push({ type: "renamed", from: fromPath, to, kind: entry.kind, origin: "external" });
    this.emitChanges(changes);
  }

  /** ファイルの中身（BOM を含む。UTF-8 で読んだままの文字列。無ければ null） */
  rawFile(path: VaultPath): string | null {
    const entry = this.entries.get(lower(path));
    return entry === undefined ? null : (entry.bom ? BOM : "") + entry.text;
  }

  /** ファイルの今の本文（テストで確かめる。無ければ null） */
  fileText(path: VaultPath): string | null {
    return this.entries.get(lower(path))?.text ?? null;
  }

  exists(path: VaultPath): boolean {
    return this.entries.has(lower(path));
  }

  // ───────────── コマンドの中身 ─────────────

  private createHandlers(): Handlers {
    return {
      open_vault: ({ path }) => {
        if (lower(path) !== lower(this.root)) {
          fail({ kind: "notFound", path });
        }
        this.vaultOpen = true;
        this.sessionNo += 1;
        this.indexReady = false;
        this.rescanning = false;
        if (this.autoIndex) {
          setTimeout(() => this.completeIndexing(), 0);
        }
        return {
          vault: { root: this.root, name: baseName(this.root.replaceAll("\\", "/")), session: this.sessionNo },
          entries: this.listEntries(),
          leftovers: this.leftovers(),
          indexReady: false,
        };
      },
      pick_vault_folder: () => this.pickResult,
      read_note: ({ path }) => {
        this.requireVault();
        this.validate(path);
        const entry = this.mustGet(path);
        if (entry.kind !== "note") {
          fail({ kind: "wrongKind", path });
        }
        const eol = countEols(entry.text);
        return {
          path: entry.path,
          text: entry.text,
          bom: entry.bom,
          eol,
          fingerprint: this.fingerprint(entry),
          readOnly: entry.invalidUtf8 ? "invalidUtf8" : eol.loneCr > 0 ? "loneCr" : null,
        };
      },
      save_note: ({ path, text, bom, expected }) => {
        this.requireVault();
        this.validate(path);
        const entry = this.entries.get(lower(path));
        if (entry !== undefined && entry.kind === "folder") {
          fail({ kind: "wrongKind", path });
        }
        if (entry === undefined) {
          if (expected !== null) {
            return { status: "missing" };
          }
          this.requireFolder(parentOf(path));
          this.validateNewName(path);
          const created = this.newEntry(path, kindOf(path), text, bom);
          this.emitChanges([this.createdChange(created, "app")]);
          return { status: "saved", fingerprint: this.fingerprint(created), created: String(created.created) };
        }
        const disk = this.fingerprint(entry);
        if (expected === null || !sameFingerprint(disk, expected)) {
          return { status: "conflict", disk };
        }
        const race = this.saveRaces.get(lower(path));
        this.saveRaces.delete(lower(path));
        if (race !== undefined) {
          const copyPath = joinPath(parentOf(entry.path), `${stripMd(baseName(entry.path))} (競合 ${this.stamp()}).md`);
          const copy = this.newEntry(copyPath, "note", race, entry.bom);
          this.writeEntry(entry, text, bom);
          this.emitChanges([this.createdChange(copy, "app")]);
          return {
            status: "savedWithConflictCopy",
            fingerprint: this.fingerprint(entry),
            conflictCopy: copy.path,
            created: String(entry.created),
          };
        }
        this.writeEntry(entry, text, bom);
        return { status: "saved", fingerprint: this.fingerprint(entry), created: String(entry.created) };
      },
      create_note: ({ path }) => {
        this.requireVault();
        const target = lower(path).endsWith(".md") ? path : `${path}.md`;
        this.validate(target);
        // 調べるのは拡張子を補った作成先、拒むときの path は受け取った引数のまま（Rust と同じ）
        this.validateNewName(target, path);
        this.requireAbsent(target);
        this.requireFolder(parentOf(target));
        const entry = this.newEntry(target, "note", "", false);
        this.emitChanges([this.createdChange(entry, "app")]);
        return entry.path;
      },
      create_folder: ({ path }) => {
        this.requireVault();
        this.validate(path);
        this.validateNewName(path);
        this.requireAbsent(path);
        this.requireFolder(parentOf(path));
        const folder = this.newEntry(path, "folder", "", false);
        this.emitChanges([this.createdChange(folder, "app")]);
        return null;
      },
      rename_entry: ({ from, to, updateLinks, openNotes }) => {
        this.requireVault();
        this.validateMutation(from);
        this.validate(to);
        // 名前を変えずに移動するだけなら、新しい名前の規則は当てない（Rust の plan_rename と同じ）
        if (baseName(to) !== baseName(from)) this.validateNewName(to);
        const entry = this.mustGet(from);
        if (lower(from) !== lower(to)) {
          this.requireAbsent(to);
        }
        this.requireFolder(parentOf(to));
        if (entry.kind === "folder" && isSameOrUnder(to, entry.path) && lower(to) !== lower(entry.path)) {
          fail({ kind: "invalidPath", path: to, violation: "invalidName" });
        }
        if (updateLinks) {
          this.requireLinkUpdatesAllowed();
        }
        const fromPath = entry.path;
        const before = this.allPaths();
        const sources = this.notes().map((n) => ({ path: n.path, text: n.text }));
        const fingerprintsBefore = new Map(
          this.notes()
            .filter((n) => isSameOrUnder(n.path, fromPath))
            .map((n) => [lower(n.path), this.fingerprint(n)]),
        );
        const moved = this.moveTree(fromPath, to);
        const changes: VaultChange[] = [{ type: "renamed", from: fromPath, to, kind: entry.kind, origin: "app" }];
        let linkUpdate: LinkUpdateReport | null = null;
        if (updateLinks) {
          linkUpdate = this.updateLinksIn(fromPath, to, before, sources, openNotes, changes);
        }
        this.emitChanges(changes);
        return {
          moved: moved
            .filter((m) => m.kind === "note")
            .map((m) => ({
              from: m.from,
              to: m.to,
              before: fingerprintsBefore.get(lower(m.from)) ?? this.fingerprint(this.mustGet(m.to)),
              after: this.fingerprint(this.mustGet(m.to)),
            })),
          linkUpdate,
        };
      },
      update_links: ({ from, to, notes, openNotes }) => {
        this.requireVault();
        this.requireLinkUpdatesAllowed();
        // 移動前の状態を、今の状態から逆算して作る
        const before = this.allPaths().map((p) => (isSameOrUnder(p, to) ? from + p.slice(to.length) : p));
        const wanted = new Set(notes.map(lower));
        const sources = this.notes()
          .filter((n) => wanted.has(lower(n.path)))
          .map((n) => ({ path: isSameOrUnder(n.path, to) ? from + n.path.slice(to.length) : n.path, text: n.text }));
        const changes: VaultChange[] = [];
        const report = this.updateLinksIn(from, to, before, sources, openNotes, changes);
        this.emitChanges(changes);
        return report;
      },
      preview_rename: ({ from }) => {
        this.requireVault();
        this.validateMutation(from);
        const entry = this.mustGet(from);
        const before = this.allPaths();
        const sources: LinkSource[] = [];
        let total = 0;
        for (const note of this.notes()) {
          const links = findLinks(note.text).filter((l) => {
            const target = this.resolveFound(l, note.path, before);
            return target !== null && isSameOrUnder(target, entry.path);
          });
          if (links.length > 0) {
            total += links.length;
            sources.push({ path: note.path, links: links.map((l) => ({ line: l.line, lineText: l.lineText })) });
          }
        }
        return { total, sources, accurate: this.indexReady && !this.rescanning };
      },
      trash_entry: ({ path }) => {
        this.requireVault();
        this.validateMutation(path);
        const entry = this.mustGet(path);
        const outcome = this.trashOutcomes.get(lower(path)) ?? { status: "trashed" };
        const changes: VaultChange[] = [];
        if (outcome.status === "trashed") {
          this.removeTree(entry.path);
          changes.push({ type: "removed", path: entry.path, kind: entry.kind, origin: "app" });
        } else if (outcome.status === "partial" || outcome.status === "permanentlyDeleted") {
          const keep = outcome.remaining.map(lower);
          for (const p of this.allPaths()) {
            const isKept = keep.some((k) => isSameOrUnder(k, p) || isSameOrUnder(p, k));
            if (isSameOrUnder(p, entry.path) && !isKept && this.entries.has(lower(p))) {
              const removed = this.mustGet(p);
              this.removeTree(p);
              changes.push({ type: "removed", path: p, kind: removed.kind, origin: "app" });
            }
          }
        }
        this.emitChanges(changes);
        return outcome;
      },
      save_attachment: () => fail({ kind: "internal", message: "save_attachment は saveAttachment で呼ぶ" }),
      open_attachment: ({ path }) => {
        this.requireVault();
        this.validate(path);
        const entry = this.mustGet(path);
        const m = /\.([^./]+)$/.exec(entry.path);
        const extension = m === null ? "" : m[1].toLowerCase();
        if (!OPENABLE.has(extension)) {
          return { status: "unsupportedType", extension };
        }
        this.openedAttachments.push(entry.path);
        return { status: "opened" };
      },
      reveal_in_explorer: ({ path }) => {
        this.requireVault();
        this.validate(path);
        this.revealed.push(this.mustGet(path).path);
        return null;
      },
      open_external: ({ url }) => {
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          fail({ kind: "forbiddenUrl", url });
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          fail({ kind: "forbiddenUrl", url });
        }
        this.openedUrls.push(url);
        return null;
      },
      search: ({ query, unsaved, maxNotes }) => {
        // 未保存の本文のパスも共通のパス検証を通す（契約 3.1。検索語が空でも。Rust の index::search と同じ順）
        for (const u of unsaved) this.validate(u.path);
        this.requireIndex();
        const terms = searchTerms(query);
        const unsavedMap = new Map(unsaved.map((u) => [lower(u.path), u.text]));
        const hits: SearchNoteHit[] = [];
        if (terms.length > 0) {
          for (const note of this.notes()) {
            const text = unsavedMap.get(lower(note.path)) ?? note.text;
            const whole = normalizeForSearch(text).normalized;
            if (!terms.every((t) => whole.includes(t))) {
              continue;
            }
            const lines = splitLines(text);
            const matches: SearchLineMatch[] = [];
            lines.forEach((lineText, i) => {
              const matched = matchedSubstrings(lineText, terms);
              if (matched.length > 0) {
                matches.push({
                  at: { line: i + 1, lineText },
                  matched,
                  before: i > 0 ? lines[i - 1] : null,
                  after: i + 1 < lines.length ? lines[i + 1] : null,
                });
              }
            });
            hits.push({ path: note.path, matches });
          }
        }
        // パスの順（契約 3.1 のキーの順。Rust の VaultPath の順と同じ）
        hits.sort((a, b) => compareKeys(lower(a.path), lower(b.path)));
        const limit = maxNotes ?? 200;
        return { notes: hits.slice(0, limit), truncated: hits.length > limit };
      },
      get_tags: () => {
        this.requireIndex();
        // 大文字・小文字を区別しない（IPC 契約 1.2。Rust の index::Index::tags と同じ規則）。
        // キー（1 文字ずつ小文字）→ ノート（キー）→ そのノートで最初に現れた綴り
        const byTag = new Map<string, Map<string, { path: VaultPath; spelled: string }>>();
        for (const note of this.notes()) {
          for (const tag of findTags(note.text)) {
            const parts = tag.split("/").filter((p) => p !== "");
            for (let i = 1; i <= parts.length; i++) {
              const spelled = parts.slice(0, i).join("/");
              const key = lower(spelled);
              const notes = byTag.get(key) ?? new Map<string, { path: VaultPath; spelled: string }>();
              if (!notes.has(lower(note.path))) notes.set(lower(note.path), { path: note.path, spelled });
              byTag.set(key, notes);
            }
          }
        }
        // 表示の綴り：パスの順で最初のノートの綴りの最後の要素を、親の表示の後につなぐ
        const keys = [...byTag.keys()].sort(compareKeys);
        const shown = new Map<string, string>();
        const tags: TagEntry[] = [];
        for (const key of keys) {
          const entries = [...(byTag.get(key) ?? new Map<string, { path: VaultPath; spelled: string }>())]
            .sort(([a], [b]) => compareKeys(a, b))
            .map(([, v]) => v);
          const spelled = entries[0]?.spelled ?? key;
          const segment = spelled.slice(spelled.lastIndexOf("/") + 1);
          const slash = key.lastIndexOf("/");
          const parent = slash < 0 ? undefined : shown.get(key.slice(0, slash));
          const display = parent === undefined ? spelled : `${parent}/${segment}`;
          shown.set(key, display);
          tags.push({ tag: display, count: entries.length, notes: entries.map((e) => e.path) });
        }
        return tags;
      },
      get_backlinks: ({ path }) => {
        this.requireIndex();
        this.validate(path);
        const all = this.allPaths();
        const sources: LinkSource[] = [];
        for (const note of this.notes()) {
          const links = findLinks(note.text).filter((l) => {
            const target = this.resolveFound(l, note.path, all);
            return target !== null && lower(target) === lower(path);
          });
          if (links.length > 0) {
            sources.push({ path: note.path, links: links.map((l) => ({ line: l.line, lineText: l.lineText })) });
          }
        }
        return sources;
      },
      resolve_link: ({ target, kind, source }) => {
        this.requireIndex();
        return this.resolve(target, kind, source, this.allPaths());
      },
      list_note_names: () => {
        this.requireIndex();
        return this.notes().map((n) => ({ name: stripMd(baseName(n.path)), path: n.path }));
      },
      get_settings: () => {
        const notices = this.settingsNotices;
        this.settingsNotices = [];
        return { settings: this.settings, notices };
      },
      set_settings: ({ settings }) => {
        // Rust（config.rs の validate_settings）と同じ規則。tests/fixtures/settings-cases.json を両方で確かめる
        const last = settings.lastVault;
        if (last !== null && (last.trim() === "" || !isAbsoluteWindowsPath(last))) {
          fail({ kind: "invalidSettings", message: `lastVault: 絶対パスでない（${last}）` });
        }
        const folder = normalizeAttachmentFolder(settings.attachmentFolder);
        if ("violation" in folder) {
          fail({
            kind: "invalidSettings",
            message: `attachmentFolder: ${folder.violation}（${settings.attachmentFolder}）`,
          });
        }
        this.settings = { ...settings, version: 1, attachmentFolder: folder.ok };
        return this.settings;
      },
      get_vault_state: () => {
        this.requireVault();
        return this.vaultState;
      },
      take_file_window_requests: () => this.fileMode.takeFileRequests(),
      read_file: ({ path }) => this.fileMode.readFile(path),
      save_file: ({ path, text, bom, expected }) => this.fileMode.saveFile(path, text, bom, expected),
      pick_file_save_path: ({ from }) => this.fileMode.pickFileSavePath(from),
      close_file: ({ path }) => this.fileMode.closeFile(path),
      save_file_attachment: () =>
        fail({ kind: "internal", message: "save_file_attachment はバイト列で送る（saveFileAttachment）" }),
      open_file_link: ({ from, target }) => this.fileMode.openLink(from, target),
      resolve_file_image: ({ from, target }) => this.fileMode.resolveImage(from, target),
      reveal_file_attachment: ({ from, target }) => this.fileMode.revealAttachment(from, target),
      open_file_folder_as_vault: ({ path }) => this.fileMode.openFolderAsVault(path),
      hand_over_file_to_vault: ({ path }) => this.fileMode.handOver(path),
      pick_files_to_open: () => this.fileMode.pickFilesToOpen(),
      create_new_file: () => this.fileMode.createNewFile(),
      get_file_mode_state: () => structuredClone(this.fileMode.state),
      set_file_mode_state: ({ state }) => {
        this.fileMode.state = structuredClone(state);
        return null;
      },
      take_vault_window_requests: () => this.fileMode.takeVaultRequests(),
      report_vault_window_request: ({ id, outcome }) => this.fileMode.report(id, outcome),
      focus_if_open_in_file_mode: ({ path, focus }) => this.fileMode.focusIfOpen(path, focus),
      set_vault_state: ({ state }) => {
        this.requireVault();
        this.vaultState = state;
        return null;
      },
    };
  }

  // ───────────── リンク ─────────────

  /**
   * リンクを `paths`（その時点に存在するパスの一覧）の上で解決する（設計書 11.3、docs/contracts/ipc.md の `resolve_link`）。
   * 1. Wiki は `#` で見出しを分ける。Markdown はエンコードされていない最初の `#` で分ける
   * 2. Markdown のパスにエンコードされた区切り（`%2F`・`%5C`）があれば解決しない（候補も作成先も無し）
   * 3. Markdown のパスは `/` で区切って区切りごとに 1 回だけデコードする（見出しもデコードする）
   * 4. `/` を含まないリンクは Vault 全体からファイル名で探し、無ければ最上位に作る。
   *    `/` を含む Wiki リンクは Vault の最上位から、Markdown リンクはリンク元のフォルダからの相対で探す
   * 5. 求めたパス（`.md` を補った後）に共通のパス検証をかけ、通らなければ候補も作成先も返さない
   */
  private resolve(target: string, kind: LinkKind, source: VaultPath, paths: readonly string[]): LinkResolution {
    let name: string;
    let heading: string | null;
    if (kind === "markdown") {
      const split = splitMarkdownTarget(target);
      name = split.path;
      heading = split.heading === null ? null : decodeComponent(split.heading);
    } else {
      const hash = target.indexOf("#");
      name = hash < 0 ? target : target.slice(0, hash);
      heading = hash < 0 ? null : target.slice(hash + 1);
    }
    const unresolvable: LinkResolution = { candidates: [], heading, createPath: null };
    if (name === "") {
      // 同じノートの中：リンク元にも共通のパス検証をかける（Rust の resolve_query と同じ）
      return checkPath(source) === null ? { candidates: [source], heading, createPath: null } : unresolvable;
    }
    if (kind === "markdown" && /%(2f|5c)/i.test(name)) {
      return unresolvable;
    }
    let wanted: string | null;
    if (!name.includes("/")) {
      const fileName = kind === "markdown" ? decodeComponent(name) : name;
      wanted = fileName === "." || fileName === ".." ? null : fileName;
    } else {
      const resolved = kind === "markdown" ? resolveRelative(parentOf(source), name) : name.replace(/^\/+/, "");
      wanted = resolved === null || resolved === "" ? null : resolved;
    }
    if (wanted === null) {
      return unresolvable;
    }
    // `.md` で終わらなければ、まず `.md` を付けた名前で探し、無ければそのままの名前で探す（添付用）。
    // 作成先は `.md` を付けた名前。`.md` を付けた名前が検証を通らなければ解決しない（IPC 契約 1.2）
    const md = endsWithMd(wanted) ? wanted : `${wanted}.md`;
    if (checkPath(md) !== null) {
      return unresolvable;
    }
    const names = md !== wanted && checkPath(wanted) === null ? [md, wanted] : [md];
    // ファイル名で探す候補はファイルだけ（フォルダは含めない。Rust と同じ）
    const files = paths.filter((p) => this.entries.get(lower(p))?.kind !== "folder");
    for (const exact of names) {
      const candidates = name.includes("/")
        ? files.filter((p) => lower(p) === lower(exact))
        : files.filter((p) => lower(baseName(p)) === lower(exact)).sort();
      if (candidates.length > 0) {
        return { candidates, heading, createPath: null };
      }
    }
    return { candidates: [], heading, createPath: md };
  }

  /**
   * リンクの解決先（候補がちょうど 1 件のときだけ）。同じノートの中を指すリンク（`[[#見出し]]`・`[x](#見出し)`）は
   * ファイルを指さないので null（バックリンク・名前変更の影響に数えない。Rust の `Index::resolved` と同じ）
   */
  private resolveFound(link: FoundLink, source: VaultPath, paths: readonly string[]): string | null {
    if (link.target === "") {
      return null;
    }
    const r = this.resolve(link.target, link.kind, source, paths);
    return r.candidates.length === 1 ? r.candidates[0] : null;
  }

  /** 移動に合わせたリンクの文字列。変わらなければ null */
  private rewriteLink(link: FoundLink, newSource: string, newTarget: string, targetMoved: boolean): string | null {
    if (link.kind === "wiki") {
      if (!targetMoved) {
        return null;
      }
      const m = /^(!?)\[\[([^\]|#]*)(#[^\]|]*)?(\|[^\]]*)?\]\]$/.exec(link.text);
      if (m === null) {
        return null;
      }
      const keepExt = endsWithMd(m[2]);
      const full = keepExt ? newTarget : stripMd(newTarget);
      const t = m[2].includes("/") ? full : baseName(full);
      return `${m[1]}[[${t}${m[3] ?? ""}${m[4] ?? ""}]]`;
    }
    const m = /^(!?)\[([^\]]*)\]\(([^)\s]+)\)$/.exec(link.text);
    if (m === null) {
      return null;
    }
    const { path, heading } = splitMarkdownTarget(m[3]);
    const suffix = heading === null ? "" : `#${heading}`;
    // パスを含まないリンクはファイル名だけ、含むリンクはリンク元からの相対パスにする
    // （相対パスが同じフォルダになっても `./` を付け、ファイル名で探すリンクに変わらないようにする）
    let written = baseName(newTarget);
    if (path.includes("/")) {
      const rel = relativePath(parentOf(newSource), newTarget);
      written = rel.includes("/") ? rel : `./${rel}`;
    }
    const replaced = `${m[1]}[${m[2]}](${encodeLinkPath(written)}${suffix})`;
    return replaced === link.text ? null : replaced;
  }

  /**
   * リンクの書き換え（設計書 11.4 の 4）。開いているノートは書き換えず `openNoteEdits` に入れる。
   * `before` は移動前に存在したパス、`sources` は移動前のパスと本文。
   */
  private updateLinksIn(
    from: string,
    to: string,
    before: readonly string[],
    sources: ReadonlyArray<{ path: string; text: string }>,
    openNotes: readonly OpenNote[],
    changes: VaultChange[],
  ): LinkUpdateReport {
    const map = (p: string) => (isSameOrUnder(p, from) ? to + p.slice(from.length) : p);
    const open = new Map(openNotes.map((o) => [lower(o.path), o]));
    const report: LinkUpdateReport = { rewritten: [], openNoteEdits: [], notUpdated: [] };
    for (const source of sources) {
      const openNote = open.get(lower(source.path)) ?? open.get(lower(map(source.path)));
      const text = openNote?.unsavedText ?? source.text;
      const newSource = map(source.path);
      const edits: LinkEdit[] = [];
      /** 行ごとの書き換え（開いているノートに返す形を作る。契約 ipc.md 1.4） */
      const byLine = new Map<number, { lineText: string; parts: { column: number; original: string; replacement: string }[] }>();
      for (const link of findLinks(text)) {
        const target = this.resolveFound(link, source.path, before);
        if (target === null) {
          continue;
        }
        const newTarget = map(target);
        const targetMoved = lower(newTarget) !== lower(target);
        const sourceMoved = lower(parentOf(newSource)) !== lower(parentOf(source.path));
        // 相対パスの Markdown リンクは、リンク元が移動しても書き換えが要る
        const relative = link.kind === "markdown" && link.target.includes("/");
        if (!targetMoved && !(relative && sourceMoved)) {
          continue;
        }
        const replacement = this.rewriteLink(link, newSource, newTarget, targetMoved);
        if (replacement !== null) {
          edits.push({ at: { line: link.line, lineText: link.lineText }, original: link.text, replacement });
          const entry = byLine.get(link.line) ?? { lineText: link.lineText, parts: [] };
          entry.parts.push({ column: link.column, original: link.text, replacement });
          byLine.set(link.line, entry);
        }
      }
      if (edits.length === 0) {
        continue;
      }
      if (openNote !== undefined) {
        // 開いているノートには行ごとに 1 件（original はその行全体、replacement は同じ行のリンクをすべて書き換えた後の行）。
        // モックのリンクの抽出は行単位なので、複数行にまたがるリンク（実物では notUpdated に入れる）は見つからない
        const entry: OpenNoteEdits = { path: newSource, edits: lineEdits(byLine) };
        report.openNoteEdits.push(entry);
        continue;
      }
      const failure = this.linkFailures.get(lower(newSource));
      if (failure !== undefined) {
        this.linkFailures.delete(lower(newSource));
        const issue: LinkUpdateIssue = { path: newSource, reason: failure };
        report.notUpdated.push(issue);
        continue;
      }
      const entry = this.mustGet(newSource);
      this.writeEntry(entry, applyEdits(entry.text, edits), entry.bom);
      report.rewritten.push(entry.path);
      changes.push(this.modifiedChange(entry, "app"));
    }
    return report;
  }

  // ───────────── 添付 ─────────────

  private storeAttachment(fileName: string, bytes: Uint8Array, received: string = fileName): VaultPath {
    this.requireVault();
    const folder = this.settings.attachmentFolder;
    const changes: VaultChange[] = [];
    // 新しく作ることになるフォルダの名前を、何かを作る前にすべて調べる（Rust の ensure_folder と同じ。違反は
    // invalidSettings）
    const parts = folder.split("/").filter((p) => p !== "");
    for (let depth = 1; depth <= parts.length; depth++) {
      if (this.entries.has(lower(parts.slice(0, depth).join("/")))) continue;
      for (const part of parts.slice(depth - 1)) {
        if (!isSyncableNewName(part)) {
          fail({ kind: "invalidSettings", message: `attachmentFolder: unsyncableName（${part}）` });
        }
      }
      break;
    }
    // 取り除いた後も使えない名前（desktop.ini・_vti_ を含むなど）は保存しない（Rust と同じ）
    this.validateNewName(fileName, received);
    if (!this.entries.has(lower(folder))) {
      changes.push(...this.ensureParents(joinPath(folder, "x"), "app"));
    }
    const m = /^(.*?)(\.[^.]*)?$/.exec(fileName);
    const stem = m?.[1] ?? fileName;
    const ext = m?.[2] ?? "";
    let path = joinPath(folder, fileName);
    // 候補に .md を付けた名前（a.png.md）がある場合も重なりとして扱う（resolve_link が .md を先に探すため。Rust の attach.rs と同じ）
    const taken = (p: string) => this.entries.has(lower(p)) || (!/\.md$/i.test(p) && this.entries.has(lower(`${p}.md`)));
    for (let n = 1; taken(path); n++) {
      path = joinPath(folder, `${stem} ${n}${ext}`);
    }
    this.validate(path);
    const entry = this.newEntry(path, kindOf(path), "", false);
    entry.bytes = bytes.slice();
    changes.push(this.createdChange(entry, "app"));
    this.emitChanges(changes);
    return path;
  }

  // ───────────── 状態の操作 ─────────────

  private putSeed(path: string, seed: MockFileSeed): void {
    this.ensureParents(path, "external");
    if (seed === null) {
      this.newEntry(path, "folder", "", false);
    } else if (typeof seed === "string") {
      this.newEntry(path, kindOf(path), seed, false);
    } else if ("bytes" in seed) {
      const entry = this.newEntry(path, kindOf(path), "", false);
      entry.bytes = seed.bytes.slice();
    } else if ("raw" in seed) {
      // Rust の読み込みと同じく、先頭の BOM を 1 つだけ外す。続く U+FEFF は本文の 1 文字
      const bom = seed.raw.startsWith(BOM);
      this.newEntry(path, kindOf(path), bom ? seed.raw.slice(1) : seed.raw, bom);
    } else {
      const entry = this.newEntry(path, kindOf(path), seed.text, seed.bom ?? false);
      entry.invalidUtf8 = seed.invalidUtf8 ?? false;
    }
    if (seed !== null && typeof seed !== "string" && (seed.modified !== undefined || seed.created !== undefined)) {
      this.setTimes(path, { modified: seed.modified, created: seed.created });
    }
  }

  /** `created` の変更（ファイルは日時つき。フォルダは null。IPC 契約 1.7） */
  private createdChange(entry: Entry, origin: ChangeOrigin): VaultChange {
    const times = this.timesOf(entry);
    return { type: "created", path: entry.path, kind: entry.kind, origin, ...times };
  }

  /** `modified` の変更（作成日時つき） */
  private modifiedChange(entry: Entry, origin: ChangeOrigin): VaultChange {
    return { type: "modified", path: entry.path, fingerprint: this.fingerprint(entry), origin, created: String(entry.created) };
  }

  private timesOf(entry: Entry): { modified: string | null; created: string | null } {
    return entry.kind === "folder"
      ? { modified: null, created: null }
      : { modified: String(entry.modified), created: String(entry.created) };
  }

  private newEntry(path: string, kind: EntryKind, text: string, bom: boolean): Entry {
    const now = this.tick();
    const entry: Entry = { path, kind, text, bom, invalidUtf8: false, bytes: null, modified: now, created: now };
    this.entries.set(lower(path), entry);
    return entry;
  }

  private writeEntry(entry: Entry, text: string, bom: boolean): void {
    entry.text = text;
    entry.bom = bom;
    entry.invalidUtf8 = false;
    entry.modified = this.tick();
  }

  /** 親フォルダが無ければ作り、作ったフォルダの変更を返す */
  private ensureParents(path: string, origin: ChangeOrigin): VaultChange[] {
    const changes: VaultChange[] = [];
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (!this.entries.has(lower(dir))) {
        const folder = this.newEntry(dir, "folder", "", false);
        changes.push(this.createdChange(folder, origin));
      }
    }
    return changes;
  }

  private moveTree(from: string, to: string): Array<{ from: string; to: string; kind: EntryKind }> {
    const targets = [...this.entries.values()].filter((e) => isSameOrUnder(e.path, from));
    for (const entry of targets) {
      this.entries.delete(lower(entry.path));
    }
    return targets.map((entry) => {
      const old = entry.path;
      entry.path = to + entry.path.slice(from.length);
      // 移動で更新日時が変わる場合を模擬する（指紋の付け替えの規則を確かめられるように）
      entry.modified = this.tick();
      this.entries.set(lower(entry.path), entry);
      return { from: old, to: entry.path, kind: entry.kind };
    });
  }

  private removeTree(path: string): void {
    for (const key of [...this.entries.keys()]) {
      const entry = this.entries.get(key);
      if (entry !== undefined && isSameOrUnder(entry.path, path)) {
        this.entries.delete(key);
      }
    }
  }

  private tick(): number {
    this.clock += 1;
    return this.clock;
  }

  private stamp(): string {
    const d = new Date();
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  }

  private fingerprint(entry: Entry): Fingerprint {
    if (entry.bytes !== null) {
      return { modified: String(entry.modified), size: entry.bytes.length, sha256: mockHash(String(entry.bytes)) };
    }
    const content = (entry.bom ? "\ufeff" : "") + entry.text;
    return { modified: String(entry.modified), size: utf8Length(content), sha256: mockHash(content) };
  }

  // ───────────── 検証 ─────────────

  private requireVault(): void {
    if (!this.vaultOpen) {
      fail({ kind: "noVault" });
    }
  }

  private requireIndex(): void {
    this.requireVault();
    if (!this.indexReady) {
      fail({ kind: "indexNotReady" });
    }
  }

  private requireLinkUpdatesAllowed(): void {
    if (!this.indexReady) {
      fail({ kind: "indexNotReady" });
    }
    if (this.rescanning) {
      fail({ kind: "rescanning" });
    }
  }

  /** 新しく付ける名前（正規化した後の最後の要素）の規則（設計書 6.4。O1）。違反は invalidPath（unsyncableName） */
  private validateNewName(path: string, reported: string = path): void {
    if (!isSyncableNewName(lastNormalizedName(path))) {
      fail({ kind: "invalidPath", path: reported, violation: "unsyncableName" });
    }
  }

  private validate(path: string): void {
    const violation = checkPath(path);
    if (violation !== null) {
      fail({ kind: "invalidPath", path, violation });
    }
  }

  /** 移動・名前変更・削除の対象の検証（最上位・`.obsidian` を含むフォルダを拒否） */
  private validateMutation(path: string): void {
    this.validate(path);
    const containsObsidian = [...this.entries.values()].some(
      (e) => isSameOrUnder(e.path, path) && e.path.split("/").some((s) => s.toLowerCase() === ".obsidian"),
    );
    if (containsObsidian) {
      fail({ kind: "invalidPath", path, violation: "containsObsidian" });
    }
  }

  private mustGet(path: string): Entry {
    const entry = this.entries.get(lower(path));
    if (entry === undefined) {
      fail({ kind: "notFound", path });
    }
    return entry;
  }

  private requireAbsent(path: string): void {
    const entry = this.entries.get(lower(path));
    if (entry !== undefined) {
      fail({ kind: "alreadyExists", path: entry.path });
    }
  }

  private requireFolder(path: string): void {
    if (path === "") {
      return;
    }
    const entry = this.entries.get(lower(path));
    if (entry === undefined) {
      fail({ kind: "notFound", path });
    }
    if (entry.kind !== "folder") {
      fail({ kind: "wrongKind", path });
    }
  }

  // ───────────── 一覧 ─────────────

  private listEntries(): FileEntry[] {
    return [...this.entries.values()]
      .filter((e) => !isHidden(e.path))
      .map((e) => ({ path: e.path, kind: e.kind, ...this.timesOf(e) }))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  private leftovers(): LeftoverFile[] {
    const out: LeftoverFile[] = [];
    for (const e of this.entries.values()) {
      const info = leftoverInfo(e.path);
      if (info !== null && !e.path.split("/").some((s) => s.toLowerCase() === ".obsidian")) {
        out.push({ path: e.path, kind: info.kind, original: info.original });
      }
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  private notes(): Entry[] {
    return [...this.entries.values()]
      .filter((e) => e.kind === "note" && !isHidden(e.path))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  private allPaths(): string[] {
    return [...this.entries.values()].filter((e) => !isHidden(e.path)).map((e) => e.path);
  }

  // ───────────── イベント ─────────────

  private emit<E extends EventName>(event: E, payload: EventPayloads[E]): void {
    // Vault のイベントは Vault のウィンドウにだけ届く（実物の emit_to("main")。IPC 契約 1.8）
    if (VAULT_EVENTS.has(event) && this.windowLabel !== "main") {
      return;
    }
    this.deliver(event, payload);
  }

  private deliver<E extends EventName>(event: E, payload: EventPayloads[E]): void {
    for (const handler of this.listeners.get(event) ?? []) {
      (handler as (p: EventPayloads[E]) => void)(structuredClone(payload));
    }
  }

  private emitChanges(changes: VaultChange[]): void {
    if (changes.length > 0 && this.vaultOpen) {
      this.emit("vault-changed", { session: this.sessionNo, changes });
    }
  }
}

/** 行ごとのリンクの書き換えを、行全体の LinkEdit にする（契約 ipc.md 1.4。行番号の順） */
function lineEdits(
  byLine: ReadonlyMap<number, { lineText: string; parts: { column: number; original: string; replacement: string }[] }>,
): LinkEdit[] {
  return [...byLine.entries()]
    .sort(([a], [b]) => a - b)
    .map(([line, { lineText, parts }]) => {
      let out = "";
      let pos = 0;
      for (const p of [...parts].sort((x, y) => x.column - y.column)) {
        out += lineText.slice(pos, p.column) + p.replacement;
        pos = p.column + p.original.length;
      }
      out += lineText.slice(pos);
      return { at: { line, lineText }, original: lineText, replacement: out };
    });
}

/**
 * 行番号と元の文字列で、リンクの書き換えを本文に当てはめる（改行コードは保つ）。
 * original は行の一部（リンクの文字列）でも行全体（開いているノートへの LinkEdit）でもよい。
 */
export function applyEdits(text: string, edits: readonly LinkEdit[]): string {
  const parts = text.split(/(\r\n|\r|\n)/);
  for (const edit of edits) {
    const index = (edit.at.line - 1) * 2;
    const line = parts[index];
    if (line === undefined) {
      continue;
    }
    const at = line.indexOf(edit.original);
    if (at >= 0) {
      parts[index] = line.slice(0, at) + edit.replacement + line.slice(at + edit.original.length);
    }
  }
  return parts.join("");
}
