/**
 * タグの一覧（get_tags の TagEntry[]）を階層の木にする（E4。設計書 11.6、S-04・S-05、契約 ipc.md の get_tags）。
 *
 * - `仕事/会議` は `仕事` の下の `会議`。件数（count）と notes は Rust が子孫を含めて数えたものをそのまま使う。
 * - 大文字・小文字は区別しない（契約 1.2）。比べるキーはパスと同じ規則（1 文字ずつ小文字にしたもの）。
 * - 親は Rust が必ず返す（それ自体を持つノートが無くても 1 件）。万一欠けていたら、子の notes を合わせて補う。
 * - 並びは各階層の中で、並び順（TS2。設計書 12.9、S-06）に従う。既定の nameAsc はキーの順（TS2 の前と同じ）。
 *   木の形は変えず、最上位のタグどうし・同じ親の子どうしを並べる。親の位置は親の件数（子孫を含む）で決まる。
 */
import type { TagEntry, TagSortOrder, VaultPath } from "../../ipc/generated/contract";
import { compareVaultPath, vaultPathKey } from "../../ipc/path";

export interface TagNode {
  /** 比べるキー（タグ全体を 1 文字ずつ小文字にしたもの） */
  readonly key: string;
  /** 表示するタグ全体（`仕事/会議`） */
  readonly tag: string;
  /** 階層の最後の要素（`会議`） */
  readonly name: string;
  /** そのタグか子孫のタグを持つノートの数 */
  readonly count: number;
  /** そのノート（パスの順） */
  readonly notes: readonly VaultPath[];
  readonly children: readonly TagNode[];
}

interface MutableNode {
  key: string;
  tag: string;
  name: string;
  entry: TagEntry | null;
  children: Map<string, MutableNode>;
}

/** タグの比較キー（契約 ipc.md 3.1 と同じ規則）。 */
export function tagKey(tag: string): string {
  return vaultPathKey(tag);
}

function lastSegment(tag: string): string {
  const i = tag.lastIndexOf("/");
  return i < 0 ? tag : tag.slice(i + 1);
}

/** 並び順の選択肢（メニューの順。設計書 12.9.1）。 */
export const TAG_SORT_ORDERS: readonly { readonly value: TagSortOrder; readonly label: string }[] = [
  { value: "nameAsc", label: "タグ名（A→Z）" },
  { value: "nameDesc", label: "タグ名（Z→A）" },
  { value: "countDesc", label: "該当数（多い順）" },
  { value: "countAsc", label: "該当数（少ない順）" },
];

/** 並び順の表示名。 */
export function tagSortOrderLabel(order: TagSortOrder): string {
  return TAG_SORT_ORDERS.find((o) => o.value === order)?.label ?? TAG_SORT_ORDERS[0].label;
}

/**
 * タグ名の比較（昇順）：比較のキー（1 文字ずつ小文字。vaultPathKey）の UTF-16 の符号の順。キーが同じなら元の綴りの符号の順
 * （ファイルツリーの名前の比べ方と同じ。設計書 12.5・12.9.1）。兄弟は親の部分が同じなので、階層の 1 段分の名前を比べるのと同じ。
 * 同じ親の下でキーが同じタグは無い（大文字・小文字を区別せずにまとめてある）が、並びを一意にするため綴りでも比べる。
 */
function compareTagNames(a: TagNode, b: TagNode): number {
  if (a.key !== b.key) return a.key < b.key ? -1 : 1;
  return a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0;
}

/**
 * 同じ階層の 2 つのタグの比較（設計書 12.9.1）。該当数の並びで数が同じなら、向きによらずタグ名の昇順。
 */
export function compareTagNodes(a: TagNode, b: TagNode, order: TagSortOrder): number {
  switch (order) {
    case "nameDesc":
      return compareTagNames(b, a);
    case "countDesc":
      return b.count - a.count || compareTagNames(a, b);
    case "countAsc":
      return a.count - b.count || compareTagNames(a, b);
    default:
      return compareTagNames(a, b);
  }
}

function freeze(node: MutableNode, order: TagSortOrder): TagNode {
  const children = [...node.children.values()].map((c) => freeze(c, order)).sort((a, b) => compareTagNodes(a, b, order));
  let notes: readonly VaultPath[];
  let count: number;
  if (node.entry !== null) {
    notes = node.entry.notes;
    count = node.entry.count;
  } else {
    // 親が欠けていた：子のノートを合わせる（同じノートは 1 件）
    const seen = new Map<string, VaultPath>();
    for (const c of children) for (const p of c.notes) seen.set(vaultPathKey(p), p);
    notes = [...seen.values()].sort(compareVaultPath);
    count = notes.length;
  }
  return { key: node.key, tag: node.tag, name: node.name, count, notes, children };
}

/** タグの一覧を木にする（最上位のタグの配列）。各階層を `order`（既定は nameAsc：今までの並び）で並べる。 */
export function buildTagTree(entries: readonly TagEntry[], order: TagSortOrder = "nameAsc"): TagNode[] {
  const root = new Map<string, MutableNode>();
  for (const entry of entries) {
    const parts = entry.tag.split("/");
    let level = root;
    let key = "";
    let tag = "";
    for (let i = 0; i < parts.length; i++) {
      key = i === 0 ? tagKey(parts[i]) : `${key}/${tagKey(parts[i])}`;
      tag = i === 0 ? parts[i] : `${tag}/${parts[i]}`;
      const partKey = tagKey(parts[i]);
      let node = level.get(partKey);
      if (node === undefined) {
        node = { key, tag, name: parts[i], entry: null, children: new Map() };
        level.set(partKey, node);
      }
      if (i === parts.length - 1) {
        node.entry = entry;
        node.tag = entry.tag;
        node.name = lastSegment(entry.tag);
      }
      level = node.children;
    }
  }
  return [...root.values()].map((n) => freeze(n, order)).sort((a, b) => compareTagNodes(a, b, order));
}

/** 木からキーでタグを探す（無ければ null）。 */
export function findTag(nodes: readonly TagNode[], key: string): TagNode | null {
  for (const n of nodes) {
    if (n.key === key) return n;
    if (key.startsWith(`${n.key}/`)) return findTag(n.children, key);
  }
  return null;
}

/** 表示する行（開いているノードの子だけを出す）。 */
export interface TagRow {
  readonly node: TagNode;
  /** 0 始まりの深さ */
  readonly depth: number;
}

export function visibleTagRows(nodes: readonly TagNode[], expanded: ReadonlySet<string>, depth = 0): TagRow[] {
  const out: TagRow[] = [];
  for (const node of nodes) {
    out.push({ node, depth });
    if (node.children.length > 0 && expanded.has(node.key)) out.push(...visibleTagRows(node.children, expanded, depth + 1));
  }
  return out;
}
