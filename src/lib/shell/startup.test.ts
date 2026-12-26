// 起動の流れのうち、設定の読み込み → 最後の Vault を開く（設計書 12.3 の 3、F-02・F-10。C3）。
//
// 起動処理（startApp）は IPC の送り先を自分で決める（ブラウザ・テストでは見本の Vault のモック）ので、
// 見本のモックを作る関数を差し替えて、場面ごとの設定のモックを渡す。起動処理はアプリ全体の共有ストアを使うので、
// 場面ごとにモジュールを読み込み直す。
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandArgs, CommandResult, IpcBackend } from "../ipc/backend";
import type { CommandName, ConfigNotice, EventName, EventPayloads, SaveAttachmentArgs } from "../ipc/generated/contract";
import { MockBackend, type MockOptions } from "../ipc/mock/mockBackend";

const ROOT = "C:\\Users\\me\\Notes";

/** 呼ばれたコマンドを順に記録する送り先（中身はモック） */
class RecordingBackend implements IpcBackend {
  readonly calls: CommandName[] = [];
  failSettings = false;
  constructor(readonly mock: MockBackend) {}

  async invoke<K extends CommandName>(command: K, args: CommandArgs<K>): Promise<CommandResult<K>> {
    this.calls.push(command);
    if (command === "get_settings" && this.failSettings) {
      throw { kind: "internal", message: "設定を読めない（テスト）" };
    }
    return this.mock.invoke(command, args);
  }
  saveAttachment(args: SaveAttachmentArgs, bytes: Uint8Array) {
    return this.mock.saveAttachment(args, bytes);
  }
  listen<E extends EventName>(event: E, handler: (payload: EventPayloads[E]) => void) {
    return this.mock.listen(event, handler);
  }
}

let backend: RecordingBackend;

vi.mock("../ipc/mock/sample", () => ({
  createSampleMock: () => backend,
}));

function setup(options: MockOptions): RecordingBackend {
  backend = new RecordingBackend(new MockBackend({ root: ROOT, files: { "a.md": "# A\n" }, ...options }));
  return backend;
}

/** モジュールを読み込み直して起動する。起動後の共有ストアを返す */
async function start() {
  const { setEditor } = await import("../editor/controller");
  const { StubEditorController } = await import("../editor/stub");
  const { guardEditor } = await import("./editorSetup");
  setEditor(guardEditor(new StubEditorController()));
  const { startApp } = await import("./startup");
  const { workspace } = await import("./workspace.svelte");
  const { notifications } = await import("./notifications.svelte");
  await startApp({ ipcMode: "mock", openAbout: () => {} });
  return { workspace, notifications };
}

beforeEach(() => {
  vi.resetModules();
});

describe("起動時に最後の Vault を開く（設計書 12.3 の 3）", () => {
  it("設定に最後の Vault があり開ければ、設定を読んでから開く", async () => {
    const b = setup({ settings: { lastVault: ROOT } });
    const { workspace, notifications } = await start();
    expect(workspace.vault?.root).toBe(ROOT);
    // 設定の読み込み → Vault を開く、の順
    const settingsAt = b.calls.indexOf("get_settings");
    const openAt = b.calls.indexOf("open_vault");
    expect(settingsAt).toBeGreaterThanOrEqual(0);
    expect(openAt).toBeGreaterThan(settingsAt);
    expect(notifications.items.filter((n) => n.level === "error")).toEqual([]);
  });

  it("最後の Vault が無ければ（初回の起動）、Vault を開かずに「Vault を開く」画面にする", async () => {
    const b = setup({ settings: { lastVault: null } });
    const { workspace, notifications } = await start();
    expect(b.calls).toContain("get_settings");
    expect(b.calls).not.toContain("open_vault");
    expect(workspace.vault).toBeNull();
    expect(notifications.items.filter((n) => n.level !== "info")).toEqual([]);
  });

  it("最後の Vault を開けなければ、エラーを通知して「Vault を開く」画面にする（設定の最後の Vault は消さない）", async () => {
    const missing = "D:\\外したドライブ\\Notes";
    const b = setup({ settings: { lastVault: missing } });
    const { workspace, notifications } = await start();
    expect(b.calls).toContain("open_vault");
    expect(workspace.vault).toBeNull();
    const errors = notifications.items.filter((n) => n.level === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain("ノート保管フォルダを開けませんでした");
    expect(errors[0]?.message).toContain(missing);
    // ドライブを付け直せば次の起動で開けるよう、最後の Vault は書き換えない
    expect(b.calls).not.toContain("set_settings");
    const { settings } = await b.mock.invoke("get_settings", null);
    expect(settings.lastVault).toBe(missing);
  });

  it("設定ファイルが壊れていれば、通知を出して既定の設定（最後の Vault なし）で「Vault を開く」画面にする", async () => {
    const notice: ConfigNotice = {
      file: "C:\\Users\\me\\AppData\\Roaming\\earlymd\\settings.json",
      problem: "broken",
      keptAs: "C:\\Users\\me\\AppData\\Roaming\\earlymd\\settings.json.broken-20261117-120000",
      resetFields: [],
      detail: "JSON として読めない（テスト）",
    };
    const b = setup({ settings: { lastVault: null }, settingsNotices: [notice] });
    const { workspace, notifications } = await start();
    expect(b.calls).not.toContain("open_vault");
    expect(workspace.vault).toBeNull();
    const warnings = notifications.items.filter((n) => n.level === "warning");
    expect(warnings.map((n) => n.message)).toEqual(["設定ファイルを読めませんでした。既定の設定で起動します"]);
  });

  it("設定を読めなければ、通知を出して Vault を開かずに「Vault を開く」画面にする", async () => {
    const b = setup({ settings: { lastVault: ROOT } });
    b.failSettings = true;
    const { workspace, notifications } = await start();
    expect(b.calls).not.toContain("open_vault");
    expect(workspace.vault).toBeNull();
    const warnings = notifications.items.filter((n) => n.level === "warning");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain("設定を読み込めませんでした");
  });
});
