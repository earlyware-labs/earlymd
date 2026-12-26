/**
 * テスト用：コマンドの応答を任意の時点で返せる IPC の送り先（E2 の順序のテストで使う。製品のコードからは使わない）。
 *
 * 既定では、中身の送り先（モック）にはすぐに渡して実行させ（ファイルの変更・イベントはその時点で起きる）、呼び出し元への
 * 応答だけを release まで止める。実物で「Rust の処理は終わったが、画面が応答を受け取る前に別のことが起きる」順序を作る。
 * hold の beforeRun を true にすると、中身への受け渡し自体を release まで止める（「Rust がまだ処理を始めていない」順序）。
 */
import type { CommandArgs, CommandResult, IpcBackend, Unlisten } from "../../../ipc/backend";
import type { CommandName, EventName, EventPayloads, SaveAttachmentArgs, VaultPath } from "../../../ipc/generated/contract";

interface Held {
  readonly command: CommandName;
  readonly deliver: () => void;
}

export class DeferredBackend implements IpcBackend {
  readonly inner: IpcBackend;
  /** 次の呼び出しで応答を止める指定（コマンドごと。先に指定したものから使う） */
  readonly #toHold = new Map<CommandName, boolean[]>();
  readonly #held: Held[] = [];
  readonly #arrivals: { readonly command: CommandName; readonly resolve: () => void }[] = [];

  constructor(inner: IpcBackend) {
    this.inner = inner;
  }

  /**
   * 次に command が呼ばれたら（times 回）、応答を release まで止める。
   * beforeRun が true なら、中身の実行も release まで遅らせる。
   */
  hold(command: CommandName, options: { readonly times?: number; readonly beforeRun?: boolean } = {}): void {
    const list = this.#toHold.get(command) ?? [];
    for (let i = 0; i < (options.times ?? 1); i++) list.push(options.beforeRun ?? false);
    this.#toHold.set(command, list);
  }

  /** 応答を止めている呼び出しの数。 */
  heldCount(command?: CommandName): number {
    return this.#held.filter((h) => command === undefined || h.command === command).length;
  }

  /** command の呼び出しが止められるまで待つ（既に止めていればすぐ）。 */
  waitForHeld(command: CommandName): Promise<void> {
    if (this.heldCount(command) > 0) return Promise.resolve();
    return new Promise((resolve) => this.#arrivals.push({ command, resolve }));
  }

  /** 止めている command の呼び出しのうち、最も古いものの応答を返す。 */
  release(command: CommandName): void {
    const i = this.#held.findIndex((h) => h.command === command);
    if (i < 0) throw new Error(`応答を止めている ${command} がありません`);
    const [h] = this.#held.splice(i, 1);
    h.deliver();
  }

  invoke<K extends CommandName>(command: K, args: CommandArgs<K>): Promise<CommandResult<K>> {
    const beforeRun = this.#toHold.get(command)?.shift();
    if (beforeRun === undefined) return this.inner.invoke(command, args);
    let run: () => Promise<CommandResult<K>>;
    if (beforeRun) {
      run = () => this.inner.invoke(command, args);
    } else {
      const result = this.inner.invoke(command, args);
      // 中身の失敗が「処理されない reject」にならないよう、ここで受けておく
      result.catch(() => {});
      run = () => result;
    }
    return new Promise((resolve, reject) => {
      this.#held.push({ command, deliver: () => run().then(resolve, reject) });
      for (let j = this.#arrivals.length - 1; j >= 0; j--) {
        const a = this.#arrivals[j];
        if (a.command === command) {
          this.#arrivals.splice(j, 1);
          a.resolve();
        }
      }
    });
  }

  saveAttachment(args: SaveAttachmentArgs, bytes: Uint8Array): Promise<VaultPath> {
    return this.inner.saveAttachment(args, bytes);
  }

  listen<E extends EventName>(event: E, handler: (payload: EventPayloads[E]) => void): Promise<Unlisten> {
    return this.inner.listen(event, handler);
  }
}
