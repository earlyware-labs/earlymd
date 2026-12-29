/**
 * ファイルツリーの形（E2。設計書 12.1、F-03）。画面に依存しない純粋な関数だけを置く。
 *
 * ファイル一覧は open_vault・vault-rescan の entries と同じく、Vault 内のすべての項目（フォルダを含む）を
 * 平らに並べた FileEntry[] で持ち、表示するときに木の形（見えている行の並び）にする。
 * パスの比較は大文字・小文字を区別しない（vaultPathKey。docs/contracts/ipc.md 3.1）。
 */
import type { EntryKind, FileEntry, FileSortOrder, VaultChange, VaultPath } from "../../ipc/generated/contract";
import { compareVaultPath, sameVaultPath, vaultPathKey } from "../../ipc/path";
import { isUnderVaultPath } from "../../stores/paths";

/** 画面に出す 1 行。 */
export interface TreeRow {
  readonly path: VaultPath;
  readonly kind: EntryKind;
  /** 表示名（ノートは拡張子 .md を除く） */
  readonly name: string;
  /** 深さ（最上位が 0） */
  readonly depth: number;
  /** フォルダが開いているか（フォルダ以外は false） */
  readonly expanded: boolean;
  /** 配下に項目があるか（フォルダだけ） */
  readonly hasChildren: boolean;
}

