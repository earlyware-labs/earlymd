/**
 * ノートごとの保存の基準（E6。設計書 8.1、契約 docs/contracts/frontend.md 2.3「保存と読み込み直しの交錯」）。
 *
 * - base：最後に保存した（または読み込んだ）原文（S3 の Original。行ごとの改行コードと BOM を含む）
 * - eol：新しく入力された改行の改行コード。開いた・読み込み直したときに決めて固定する（S3 4 章）
 * - pending：base（保存中なら、保存を始めた時点の文書）からの、まだ保存を始めていない変更
 * - inFlight：保存中の変更と、それを当てはめた保存内容（保存の受付票の識別子と組にする）
 *
 * 保存の受付票（SaveTicket）の結果に合わせて、begin → succeed / fail / discard のどれかを呼ぶ。
 */
import { ChangeSet } from "@codemirror/state";
import {
  applyChangesToOriginal,
  createOriginal,
  hasLoneCr,
  matchesDoc,
  preferredEol,
  rebase,
  type NewlineEol,
  type Original,
  type SavedText,
} from "./eol";

/** 保存を始めた内容。 */
export interface PreparedSave {
  /** 組にした受付票の識別子。 */
  readonly ticketId: number;
  /** 書き込む内容（BOM を除いた本文と BOM の有無）。 */
  readonly saved: SavedText;
}

/** 保存する内容を作れなかった（不具合の検知。自動では再試行しない）。 */
export class PrepareError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrepareError";
  }
}

interface InFlight {
  readonly ticketId: number;
  readonly changes: ChangeSet;
  readonly saved: SavedText;
}

/** 新しい改行の改行コード（改行の数が同数・改行なしは LF）。 */
const FALLBACK_EOL: NewlineEol = "\n";

export class SaveBaseline {
  #base: Original;
  #eol: NewlineEol;
  #pending: ChangeSet;
  #inFlight: InFlight | null = null;

  /** text は read_note の本文（BOM を除き、改行は原文のまま）、bom は read_note の bom。 */
  constructor(text: string, bom: boolean) {
    this.#base = createOriginal(text, bom);
    this.#eol = preferredEol(this.#base, FALLBACK_EOL);
    this.#pending = ChangeSet.empty(this.#base.docText.length);
  }

  /** 原文に単独 CR があるか（あれば保存できない。読み取り専用で開くはず。S3 2.3）。 */
  get hasLoneCr(): boolean {
    return hasLoneCr(this.#base);
  }

  /** 新しい改行の改行コード。 */
  get eol(): NewlineEol {
    return this.#eol;
  }

  /** 最後に保存した（読み込んだ）原文の本文（テスト・確認用）。 */
  get baseBody(): string {
    return this.#base.body;
  }

  /** 保存中か。 */
  get inFlightTicket(): number | null {
    return this.#inFlight?.ticketId ?? null;
  }

  /** エディタの change（user・api）の ChangeSet を合成する。 */
  compose(changes: ChangeSet): void {
    this.#pending = this.#pending.compose(changes);
  }

  /**
   * 保存を始める：そのときの基準と変更から保存する内容を作り、受付票と組にして覚える。
   * docText はその時点のエディタの文書（照合に使う）。作れなければ PrepareError を投げ、状態は変えない。
   */
  begin(ticketId: number, docText: string): PreparedSave {
    if (this.#inFlight !== null) throw new PrepareError("前の保存が終わっていません");
    let saved: SavedText;
    try {
      saved = applyChangesToOriginal(this.#base, this.#pending, { eol: this.#eol });
    } catch (e) {
      throw new PrepareError(e instanceof Error ? e.message : String(e));
    }
    if (!matchesDoc(saved, docText)) {
      throw new PrepareError("保存する内容がエディタの本文と一致しません");
    }
    this.#inFlight = { ticketId, changes: this.#pending, saved };
    this.#pending = ChangeSet.empty(this.#pending.newLength);
    return { ticketId, saved };
  }

  /** 保存が成功した：原文を保存した内容にし、変更は保存開始後のものだけにする。 */
  succeed(ticketId: number): void {
    const f = this.#take(ticketId);
    if (f) this.#base = rebase(f.saved);
  }

  /** 保存が失敗した・保存しなかった：原文はそのまま、変更は保存開始時と保存開始後のものを合成する。 */
  fail(ticketId: number): void {
    const f = this.#take(ticketId);
    if (f) this.#pending = f.changes.compose(this.#pending);
  }

  /**
   * 結果を捨てる（古い受付票）。保存中の情報を忘れる。
   * ストアでは読み込み直し・閉じるで受付票が無効になる。どちらも reset か破棄を伴うので、内容は気にしない。
   */
  discard(ticketId: number): void {
    this.#take(ticketId);
  }

  /** 読み込み直した：原文を作り直し、変更を空にする。保存中の情報も捨てる。 */
  reset(text: string, bom: boolean): void {
    this.#base = createOriginal(text, bom);
    this.#eol = preferredEol(this.#base, FALLBACK_EOL);
    this.#pending = ChangeSet.empty(this.#base.docText.length);
    this.#inFlight = null;
  }

  #take(ticketId: number): InFlight | null {
    const f = this.#inFlight;
    if (f?.ticketId !== ticketId) return null;
    this.#inFlight = null;
    return f;
  }
}
