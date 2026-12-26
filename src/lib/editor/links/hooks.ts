// 本物の EditorHooks（E7。契約 frontend.md 3.5）。リンクのクリック・存在表示・`[[` の補完をまとめて D レーンに渡す。
//
// 依存（IPC・ノートを開く処理・エディタ・確認）は呼び出し側（E1 の editorSetup.ts）が渡す。このフォルダは
// shell/ を import しない（E レーンの画面の枠と、エディタに渡す部品を分けるため）。
import type { VaultPath } from "../../ipc/generated/contract";
import type { DocId, EditorHooks, EditorLink, LinkStatus } from "../api";
import { activateLink, type LinkActionDeps, type LinkActivation } from "./activate";
import { wikiLinkCompletion } from "./completion";
import type { NoteNameSync } from "./noteNames.svelte";
import type { RecentNotes } from "./recent";
import { statusFromNames } from "./target";

export interface LinkHooksOptions {
  /** クリックの処理に使う依存（クリックのたびに呼ぶ。エディタの差し替えに追従するため） */
  readonly actionDeps: () => LinkActionDeps;
  /** リンク元のノートのパス（存在表示で相対パスを解くのに使う） */
  readonly pathOf: (docId: DocId) => VaultPath | null;
  readonly noteNames: NoteNameSync;
  readonly recent: RecentNotes;
  /** 【E1】Vault の場所（契約 3.5。E1 の値をそのまま使う） */
  readonly vaultRoot: () => string | null;
  /** クリックの処理が終わった（テスト用） */
  readonly onActivated?: (result: LinkActivation) => void;
}

export function createLinkHooks(options: LinkHooksOptions): EditorHooks {
  return {
    onLinkActivate(docId: DocId, link: EditorLink): void {
      void activateLink(options.actionDeps(), docId, link).then((r) => options.onActivated?.(r));
    },
    linkStatus(docId: DocId, link: EditorLink): LinkStatus {
      const lookup = options.noteNames.lookup;
      if (lookup === null) return "unknown";
      return statusFromNames(link, options.pathOf(docId), lookup);
    },
    extensions: [
      wikiLinkCompletion({
        names: () => options.noteNames.names,
        recentRank: (path) => options.recent.rank(path),
      }),
    ],
    vaultRoot: options.vaultRoot,
  };
}
