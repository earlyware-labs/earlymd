/**
 * ファイルモードのエディタの差し込み（設計書 12.6.5・12.6.14。FM1）。
 *
 * - Markdown リンクのクリックは、リンクの字面によらず `open_file_link` を呼ぶ（ノートか添付かは Rust が解決して決める）。
 *   ファイルモードのタブで開くものは、Rust が積んだ頼み（`openTab`）で開く（見出しへの移動もそこで行う）。
 * - 添付が許可リストに無い形式なら、Vault モードと同じ確認（「この形式は開けません」「エクスプローラーで場所を開く」）を出す。
 * - `[[ウィキリンク]]`・`#タグ` は見た目だけ（クリックしても何もしない。補完も出さない）。
 * - 外部 URL（http・https）は `open_external`。それ以外のスキームは開かない（L-06）。
 * - 見出しだけのリンク（`[t](#見出し)`）は同じタブの見出しへ移動する。
 * - 画像は `resolve_file_image` で、そのファイルのフォルダとその下だけを表示する。
 */
import { convertFileSrc } from "@tauri-apps/api/core";
import type { DocId, EditorHooks, EditorLink, OutlineItem } from "../editor/api";
import { findHeading } from "../editor/links/activate";
import { classifyLink } from "../editor/links/target";
import type { ImageSourceResolver } from "../editor/widgets/imageSource";
import type { FileLinkOutcome } from "../ipc/generated/contract";
import { IpcCallError, ipc } from "../ipc/ipc";

/** クリックの処理に使う依存（テストで差し替える） */
export interface FileLinkDeps {
  readonly pathOf: (docId: DocId) => string | null;
  readonly openFileLink: (from: string, target: string) => Promise<FileLinkOutcome>;
  readonly revealFileAttachment: (from: string, target: string) => Promise<null>;
  readonly openExternal: (url: string) => Promise<null>;
  readonly getOutline: (docId: DocId) => readonly OutlineItem[] | null;
  readonly reveal: (docId: DocId, target: { line: number }) => void;
  readonly notify: (level: "info" | "warning" | "error", message: string) => void;
  readonly confirm: (request: {
    title: string;
    message: string;
    details?: readonly string[];
    confirmLabel?: string;
  }) => Promise<boolean>;
  readonly describeError: (error: unknown) => string;
}

/** クリックの結果（テスト用） */
export type FileLinkActivation =
  | "ignored"
  | "external"
  | "forbidden"
  | "heading"
  | "openedInFileMode"
  | "openedInVault"
  | "notFound"
  | "unsupported"
  | "attachmentOpened"
  | "attachmentRevealed"
  | "attachmentNotOpened"
  | "failed";

function unsupportedMessage(reason: string): string {
  switch (reason) {
    case "absolute":
      return "このリンクはファイルモードでは開けません（絶対パス・ほかのドライブ・ネットワーク上の場所など）";
    case "obsidianFolder":
      return "このリンクは開けません（.obsidian フォルダの中）";
    case "reparsePoint":
      return "このリンクはファイルモードでは開けません（フォルダの中のシンボリックリンク・ジャンクションの先）";
    case "outside":
      return "このリンクはファイルモードでは開けません（ファイルのフォルダの外の添付）";
    default:
      return "このリンクはファイルモードでは開けません";
  }
}

/** リンクのクリックを処理する（例外は投げない） */
export async function activateFileLink(deps: FileLinkDeps, docId: DocId, link: EditorLink): Promise<FileLinkActivation> {
  // `[[ウィキリンク]]`・埋め込みは見た目だけ（設計書 12.6.5）
  if (link.kind === "wiki" || link.kind === "embed") return "ignored";
  const action = classifyLink(link);
  if (action.type === "forbidden") {
    deps.notify("warning", `このリンクは開けません（http・https 以外のリンク）：${action.url}`);
    return "forbidden";
  }
  if (action.type === "external") {
    try {
      await deps.openExternal(action.url);
      return "external";
    } catch (e) {
      deps.notify("error", `ブラウザで開けませんでした：${deps.describeError(e)}`);
      return "failed";
    }
  }
  const from = deps.pathOf(docId);
  if (from === null) return "failed";
  // 見出しだけのリンクは同じタブの見出しへ
  if (link.target.trim() === "" && link.heading !== null) {
    const found = findHeading(deps.getOutline(docId) ?? [], link.heading);
    if (found === null) {
      deps.notify("info", `見出しが見つかりません：#${link.heading}`);
    } else {
      deps.reveal(docId, { line: found.line });
    }
    return "heading";
  }
  let outcome: FileLinkOutcome;
  try {
    outcome = await deps.openFileLink(from, action.target);
  } catch (e) {
    deps.notify("error", `リンクを開けませんでした：${deps.describeError(e)}`);
    return "failed";
  }
  switch (outcome.status) {
    case "openedInFileMode":
      return "openedInFileMode";
    case "openedInVault":
      return "openedInVault";
    case "notFound":
      deps.notify("warning", `リンク先が見つかりません：${link.target}`);
      return "notFound";
    case "unsupported":
      deps.notify("warning", unsupportedMessage(outcome.reason));
      return "unsupported";
    case "attachmentOpened":
      return "attachmentOpened";
    case "attachmentUnsupportedType": {
      const ext = outcome.extension === "" ? "拡張子の無いファイル" : `.${outcome.extension} のファイル`;
      const reveal = await deps.confirm({
        title: "この形式は開けません",
        message: `${ext}は、安全のためアプリからは開きません。エクスプローラーでファイルの場所を開けます。`,
        details: [link.target],
        confirmLabel: "エクスプローラーで場所を開く",
      });
      if (!reveal) return "attachmentNotOpened";
      try {
        await deps.revealFileAttachment(from, action.target);
        return "attachmentRevealed";
      } catch (e) {
        deps.notify("error", `エクスプローラーで開けませんでした：${deps.describeError(e)}`);
        return "failed";
      }
    }
  }
}

/** ファイルモードの EditorHooks（存在表示はしない。補完は出さない。vaultRoot は無い） */
export function createFileEditorHooks(deps: () => FileLinkDeps, onActivated?: (r: FileLinkActivation) => void): EditorHooks {
  return {
    onLinkActivate(docId, link) {
      void activateFileLink(deps(), docId, link).then((r) => onActivated?.(r));
    },
    // 索引が無いので、存在するかを区別しない（ふつうのリンクの見た目）
    linkStatus: () => "exists",
    extensions: [],
    vaultRoot: () => null,
  };
}

/** ファイルモードの画像の解決（そのファイルのフォルダとその下だけ。設計書 12.6.5） */
export function fileImageResolver(toUrl: (path: string) => string = (p) => convertFileSrc(p)): ImageSourceResolver {
  return {
    async resolve(request) {
      try {
        const res = await ipc.resolveFileImage(request.source, request.target);
        switch (res.status) {
          case "found":
            return { kind: "ok", url: toUrl(res.path), path: res.path };
          case "outside":
            return { kind: "error", message: "このフォルダの外の画像は表示しません" };
          case "notFound":
            return { kind: "notFound" };
        }
      } catch (e) {
        return { kind: "error", message: e instanceof IpcCallError ? e.detail.kind : "解決できません" };
      }
    },
  };
}
