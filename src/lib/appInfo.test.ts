import { describe, expect, it } from "vitest";
import { license, releaseCandidate, version } from "../../package.json";
import tauriConf from "../../src-tauri/tauri.conf.json";
import LICENSE from "../../LICENSE?raw";
import README from "../../docs/release/README.txt?raw";
import { APP_DISPLAY_VERSION, APP_LICENSE, APP_NAME, APP_VERSION, COPYRIGHT_DISPLAY, COPYRIGHT_NOTICE, windowTitle } from "./appInfo";

describe("windowTitle", () => {
  it("ノート名が無いときはアプリ名だけを返す", () => {
    expect(windowTitle()).toBe(APP_NAME);
  });

  it("ノート名があるときは「ノート名 - アプリ名」を返す", () => {
    expect(windowTitle("メモ")).toBe("メモ - EarlyMD");
  });
});

describe("APP_DISPLAY_VERSION（R1d）", () => {
  it("package.json の版の番号と候補の名前から作られている（候補の名前が空なら版の番号だけ）", () => {
    expect(APP_VERSION).toBe(version);
    expect(APP_DISPLAY_VERSION).toBe(releaseCandidate === "" ? version : `${version}-${releaseCandidate}`);
  });
});

describe("著作権の表示とライセンス（LC1）", () => {
  it("著作権の表示は LICENSE の著作権の行・exe の「著作権」（tauri.conf.json の bundle.copyright）・README.txt と同じ", () => {
    expect(COPYRIGHT_NOTICE).toBe("Copyright (c) 2026 Earlyware Labs");
    expect(LICENSE.split("\n")[2]).toBe(COPYRIGHT_NOTICE);
    expect(tauriConf.bundle.copyright).toBe(COPYRIGHT_NOTICE);
    expect(README).toContain(`  ${COPYRIGHT_NOTICE}\n`);
  });

  it("画面に出す著作権の表示は同じ年と著作権者（© の形）", () => {
    expect(COPYRIGHT_DISPLAY).toBe(COPYRIGHT_NOTICE.replace("Copyright (c)", "©"));
  });

  it("ライセンスは package.json の license と同じ MIT", () => {
    expect(APP_LICENSE).toBe("MIT");
    expect(license).toBe(APP_LICENSE);
    expect(LICENSE.startsWith("MIT License\n")).toBe(true);
  });
});
