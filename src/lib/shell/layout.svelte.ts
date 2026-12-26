/**
 * 画面の配置（E1。設計書 12.1、U-04）。
 *
 * - 左右のペインの開閉と幅は設定（Settings.layout、C1）に保存する。保存は startup.ts が変化を見て行う。
 * - 左ペイン（ファイル・検索・タグ）と右ペイン（バックリンク・アウトライン）の前面のタブ。これは保存しない。
 * - Ctrl+Shift+F の「Vault 全体を検索」は、検索のタブを前面にして searchFocusRequest を 1 増やす。
 *   検索ペイン（E3）はこの値の変化を見て入力欄にフォーカスする。
 */
import type { Layout } from "../ipc/generated/contract";

export type LeftPaneTab = "files" | "search" | "tags";
export type RightPaneTab = "backlinks" | "outline";
export type Side = "left" | "right";

export const MIN_PANE_WIDTH = 160;
export const MAX_PANE_WIDTH = 600;
/** 中央（エディタ）に最低限残す幅。 */
export const MIN_CENTER_WIDTH = 240;

export const DEFAULT_LAYOUT: Layout = { leftWidth: 260, rightWidth: 280, leftOpen: true, rightOpen: true };

/** ペインの幅を、決めた範囲と窓の幅に収める（相手のペインの幅と中央の最小幅を残す）。 */
export function clampPaneWidth(width: number, otherWidth: number, windowWidth: number): number {
  const byWindow = windowWidth - otherWidth - MIN_CENTER_WIDTH;
  const max = Math.max(MIN_PANE_WIDTH, Math.min(MAX_PANE_WIDTH, byWindow));
  if (!Number.isFinite(width)) return MIN_PANE_WIDTH;
  return Math.round(Math.min(max, Math.max(MIN_PANE_WIDTH, width)));
}

/** 保存されていた配置を確かめる（壊れた値は既定値にする）。 */
export function sanitizeLayout(layout: Partial<Layout> | null | undefined): Layout {
  const width = (v: unknown, d: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(MAX_PANE_WIDTH, Math.max(MIN_PANE_WIDTH, Math.round(v))) : d;
  return {
    leftWidth: width(layout?.leftWidth, DEFAULT_LAYOUT.leftWidth),
    rightWidth: width(layout?.rightWidth, DEFAULT_LAYOUT.rightWidth),
    leftOpen: typeof layout?.leftOpen === "boolean" ? layout.leftOpen : DEFAULT_LAYOUT.leftOpen,
    rightOpen: typeof layout?.rightOpen === "boolean" ? layout.rightOpen : DEFAULT_LAYOUT.rightOpen,
  };
}

export class LayoutStore {
  #layout = $state<Layout>({ ...DEFAULT_LAYOUT });
  #leftTab = $state<LeftPaneTab>("files");
  #rightTab = $state<RightPaneTab>("backlinks");
  #searchFocusRequest = $state(0);

  /** 保存する配置（開閉と幅）。 */
  get layout(): Layout {
    return this.#layout;
  }

  get leftOpen(): boolean {
    return this.#layout.leftOpen;
  }

  get rightOpen(): boolean {
    return this.#layout.rightOpen;
  }

  get leftWidth(): number {
    return this.#layout.leftWidth;
  }

  get rightWidth(): number {
    return this.#layout.rightWidth;
  }

  get leftTab(): LeftPaneTab {
    return this.#leftTab;
  }

  get rightTab(): RightPaneTab {
    return this.#rightTab;
  }

  /** 【E3 が読む】検索の入力欄にフォーカスしてほしい回数。増えたらフォーカスする。 */
  get searchFocusRequest(): number {
    return this.#searchFocusRequest;
  }

  /** 【E1】設定から読んだ配置を入れる。 */
  load(layout: Partial<Layout> | null | undefined): void {
    this.#layout = sanitizeLayout(layout);
  }

  toggle(side: Side): void {
    if (side === "left") this.#layout = { ...this.#layout, leftOpen: !this.#layout.leftOpen };
    else this.#layout = { ...this.#layout, rightOpen: !this.#layout.rightOpen };
  }

  setOpen(side: Side, open: boolean): void {
    if (side === "left") this.#layout = { ...this.#layout, leftOpen: open };
    else this.#layout = { ...this.#layout, rightOpen: open };
  }

  /** 幅を変える。windowWidth を渡すと、窓に収まるように縮める。 */
  setWidth(side: Side, width: number, windowWidth = Number.POSITIVE_INFINITY): void {
    if (side === "left") {
      const other = this.#layout.rightOpen ? this.#layout.rightWidth : 0;
      this.#layout = { ...this.#layout, leftWidth: clampPaneWidth(width, other, windowWidth) };
    } else {
      const other = this.#layout.leftOpen ? this.#layout.leftWidth : 0;
      this.#layout = { ...this.#layout, rightWidth: clampPaneWidth(width, other, windowWidth) };
    }
  }

  showLeftTab(tab: LeftPaneTab): void {
    this.#leftTab = tab;
    this.setOpen("left", true);
  }

  showRightTab(tab: RightPaneTab): void {
    this.#rightTab = tab;
    this.setOpen("right", true);
  }

  /** Ctrl+Shift+F：左ペインを開いて検索のタブを前面にし、検索ペインにフォーカスを求める。 */
  requestVaultSearch(): void {
    this.showLeftTab("search");
    this.#searchFocusRequest += 1;
  }
}

/** アプリ全体の配置。 */
export const layout = new LayoutStore();
