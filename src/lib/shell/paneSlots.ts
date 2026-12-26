/**
 * 左右のペインの中身の置き場所（設計書 12.1）。
 *
 * 各ペインの担当は、自分のフォルダに部品を作り、ここの 1 行を自分の部品に置き換える。
 * 部品は引数（props）を取らない。必要な情報は共有ストア（tabs・documents・indexCache）、workspace、layout から読む。
 *   - files：E2（src/lib/panes/fileTree/）
 *   - search：E3（src/lib/panes/search/）。layout.searchFocusRequest が増えたら入力欄にフォーカスする
 *   - tags：E4（src/lib/panes/tags/）
 *   - backlinks・outline：E5（src/lib/panes/backlinks/・outline/）
 * 索引を使うペイン（検索・タグ・バックリンク）は、indexCache.usable が false の間「索引を作成中」と出す（設計書 11.1）。
 */
import type { Component } from "svelte";
import BacklinksPane from "../panes/backlinks/BacklinksPane.svelte";
import FileTree from "../panes/fileTree/FileTree.svelte";
import OutlinePane from "../panes/outline/OutlinePane.svelte";
import SearchPane from "../panes/search/SearchPane.svelte";
import TagsPane from "../panes/tags/TagsPane.svelte";
import type { LeftPaneTab, RightPaneTab } from "./layout.svelte";

export interface PaneSlot {
  /** ペインのタブの見出し */
  readonly label: string;
  /** 中身の部品。null の間は「準備中」と出す */
  readonly component: Component | null;
}

export const leftPaneSlots: Record<LeftPaneTab, PaneSlot> = {
  files: { label: "ファイル", component: FileTree },
  search: { label: "検索", component: SearchPane },
  tags: { label: "タグ", component: TagsPane },
};

export const rightPaneSlots: Record<RightPaneTab, PaneSlot> = {
  backlinks: { label: "バックリンク", component: BacklinksPane },
  outline: { label: "アウトライン", component: OutlinePane },
};
