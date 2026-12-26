// リンクのクリックの処理（設計書 6.1 (3)・9.4・10 章・11.3、L-01・L-02・L-04・L-06〜L-08、A-05）。
//
// D2 がクリックを検出して EditorHooks.onLinkActivate を呼ぶ。ここで次を決める。
// - 外部 URL（http・https）：open_external に渡す（クリックのときだけ。Rust 側でもう一度スキームを確かめる）
// - それ以外のスキーム（javascript:・file: など。文字参照・`%XX` で書かれたものを含む）：開かずに知らせる
// - Wiki リンク・Markdown リンク：resolve_link で解決する
//   - 1 件：ノートなら開き、見出し付きなら該当見出しへ移動する。ノート以外（添付ファイル）は open_attachment
//   - 複数：候補を選ばせる
//   - 0 件：確認してから作成先（Vault の最上位。L-08）に create_note で作り、開く
// ファイルには触れない（すべて IPC 経由。ファイル操作は Rust 側だけで行う）。
//
// Vault の取り違えを防ぐ：クリックのときの Vault の世代とリンク元の DocId を覚え、各 await の後と、
// ノートの作成・添付を開く・場所を開く・ノートを開くの直前に、同じ Vault のまま（切り替え中でもない）で
// リンク元のタブが残っているかを確かめる。変わっていれば何もせずに終える（stale）。保留中の候補選択・確認は、
// Vault が変わった時点で取り消す（AbortSignal）。
import { isIpcError } from "../../ipc/backend";
import type { LinkKind, LinkResolution, OpenAttachmentOutcome, VaultPath } from "../../ipc/generated/contract";
import { vaultPathKey } from "../../ipc/path";
import type { DocId, EditorLink, OutlineItem, RevealTarget } from "../api";
import { classifyLink } from "./target";
import type { VaultWatch } from "./vaultWatch.svelte";

/** リンクの操作が使う IPC（ipc.ts の同名のメソッド。テストではモックを渡す）。 */
export interface LinkIpc {
  readonly resolveLink: (target: string, kind: LinkKind, source: VaultPath) => Promise<LinkResolution>;
  readonly createNote: (path: VaultPath) => Promise<VaultPath>;
  readonly openExternal: (url: string) => Promise<null>;
  readonly openAttachment: (path: VaultPath) => Promise<OpenAttachmentOutcome>;
  readonly revealInExplorer: (path: VaultPath) => Promise<null>;
}

/** ノートを開いた結果（shell/openNote.ts の OpenNoteResult のうち使う部分）。 */
export type OpenedNote = { readonly ok: true; readonly docId: DocId } | { readonly ok: false };

export interface LinkActionDeps {
  readonly ipc: LinkIpc;
  /** リンク元のノートのパス（DocId から。閉じていれば null）。 */
  readonly pathOf: (docId: DocId) => VaultPath | null;
  /** ノートを開いて前面に出す（E1 の openNote）。 */
  readonly openNote: (path: VaultPath) => Promise<OpenedNote>;
  /** エディタ（見出しへの移動に使う）。 */
  readonly getOutline: (docId: DocId) => readonly OutlineItem[] | null;
  readonly reveal: (docId: DocId, target: RevealTarget) => unknown;
  readonly notify: (level: "info" | "warning" | "error", message: string) => void;
  /** 確認（続けるなら true）。signal が中断されたら確認を取り下げて false で終える。 */
  readonly confirm: (
    request: {
      readonly title: string;
      readonly message: string;
      readonly details?: readonly string[];
      readonly confirmLabel?: string;
    },
    signal: AbortSignal,
  ) => Promise<boolean>;
  /** 同名の候補から 1 つ選ばせる（取りやめたら null）。signal が中断されたら取り下げて null で終える。 */
  readonly pickCandidate: (
    request: { readonly link: string; readonly candidates: readonly VaultPath[] },
    signal: AbortSignal,
  ) => Promise<VaultPath | null>;
  /** Vault の世代（クリックのときの Vault のままかを確かめる）。 */
  readonly vault: VaultWatch;
  /** エラーの説明（shell/labels.ts の describeError）。 */
  readonly describeError: (error: unknown) => string;
}

