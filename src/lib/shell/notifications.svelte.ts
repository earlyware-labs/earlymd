/**
 * 画面右下に出す通知（E1）。
 *
 * どのタスクも notify で通知を出してよい（読み取りと追加は誰でも。消すのは利用者の操作か時間切れ）。
 * - info：数秒で自動的に消える
 * - warning・error：利用者が閉じるまで残る（読み落とすと困るもの。保存の失敗、残ったファイルなど）
 */

export type NotificationLevel = "info" | "warning" | "error";

export interface AppNotification {
  readonly id: number;
  readonly level: NotificationLevel;
  readonly message: string;
  /** 補足の行（ファイルの一覧など）。 */
  readonly details: readonly string[];
}

export interface NotifyOptions {
  readonly details?: readonly string[];
  /** 自動で消すまでのミリ秒。省略時は info だけ 5 秒、ほかは自動で消さない。0 なら消さない。 */
  readonly timeoutMs?: number;
}

const INFO_TIMEOUT_MS = 5000;

export class NotificationsStore {
  #items = $state<AppNotification[]>([]);
  #nextId = 1;

  get items(): readonly AppNotification[] {
    return this.#items;
  }

  /** 通知を出し、その識別子を返す。 */
  notify(level: NotificationLevel, message: string, options: NotifyOptions = {}): number {
    const id = this.#nextId++;
    this.#items.push({ id, level, message, details: options.details ?? [] });
    const timeout = options.timeoutMs ?? (level === "info" ? INFO_TIMEOUT_MS : 0);
    if (timeout > 0) setTimeout(() => this.dismiss(id), timeout);
    return id;
  }

  dismiss(id: number): void {
    this.#items = this.#items.filter((n) => n.id !== id);
  }

  clear(): void {
    this.#items = [];
  }
}

/** アプリ全体の通知。テストでは new NotificationsStore() で別に作る。 */
export const notifications = new NotificationsStore();

export function notify(level: NotificationLevel, message: string, options?: NotifyOptions): number {
  return notifications.notify(level, message, options);
}
