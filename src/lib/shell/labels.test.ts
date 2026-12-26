import { describe, expect, it } from "vitest";
import { describeIpcError } from "./labels";

describe("describeIpcError（invalidPath の理由）", () => {
  it("空白・~$ で始まる名前（unsyncableName）は理由がわかるように知らせる（設計書 6.4。O1）", () => {
    const text = describeIpcError({ kind: "invalidPath", path: " メモ.md", violation: "unsyncableName" });
    expect(text).toContain("空白や「~$」で始まる名前");
    expect(text).toContain("desktop.ini");
    expect(text).toContain("OneDrive");
    expect(text).toContain(" メモ.md");
  });

  it("ほかの理由はこれまでどおり", () => {
    expect(describeIpcError({ kind: "invalidPath", path: "../x.md", violation: "outsideVault" })).toBe("このパスは扱えません：../x.md");
  });
});
