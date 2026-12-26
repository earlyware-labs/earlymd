// 画像の場所の解決（D3、設計書 10 章・6.2、A-01）。
//
// ノートの `![[画像]]`・`![](画像)` から、<img> に入れる URL を求める。
// 1. リンク先を B2 の `resolve_link`（IPC）で Vault 内のパスに解決する（Wiki・Markdown の規則、
//    パス検証は Rust 側。docs/contracts/ipc.md）。候補が複数なら最初のものを使う。
// 2. Vault のフォルダの絶対パスとつないで、`convertFileSrc`（asset プロトコル。C2 の src-tauri/src/asset.rs）
//    で URL にする。asset プロトコルは読み込みのたびに Vault の内側・`.obsidian` でない・画像の形式であることを
//    検証する。
// 外部 URL（スキーム付き）はここに来ない（部品がプレースホルダーを出し、読み込まない。設計書 6.1）。
//
// Vault のフォルダの場所は、エディタを作るときに E レーンから渡された EditorHooks の vaultRoot（E1 が
// workspace.vault.root を返す。契約 frontend.md 3.5）で、解決のたびに読む。
// resolve_link は契約 1 章の 5 の例外として D3 が直接呼ぶ（画像の表示用だけ。候補が複数なら最初のものを使い、
// 選ぶ UI は出さない）。テストでは setImageSourceResolver で差し替える。
import { convertFileSrc } from "@tauri-apps/api/core";
import { IpcCallError, ipc } from "../../ipc/ipc";
import type { LinkKind, VaultPath } from "../../ipc/generated/contract";

/** 解決したい画像（ノートの中のリンク） */
export interface ImageRequest {
  readonly kind: LinkKind;
  /** リンク先（Wiki は `|` より前、Markdown は URL の部分。エンコードのままでよい） */
  readonly target: string;
  /** リンク元のノート */
  readonly source: VaultPath;
}

export type ImageSourceResult =
  | { readonly kind: "ok"; readonly url: string; readonly path: VaultPath }
  /** Vault の中に見つからない（パス検証を通らないものを含む） */
  | { readonly kind: "notFound" }
  /** 解決できなかった（Vault を開いていない、IPC の失敗など） */
  | { readonly kind: "error"; readonly message: string };

/** 解決に使う環境（部品が、表示しているエディタから渡す） */
export interface ImageSourceEnv {
  /** 開いている Vault のフォルダの絶対パス（EditorHooks.vaultRoot。開いていなければ null） */
  readonly vaultRoot: () => string | null;
}

export interface ImageSourceResolver {
  resolve(request: ImageRequest, env: ImageSourceEnv): Promise<ImageSourceResult>;
}

/** 索引の作成中（indexNotReady）に問い合わせ直す間隔と回数 */
const RETRY_INTERVAL_MS = 500;
const RETRY_LIMIT = 20;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Vault の絶対パスと Vault 内のパス（`/` 区切り）をつなぐ */
export function joinVaultPath(root: string, path: VaultPath): string {
  const sep = root.includes("\\") || /^[A-Za-z]:/.test(root) ? "\\" : "/";
  const base = root.replace(/[\\/]+$/, "");
  return `${base}${sep}${path.split("/").join(sep)}`;
}

export interface IpcImageResolverOptions {
  /** 絶対パスから URL を作る（既定は asset プロトコルの convertFileSrc） */
  readonly toUrl?: (absolutePath: string) => string;
  readonly retryIntervalMs?: number;
}

/** resolve_link（IPC）と asset プロトコルで解決するもの */
export function ipcImageResolver(options: IpcImageResolverOptions = {}): ImageSourceResolver {
  const toUrl = options.toUrl ?? ((p: string) => convertFileSrc(p));
  const interval = options.retryIntervalMs ?? RETRY_INTERVAL_MS;
  return {
    async resolve(request, env) {
      for (let attempt = 0; ; attempt++) {
        try {
          const res = await ipc.resolveLink(request.target, request.kind, request.source);
          const path = res.candidates[0];
          if (path === undefined) return { kind: "notFound" };
          // 問い合わせの後に読む（待つ間に Vault が切り替わっても、今の Vault で URL を作る）
          const root = env.vaultRoot();
          if (root === null) return { kind: "error", message: "ノート保管フォルダを開いていません" };
          return { kind: "ok", url: toUrl(joinVaultPath(root, path)), path };
        } catch (e) {
          if (e instanceof IpcCallError && e.detail.kind === "indexNotReady" && attempt < RETRY_LIMIT) {
            await sleep(interval);
            continue;
          }
          return { kind: "error", message: e instanceof IpcCallError ? e.detail.kind : "解決できません" };
        }
      }
    },
  };
}

let current: ImageSourceResolver | null = null;

/** 今の解決方法 */
export function imageSourceResolver(): ImageSourceResolver {
  current ??= ipcImageResolver();
  return current;
}

/** 解決方法を差し替える（テスト用）。戻り値を呼ぶと元に戻す */
export function setImageSourceResolver(resolver: ImageSourceResolver): () => void {
  const previous = current;
  current = resolver;
  return () => {
    current = previous;
  };
}