/** パスの最後の要素（ファイル名・フォルダ名）。 */
export function baseName(path: VaultPath): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** 親フォルダのパス。最上位の項目なら空文字列（Vault の最上位）。 */
export function parentOf(path: VaultPath): VaultPath {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

/** フォルダ（空文字列は Vault の最上位）と名前をつなぐ。 */
export function joinPath(folder: VaultPath, name: string): VaultPath {
  return folder === "" ? name : `${folder}/${name}`;
}

/** ノートの拡張子 .md（大文字・小文字を問わない）を除いた名前。 */
export function stripMd(name: string): string {
  return name.replace(/\.md$/i, "");
}

/** 表示名。ノートは拡張子を除く。 */
export function displayName(entry: Pick<FileEntry, "path" | "kind">): string {
  const name = baseName(entry.path);
  return entry.kind === "note" ? stripMd(name) : name;
}

/** 名前変更の入力欄に出す名前（ノートは拡張子を除く）。 */
export function editableName(entry: Pick<FileEntry, "path" | "kind">): string {
  return displayName(entry);
}

/**
 * 入力された名前から、実際のファイル名を作る。ノートは .md を付ける（既に付いていればそのまま）。
 */
export function fileNameFor(kind: EntryKind, input: string): string {
  const name = input.trim();
  if (kind !== "note") return name;
  return /\.md$/i.test(name) ? name : `${name}.md`;
}

/** Windows で名前に使えない文字（設計書 6.2 の共通のパス検証と同じ。最終的な判定は Rust が行う）。 */
const FORBIDDEN_CHARS = /[\\/:*?"<>|]/;

/** 制御文字（U+0000〜U+001F）を含むか。 */
function hasControlChar(s: string): boolean {
  for (const ch of s) if (ch.charCodeAt(0) < 0x20) return true;
  return false;
}

/**
 * 入力された名前を画面で先に確かめる（明らかに使えないものだけ。最終的な判定は Rust のパス検証）。
 * 問題があればその説明、なければ null。
 */
export function checkNameInput(input: string): string | null {
  const name = input.trim();
  if (name === "") return "名前を入力してください";
  if (hasControlChar(name)) return "名前に制御文字は使えません";
  if (FORBIDDEN_CHARS.test(name)) return '名前に次の文字は使えません：\\ / : * ? " < > |';
  if (name === "." || name === "..") return "この名前は使えません";
  if (name.startsWith(".")) return "「.」で始まる名前は使えません（隠しファイルとして扱われ、ツリーに出ません）";
  // 先頭の空白は上で取り除いている。`~$` で始まる名前は OneDrive が同期しない（設計書 6.4。O1）
  if (name.startsWith("~$")) return "「~$」で始まる名前は使えません（OneDrive などで同期されないため）";
  // OneDrive・SharePoint で使えない名前（設計書 6.4）
  const lowerName = name.toLowerCase();
  if (lowerName === "desktop.ini" || lowerName.includes("_vti_") || name.startsWith("\u309B") || name.startsWith("\u1027")) {
    return "この名前は使えません（OneDrive などで同期できないため）";
  }
  if (/[. ]$/.test(name)) return "名前の最後に「.」や空白は使えません";
  return null;
}

/** ツリーに出さない項目か（「.」で始まる要素を含む。open_vault は元から含めないが、イベントに備える）。 */
export function isHiddenPath(path: VaultPath): boolean {
  return path.split("/").some((part) => part.startsWith("."));
}

/** 項目の日時（更新日時・作成日時。FILETIME の 10 進の文字列か null）。 */
export interface EntryTimes {
  readonly modified: string | null;
  readonly created: string | null;
}

/** 並び順の選択肢（メニューの順。設計書 12.5）。 */
export const SORT_ORDERS: readonly { readonly value: FileSortOrder; readonly label: string }[] = [
  { value: "nameAsc", label: "ファイル名（A→Z）" },
  { value: "nameDesc", label: "ファイル名（Z→A）" },
  { value: "modifiedDesc", label: "更新日時（新しい順）" },
  { value: "modifiedAsc", label: "更新日時（古い順）" },
  { value: "createdDesc", label: "作成日時（新しい順）" },
  { value: "createdAsc", label: "作成日時（古い順）" },
];

/** 並び順の表示名。 */
export function sortOrderLabel(order: FileSortOrder): string {
  return SORT_ORDERS.find((o) => o.value === order)?.label ?? SORT_ORDERS[0].label;
}

/** 日時で並べる並び順か（名前の並びでは日時が変わっても並びは変わらない）。 */
export function isTimeOrder(order: FileSortOrder): boolean {
  return order !== "nameAsc" && order !== "nameDesc";
}

/**
 * 日時（FILETIME の 10 進の文字列）を比べる。桁数を比べてから文字列として比べる（BigInt にしない）。
 * どちらも先頭に 0 を付けない数の文字列であること（Rust の指紋・一覧の表し方。モックの小さな数も同じ）。
 */
export function compareFiletime(a: string, b: string): number {
  if (a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 名前の比較（昇順）：比較のキー（1 文字ずつ小文字。vaultPathKey）の UTF-16 の符号の順。キーが同じなら元の綴りの符号の順
 * （並びを一意に決めるため。TS1 の前の安定な並べ替えと違いうるのは、大文字・小文字だけが違う名前が同じフォルダにあるときだけ）。
 */
function compareNames(a: string, b: string): number {
  const byKey = compareVaultPath(a, b);
  if (byKey !== 0) return byKey;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 同じフォルダの中の 2 つの項目の比較（設計書 12.5）。フォルダが先。フォルダは nameDesc なら名前の降順、ほかは名前の昇順。
 * ファイルは、名前の並びなら名前、日時の並びなら日時（同じなら名前の昇順。日時が分からなければ向きによらず後ろに名前の昇順）。
 * `timeOf` は並べるときに使う日時（止めている間は止めたときの日時。treeState の並べ直しの停止）。
 */
export function compareEntries(
  a: FileEntry,
  b: FileEntry,
  order: FileSortOrder,
  timeOf: (e: FileEntry) => EntryTimes = (e) => e,
): number {
  const fa = a.kind === "folder" ? 0 : 1;
  const fb = b.kind === "folder" ? 0 : 1;
  if (fa !== fb) return fa - fb;
  const na = baseName(a.path);
  const nb = baseName(b.path);
  if (order === "nameDesc") return compareNames(nb, na);
  if (fa === 0 || order === "nameAsc") return compareNames(na, nb);
  const field = order === "modifiedDesc" || order === "modifiedAsc" ? "modified" : "created";
  const ta = timeOf(a)[field];
  const tb = timeOf(b)[field];
  if (ta === null || tb === null) {
    if (ta !== tb) return ta === null ? 1 : -1;
    return compareNames(na, nb);
  }
  const byTime = compareFiletime(ta, tb);
  if (byTime !== 0) return order.endsWith("Desc") ? -byTime : byTime;
  return compareNames(na, nb);
}

/**
 * 見えている行の並びを作る。並び順は `order`（既定は nameAsc：フォルダが先、同じ種類の中は名前順。大文字・小文字を区別しない）。
 * `frozenTimes`（キー → 日時）があれば、そこにある項目はその日時で並べる（ドラッグ中・名前の入力中の並べ直しの停止。設計書 12.5）。
 */
export function buildRows(
  entries: readonly FileEntry[],
  expanded: ReadonlySet<string>,
  order: FileSortOrder = "nameAsc",
  frozenTimes: ReadonlyMap<string, EntryTimes> | null = null,
): TreeRow[] {
  const children = new Map<string, FileEntry[]>();
  for (const e of entries) {
    if (isHiddenPath(e.path)) continue;
    const parentKey = vaultPathKey(parentOf(e.path));
    let list = children.get(parentKey);
    if (list === undefined) {
      list = [];
      children.set(parentKey, list);
    }
    list.push(e);
  }
  const timeOf =
    frozenTimes === null || !isTimeOrder(order)
      ? undefined
      : (e: FileEntry): EntryTimes => frozenTimes.get(vaultPathKey(e.path)) ?? e;
  for (const list of children.values()) {
    list.sort((a, b) => compareEntries(a, b, order, timeOf));
  }
  const rows: TreeRow[] = [];
  const walk = (folderKey: string, depth: number) => {
    for (const e of children.get(folderKey) ?? []) {
      const key = vaultPathKey(e.path);
      const isFolder = e.kind === "folder";
      const open = isFolder && expanded.has(key);
      rows.push({
        path: e.path,
        kind: e.kind,
        name: displayName(e),
        depth,
        expanded: open,
        hasChildren: isFolder && (children.get(key)?.length ?? 0) > 0,
      });
      if (open) walk(key, depth + 1);
    }
  };
  walk(vaultPathKey(""), 0);
  return rows;
}

/** 日時の無い項目（フォルダ、日時が分からないファイル）。 */
export function untimed(path: VaultPath, kind: EntryKind): FileEntry {
  return { path, kind, modified: null, created: null };
}

/** 一覧に項目を足す（既にあれば種類・綴り・日時を更新する）。親フォルダが一覧に無ければ一緒に足す。 */
function addEntry(entries: FileEntry[], entry: FileEntry): FileEntry[] {
  return addEntries(entries, [entry]);
}

/**
 * adds を順に addEntry したものと同じ一覧（同じ並び）を作る。同じパス（vaultPathKey）の既存の項目は除いて末尾に足し、
 * 一覧に無い親フォルダは、その項目の後に足す。
 * キーを 1 度だけ作って位置を覚えるので、項目数 N・足す数 M に対して O(N + M)（Q4：フォルダの移動で、足す項目ごとに
 * 一覧の全体を比べ直していたため、5,000 件の Vault で 531 件のフォルダを移動すると画面が数秒止まっていた）。
 */
function addEntries(entries: readonly FileEntry[], adds: readonly FileEntry[]): FileEntry[] {
  const out: (FileEntry | null)[] = [...entries];
  /** キーごとの、out の中の位置（同じキーの項目が複数あっても、すべて除くため） */
  const positions = new Map<string, number[]>();
  entries.forEach((e, i) => {
    const key = vaultPathKey(e.path);
    const list = positions.get(key);
    if (list === undefined) positions.set(key, [i]);
    else list.push(i);
  });
  const put = (key: string, entry: FileEntry) => {
    // 日時が分からない（画面が先に足した作成など）ときは、既にある同じ種類の項目の日時を引き継ぐ。
    // 日時つきの作成（監視・アプリの vault-changed）が先に届いていても、後から日時なしで消さない（設計書 12.5）
    let merged = entry;
    for (const i of positions.get(key) ?? []) {
      const old = out[i];
      if (old !== null && old.kind === entry.kind && (entry.modified === null || entry.created === null)) {
        merged = { ...merged, modified: merged.modified ?? old.modified, created: merged.created ?? old.created };
      }
      out[i] = null;
    }
    out.push(merged);
    positions.set(key, [out.length - 1]);
  };
  for (const a of adds) {
    put(vaultPathKey(a.path), { path: a.path, kind: a.kind, modified: a.modified, created: a.created });
    for (let p = parentOf(a.path); p !== ""; p = parentOf(p)) {
      const key = vaultPathKey(p);
      if (!positions.has(key)) put(key, untimed(p, "folder"));
    }
  }
  return out.filter((e): e is FileEntry => e !== null);
}

/** パスとその配下の項目を一覧から除く。 */
export function removeUnder(entries: readonly FileEntry[], path: VaultPath): FileEntry[] {
  return entries.filter((e) => !isUnderVaultPath(e.path, path));
}

/** パス `p` が `from`（とその配下）なら `to` に付け替えたもの、そうでなければ null。 */
export function renamedPath(p: VaultPath, from: VaultPath, to: VaultPath): VaultPath | null {
  return isUnderVaultPath(p, from) ? to + p.slice(from.length) : null;
}

/**
 * 日時を更新する（無ければ何もしない）。`created` が null なら作成日時は今のまま（調べられなかった。設計書 12.5）。
 * 変わらなければ同じ配列を返す。
 */
export function updateTimes(
  entries: readonly FileEntry[],
  path: VaultPath,
  modified: string | null,
  created: string | null,
): readonly FileEntry[] {
  const key = vaultPathKey(path);
  const i = entries.findIndex((e) => vaultPathKey(e.path) === key);
  if (i < 0) return entries;
  const old = entries[i];
  if (old.kind === "folder") return entries;
  const next = { ...old, modified: modified ?? old.modified, created: created ?? old.created };
  if (next.modified === old.modified && next.created === old.created) return entries;
  const out = [...entries];
  out[i] = next;
  return out;
}

/**
 * vault-changed の変更を、並びの順に一覧に当てはめる。監視が見つけた変更は処理役が処理した順に並び、ディスクで起きた順とは限らない
 * （設計書 8.5.1）。created は日時つきで足し、modified は日時（指紋の更新日時と作成日時）を
 * 更新し、renamed は日時を引き継ぐ（設計書 12.5）。
 */
export function applyChanges(entries: readonly FileEntry[], changes: readonly VaultChange[]): FileEntry[] {
  let out = [...entries];
  // modified の当てはめに使う、キー → out の中の位置（項目の増減で作り直す。再走査で modified が多く届いても O(N)）
  let index: Map<string, number> | null = null;
  for (const c of changes) {
    if (c.type !== "modified") index = null;
    switch (c.type) {
      case "created":
        out = addEntry(out, { path: c.path, kind: c.kind, modified: c.modified, created: c.created });
        break;
      case "removed":
        out = removeUnder(out, c.path);
        break;
      case "renamed": {
        const moved: FileEntry[] = [];
        const rest: FileEntry[] = [];
        for (const e of out) {
          const to = renamedPath(e.path, c.from, c.to);
          if (to === null) rest.push(e);
          else moved.push({ ...e, path: to });
        }
        // 移動元が一覧に無かった（取りこぼし）ときも、移動先は出す（日時は分からない）
        if (!moved.some((e) => sameVaultPath(e.path, c.to))) moved.push(untimed(c.to, c.kind));
        out = addEntries(rest, moved);
        break;
      }
      case "modified": {
        if (index === null) {
          index = new Map();
          for (let i = 0; i < out.length; i++) index.set(vaultPathKey(out[i].path), i);
        }
        const i = index.get(vaultPathKey(c.path));
        const old = i === undefined ? undefined : out[i];
        if (i !== undefined && old !== undefined && old.kind !== "folder") {
          out[i] = { ...old, modified: c.fingerprint.modified, created: c.created ?? old.created };
        }
        break;
      }
    }
  }
  return out;
}

/**
 * 開いているフォルダの一覧（キーではなく表示用の綴り）に変更を当てはめる。
 * 消えたフォルダは除き、名前変更・移動されたフォルダは新しいパスにする。変わらなければ同じ配列を返す。
 */
export function applyChangesToFolders(folders: readonly VaultPath[], changes: readonly VaultChange[]): VaultPath[] {
  let out = [...folders];
  let changed = false;
  for (const c of changes) {
    if (c.type === "removed") {
      const next = out.filter((f) => !isUnderVaultPath(f, c.path));
      changed ||= next.length !== out.length;
      out = next;
    } else if (c.type === "renamed") {
      out = out.map((f) => {
        const to = renamedPath(f, c.from, c.to);
        if (to === null) return f;
        changed = true;
        return to;
      });
    }
  }
  return changed ? out : [...folders];
}

/** 同じ名前が無ければその名前、あれば「名前 1」「名前 2」…のうち空いているもの（ノートは .md を付けて比べる）。 */
export function uniqueChildName(
  entries: readonly FileEntry[],
  folder: VaultPath,
  base: string,
  kind: "note" | "folder",
): string {
  const taken = (name: string) => entries.some((e) => sameVaultPath(e.path, joinPath(folder, fileNameFor(kind, name))));
  if (!taken(base)) return fileNameFor(kind, base);
  for (let n = 1; ; n++) {
    const candidate = `${base} ${n}`;
    if (!taken(candidate)) return fileNameFor(kind, candidate);
  }
}

/**
 * ドラッグした項目 `from` を、フォルダ `folder`（空文字列は Vault の最上位）へ落としたときの移動先。
 * 移動できない（同じ場所・自分自身や自分の配下のフォルダへ）なら null。
 */
export function dropTarget(from: VaultPath, folder: VaultPath): VaultPath | null {
  if (sameVaultPath(parentOf(from), folder)) return null;
  if (folder !== "" && isUnderVaultPath(folder, from)) return null;
  return joinPath(folder, baseName(from));
}

/**
 * 行の上でのドラッグの落とし先のフォルダ：フォルダならその中、ファイル（ノート・その他）ならその親フォルダ。
 * ツリーの行のドラッグとタブのドラッグ（FX3）で同じ規則を使う。
 */
export function rowDropFolder(row: Pick<TreeRow, "kind" | "path">): VaultPath {
  return row.kind === "folder" ? row.path : parentOf(row.path);
}

/** 項目の日時の写し（キー → 日時）。ファイルだけ。 */
export function timesSnapshot(entries: readonly FileEntry[]): Map<string, EntryTimes> {
  const out = new Map<string, EntryTimes>();
  for (const e of entries) {
    if (e.kind !== "folder") out.set(vaultPathKey(e.path), { modified: e.modified, created: e.created });
  }
  return out;
}

/**
 * 止めたときの日時の写しに、項目の増減・名前変更を並びの順に当てはめる（並びは applyChanges と同じ）。
 * - removed：その項目と配下を除く（後で同じパスに作られた別の項目に、前の日時を使わない）
 * - created：そのパスを除く（増えた項目は今の日時で並べる）
 * - renamed：移動先と配下にあった古い写しを除いてから、移動元と配下の日時を新しいパスに付け替える
 *   （移動元の写しが無ければ何もしない。同じ名前変更が画面の当てはめと vault-changed の両方から届くため）
 * modified は写しを変えない（止めている間は止めたときの日時で並べる）。変わらなければ同じ Map を返す。
 */
export function relocateTimes(frozen: Map<string, EntryTimes>, changes: readonly VaultChange[]): Map<string, EntryTimes> {
  if (!changes.some((c) => c.type !== "modified")) return frozen;
  const out = new Map(frozen);
  const under = (k: string, root: string) => k === root || k.startsWith(`${root}/`);
  const drop = (root: string) => {
    for (const k of [...out.keys()]) if (under(k, root)) out.delete(k);
  };
  for (const c of changes) {
    if (c.type === "removed") drop(vaultPathKey(c.path));
    else if (c.type === "created") out.delete(vaultPathKey(c.path));
    else if (c.type === "renamed") {
      const from = vaultPathKey(c.from);
      const to = vaultPathKey(c.to);
      if (from === to) continue; // 大文字・小文字だけの名前変更（キーは同じ）
      const moved: [string, EntryTimes][] = [];
      for (const [k, t] of out) if (under(k, from)) moved.push([to + k.slice(from.length), t]);
      // 移動元の写しが無い（同じ名前変更を画面と監視の両方から二度当てはめた・止めた後に増えた項目）なら何もしない。
      // 移動先の写し（一度目で移した日時）を消さない
      if (moved.length === 0) continue;
      drop(from);
      drop(to);
      for (const [k, t] of moved) out.set(k, t);
    }
  }
  return out;
}

/** 一覧の置き換え（再走査）の後に、一覧に無くなった項目の写しを除く（後で同じパスに作られた別の項目に使わない）。 */
export function keepTimesOf(frozen: Map<string, EntryTimes>, entries: readonly FileEntry[]): Map<string, EntryTimes> {
  const present = new Set(entries.filter((e) => e.kind !== "folder").map((e) => vaultPathKey(e.path)));
  const out = new Map([...frozen].filter(([k]) => present.has(k)));
  return out.size === frozen.size ? frozen : out;
}
