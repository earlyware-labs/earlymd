// ブラウザでの開発用の見本の Vault（`initIpc("auto")` が Tauri の外で使う）

import { MockBackend } from "./mockBackend";
import { isFileMode } from "../../shell/mode";

/** ブラウザでの開発用の見本（`?mode=file` ならファイルモードのウィンドウの見本。設計書 12.6.1） */
export function createSampleMock(): MockBackend {
  if (isFileMode()) return createFileSampleMock();
  return createVaultSampleMock();
}

/** ファイルモードの見本：仮のファイルを 3 つ置き、2 つを開いた状態（同じ名前のタブを含む） */
export function createFileSampleMock(): MockBackend {
  const mock = new MockBackend({ windowLabel: "file", autoIndex: false });
  mock.fileMode.addFile(
    "C:\\Users\\me\\Documents\\README.md",
    "# README\n\n[ほかの README](../Projects/app/README.md)\n\n![図](図.png)\n",
  );
  mock.fileMode.addFile("C:\\Users\\me\\Projects\\app\\README.md", "# app の README\n\n[[ウィキリンク]] は見た目だけ。\n");
  mock.fileMode.addFile("C:\\Users\\me\\Documents\\図.png", "png");
  mock.fileMode.launch("C:\\Users\\me\\Documents\\README.md", "C:\\Users\\me\\Projects\\app\\README.md");
  return mock;
}

export function createVaultSampleMock(): MockBackend {
  return new MockBackend({
    root: "C:\\Users\\me\\Notes",
    files: {
      "ようこそ.md": "# ようこそ\n\nこれはモックの Vault です。[[会議メモ]] と [[未作成のノート]] へのリンク。\n\n#見本 #仕事/会議\n",
      "仕事/会議メモ.md": "# 会議メモ\r\n\r\n- [ ] 議事録を送る\r\n- [x] 部屋を予約する\r\n\r\n[[ようこそ#ようこそ|最初のノート]]\r\n#仕事/会議\r\n",
      "仕事/資料.md": "# 資料\n\n![図](../attachments/図.png)\n\n$E = mc^2$\n",
      "個人/メモ.md": { text: "BOM 付きのノート\n", bom: true },
      "個人/古い形式.md": "単独 CR の改行\rを含むノート\r",
      "attachments/図.png": { bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) },
      ".obsidian/app.json": "{}",
      "仕事/.会議メモ.md.k3j9.tmp": "書き込み途中",
    },
  });
}