/** 処理の結果（テストで確かめる。画面は使わない）。 */
export type LinkActivation =
  | { readonly type: "external"; readonly url: string }
  | { readonly type: "forbidden"; readonly url: string }
  | { readonly type: "opened"; readonly path: VaultPath; readonly heading: "none" | "moved" | "notFound" }
  | { readonly type: "attachment"; readonly path: VaultPath; readonly outcome: "opened" | "unsupported" | "revealed" }
  | { readonly type: "created"; readonly path: VaultPath }
  | { readonly type: "cancelled" }
  /** 途中で Vault が切り替わった（リンク元のタブが閉じられた）ので、何もせずに終えた */
  | { readonly type: "stale" }
  | { readonly type: "unresolvable" }
  | { readonly type: "failed" };

function endsWithMd(path: string): boolean {
  return /\.md$/i.test(path);
}

/** 見出しの比べ方：前後の空白を除き、空白の並びを 1 つにする。大文字・小文字は区別しない。 */
function headingKey(text: string): string {
  return vaultPathKey(text.trim().replace(/\s+/g, " "));
}

/** アウトラインから見出しを探す（同じ文字列のものがあれば先頭のもの。完全一致を優先する）。 */
export function findHeading(outline: readonly OutlineItem[], heading: string): OutlineItem | null {
  const exact = outline.find((h) => h.text === heading.trim());
  if (exact) return exact;
  const key = headingKey(heading);
  return outline.find((h) => headingKey(h.text) === key) ?? null;
}

function shortUrl(url: string): string {
  return url.length > 80 ? `${url.slice(0, 77)}...` : url;
}

/**
 * クリックしたときの Vault のまま続いているかを確かめる目印（Vault の世代とリンク元の DocId）。
 * Vault が変わったら signal を中断し、保留中の候補選択・確認を取り下げさせる。
 */
class LinkSession {
  readonly #deps: LinkActionDeps;
  readonly #docId: DocId;
  readonly #token: number | null;
  readonly #abort = new AbortController();
  readonly #unsubscribe: () => void;

  constructor(deps: LinkActionDeps, docId: DocId) {
    this.#deps = deps;
    this.#docId = docId;
    this.#token = deps.vault.token();
    this.#unsubscribe = deps.vault.onChange(() => {
      if (!this.alive()) this.#abort.abort();
    });
  }

  get signal(): AbortSignal {
    return this.#abort.signal;
  }

  /** 同じ Vault のまま（切り替え中でもない）で、リンク元のタブが残っているか。 */
  alive(): boolean {
    return (
      !this.#abort.signal.aborted &&
      this.#token !== null &&
      this.#deps.vault.token() === this.#token &&
      this.#deps.pathOf(this.#docId) !== null
    );
  }

  end(): void {
    this.#unsubscribe();
    this.#abort.abort();
  }
}

const STALE: LinkActivation = { type: "stale" };

/** リンクのクリックを処理する（エラーは知らせて終わる。例外は投げない）。 */
export async function activateLink(deps: LinkActionDeps, docId: DocId, link: EditorLink): Promise<LinkActivation> {
  const action = classifyLink(link);
  if (action.type === "forbidden") {
    deps.notify("warning", `このリンクは開けません（http・https 以外のリンク）：${shortUrl(action.url)}`);
    return { type: "forbidden", url: action.url };
  }
  if (action.type === "external") {
    // 外部 URL は Vault に関係しない（クリックのときだけ開く）
    try {
      await deps.ipc.openExternal(action.url);
      return { type: "external", url: action.url };
    } catch (e) {
      if (isIpcError(e, "forbiddenUrl")) {
        deps.notify("warning", `このリンクは開けません（http・https 以外のリンク）：${shortUrl(action.url)}`);
        return { type: "forbidden", url: action.url };
      }
      deps.notify("error", `ブラウザで開けませんでした：${deps.describeError(e)}`);
      return { type: "failed" };
    }
  }
  const session = new LinkSession(deps, docId);
  try {
    const source = deps.pathOf(docId);
    if (source === null) return { type: "cancelled" };
    if (!session.alive()) return STALE;
    let resolution: LinkResolution;
    try {
      resolution = await deps.ipc.resolveLink(action.target, action.kind, source);
    } catch (e) {
      if (!session.alive()) return STALE;
      if (isIpcError(e, "indexNotReady")) {
        deps.notify("info", "索引を作成中のため、リンクを開けません。しばらくしてからもう一度クリックしてください");
      } else {
        deps.notify("error", `リンクを解決できませんでした：${deps.describeError(e)}`);
      }
      return { type: "failed" };
    }
    if (!session.alive()) return STALE;
    const { candidates, heading, createPath } = resolution;
    if (candidates.length === 1 && candidates[0] !== undefined) {
      return await openTarget(deps, session, candidates[0], heading);
    }
    if (candidates.length > 1) {
      const picked = await deps.pickCandidate({ link: action.target, candidates }, session.signal);
      if (!session.alive()) return STALE;
      if (picked === null) return { type: "cancelled" };
      return await openTarget(deps, session, picked, heading);
    }
    if (createPath === null) {
      deps.notify("warning", `このリンクの先は開けません（ノート保管フォルダの外や使えない名前を指しています）：${shortUrl(action.target)}`);
      return { type: "unresolvable" };
    }
    return await createAndOpen(deps, session, createPath);
  } finally {
    session.end();
  }
}

