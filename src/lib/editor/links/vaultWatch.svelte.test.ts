// @vitest-environment jsdom
// createVaultWatch（Vault の世代の変化を $effect で見張る）のテスト。
import { describe, expect, it } from "vitest";
import { TabsStore } from "../../stores/tabs.svelte";
import { createVaultWatch } from "./vaultWatch.svelte";

const settle = () => new Promise<void>((r) => setTimeout(r, 0));

class Switching {
  active = $state(false);
}

describe("createVaultWatch", () => {
  it("切り替えの開始（null）と Vault の世代の変化を知らせる", async () => {
    const tabs = new TabsStore();
    const switching = new Switching();
    const watch = createVaultWatch(() => (switching.active ? null : tabs.vaultGeneration));
    const seen: (number | null)[] = [];
    const off = watch.onChange(() => seen.push(watch.token()));
    const start = watch.token();
    switching.active = true;
    await settle();
    tabs.clear();
    switching.active = false;
    await settle();
    expect(seen).toEqual([null, (start ?? 0) + 1]);
    off();
    tabs.clear();
    await settle();
    expect(seen).toHaveLength(2);
    watch.stop();
  });
});
