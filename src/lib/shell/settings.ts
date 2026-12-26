/**
 * 設定（Settings、設計書 5 章）のうち E1 が書くもの：ペインの配置（layout）と最後に開いた Vault（lastVault）。
 * 設定の読み書きの本体（ファイルへの保存）は C1 の get_settings・set_settings。
 *
 * 書き込みは 1 つずつ順に行い、最後に読んだ（書いた）設定に変更を重ねて送る。
 * ほかの項目（添付フォルダ・自動保存の間隔）は読んだ値のまま返す。
 */
import type { ConfigNotice, Layout, Settings, SettingsLoad } from "../ipc/generated/contract";
import { ipc } from "../ipc/ipc";

let current: Settings | null = null;
let queue: Promise<unknown> = Promise.resolve();

/**
 * 設定を読み込んで覚える。設定ファイルに問題があったときの知らせ（notices）も返す（C1。最初の 1 回だけ届く）。
 */
export async function loadSettings(): Promise<SettingsLoad> {
  const loaded = await ipc.getSettings();
  current = loaded.settings;
  return loaded;
}

/** 設定ファイルの問題（get_settings の notices）を、通知の文言と詳細にする。 */
export function describeConfigNotice(notice: ConfigNotice): { message: string; details: string[] } {
  const message =
    notice.problem === "invalidFields"
      ? "設定の一部が正しくなかったため、その項目を既定の値に戻しました"
      : notice.problem === "unsupportedVersion"
        ? "設定ファイルが新しい版の形式のため読めませんでした。既定の設定で起動します"
        : "設定ファイルを読めませんでした。既定の設定で起動します";
  const details = [
    ...notice.resetFields.map((f) => `既定に戻した項目：${f}`),
    notice.keptAs !== null
      ? `元のファイルを残した場所：${notice.keptAs}`
      : `元のファイル（上書きしません）：${notice.file}`,
  ];
  return { message, details };
}

/** 覚えている設定（読み込む前は null）。 */
export function currentSettings(): Settings | null {
  return current;
}

/** 設定の一部を書き換えて保存する。読み込む前なら何もしない（既定値で上書きしないため）。 */
export function updateSettings(patch: { layout?: Layout; lastVault?: string | null }): Promise<void> {
  const run = async () => {
    if (current === null) return;
    current = await ipc.setSettings({ ...current, ...patch });
  };
  const next = queue.then(run, run);
  queue = next.catch(() => {});
  return next;
}

/** テスト用：覚えている設定を消す。 */
export function resetSettingsCache(): void {
  current = null;
  queue = Promise.resolve();
}