/** 解決したパスを開く（ノートなら開いて見出しへ、ほかは添付ファイルとして）。 */
async function openTarget(
  deps: LinkActionDeps,
  session: LinkSession,
  path: VaultPath,
  heading: string | null,
): Promise<LinkActivation> {
  if (!endsWithMd(path)) return openAttachment(deps, session, path);
  if (!session.alive()) return STALE;
  const opened = await deps.openNote(path);
  if (!session.alive()) return STALE;
  if (!opened.ok) return { type: "failed" };
  if (heading === null || heading.trim() === "") return { type: "opened", path, heading: "none" };
  const found = findHeading(deps.getOutline(opened.docId) ?? [], heading);
  if (found === null) {
    deps.notify("info", `見出しが見つかりません：#${heading}`);
    return { type: "opened", path, heading: "notFound" };
  }
  deps.reveal(opened.docId, { line: found.line });
  return { type: "opened", path, heading: "moved" };
}

/** 添付ファイルを既定のアプリで開く。許可リストに無い形式は、エクスプローラーで場所を開く操作だけを出す（設計書 10 章）。 */
async function openAttachment(deps: LinkActionDeps, session: LinkSession, path: VaultPath): Promise<LinkActivation> {
  if (!session.alive()) return STALE;
  let outcome: OpenAttachmentOutcome;
  try {
    outcome = await deps.ipc.openAttachment(path);
  } catch (e) {
    if (!session.alive()) return STALE;
    deps.notify("error", `ファイルを開けませんでした：${deps.describeError(e)}`);
    return { type: "failed" };
  }
  if (!session.alive()) return STALE;
  if (outcome.status === "opened") return { type: "attachment", path, outcome: "opened" };
  const ext = outcome.extension === "" ? "拡張子の無いファイル" : `.${outcome.extension} のファイル`;
  const reveal = await deps.confirm(
    {
      title: "この形式は開けません",
      message: `${ext}は、安全のためアプリからは開きません。エクスプローラーでファイルの場所を開けます。`,
      details: [path],
      confirmLabel: "エクスプローラーで場所を開く",
    },
    session.signal,
  );
  if (!session.alive()) return STALE;
  if (!reveal) return { type: "attachment", path, outcome: "unsupported" };
  try {
    await deps.ipc.revealInExplorer(path);
  } catch (e) {
    if (!session.alive()) return STALE;
    deps.notify("error", `エクスプローラーで開けませんでした：${deps.describeError(e)}`);
    return { type: "failed" };
  }
  return { type: "attachment", path, outcome: "revealed" };
}

/** 未作成のリンク：確認してから作って開く（L-04・L-08）。 */
async function createAndOpen(deps: LinkActionDeps, session: LinkSession, createPath: VaultPath): Promise<LinkActivation> {
  const ok = await deps.confirm(
    {
      title: "ノートを作成しますか",
      message: "このリンクの先のノートはまだありません。新しいノートを作成して開きます。",
      details: [createPath],
      confirmLabel: "作成する",
    },
    session.signal,
  );
  if (!session.alive()) return STALE;
  if (!ok) return { type: "cancelled" };
  let created: VaultPath;
  try {
    created = await deps.ipc.createNote(createPath);
  } catch (e) {
    if (!session.alive()) return STALE;
    if (isIpcError(e, "alreadyExists")) {
      // 確認の間にほかで作られた：そのまま開く
      created = createPath;
    } else {
      deps.notify("error", `ノートを作成できませんでした：${deps.describeError(e)}`);
      return { type: "failed" };
    }
  }
  if (!session.alive()) return STALE;
  const opened = await deps.openNote(created);
  if (!session.alive()) return STALE;
  return opened.ok ? { type: "created", path: created } : { type: "failed" };
}
