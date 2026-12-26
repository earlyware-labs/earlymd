// 設定の読み込み（C1 の get_settings の notices）と、その通知の文言のテスト。
import { afterEach, describe, expect, it } from "vitest";
import { setIpcBackend } from "../ipc/ipc";
import { MockBackend } from "../ipc/mock/mockBackend";
import type { ConfigNotice } from "../ipc/generated/contract";
import { currentSettings, describeConfigNotice, loadSettings, resetSettingsCache } from "./settings";

const broken: ConfigNotice = {
  file: "C:\\Users\\me\\AppData\\Roaming\\earlymd\\settings.json",
  problem: "broken",
  keptAs: "C:\\Users\\me\\AppData\\Roaming\\earlymd\\settings.json.broken-20261116T093000Z",
  resetFields: [],
  detail: "JSON として読めない",
};

afterEach(() => resetSettingsCache());

describe("設定の読み込み", () => {
  it("設定ファイルの問題の知らせは最初の読み込みだけに届く", async () => {
    setIpcBackend(new MockBackend({ settings: { autosaveDelayMs: 500 }, settingsNotices: [broken] }));
    const first = await loadSettings();
    expect(first.settings.autosaveDelayMs).toBe(500);
    expect(first.notices).toEqual([broken]);
    expect(currentSettings()?.autosaveDelayMs).toBe(500);
    const second = await loadSettings();
    expect(second.notices).toEqual([]);
  });

  it("知らせを通知の文言にする（残した場所・既定に戻した項目を示す）", () => {
    const whole = describeConfigNotice(broken);
    expect(whole.message).toContain("既定の設定で起動します");
    expect(whole.details).toEqual([`元のファイルを残した場所：${broken.keptAs}`]);

    const fields = describeConfigNotice({ ...broken, problem: "invalidFields", resetFields: ["attachmentFolder"] });
    expect(fields.message).toContain("その項目を既定の値に戻しました");
    expect(fields.details[0]).toBe("既定に戻した項目：attachmentFolder");

    const notKept = describeConfigNotice({ ...broken, problem: "unreadable", keptAs: null });
    expect(notKept.details).toEqual([`元のファイル（上書きしません）：${broken.file}`]);

    expect(describeConfigNotice({ ...broken, problem: "unsupportedVersion" }).message).toContain("新しい版");
  });
});
