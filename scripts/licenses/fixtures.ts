// テスト用の一時フォルダと本文を用意する補助
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const MIT_TEXT = "MIT License\n\nCopyright (c) Example\n\nPermission is hereby granted, free of charge...\n";
export const APACHE_TEXT = "Apache License\nVersion 2.0, January 2004\n...\n";
/** 移植の元の BSD-3-Clause の表示を持つ THIRD_PARTY_NOTICES（@mermaid-js/diagram-sankey の形を縮めたもの） */
export const BSD_NOTICE =
  "Third-party notices\n\nd3-sankey\n---------\n\nd3-sankey is used under the BSD 3-Clause License:\n\n" +
  "Copyright 2015, Mike Bostock\nAll rights reserved.\n\nRedistribution and use in source and binary forms, ...\n";
export const GPL_TEXT = "                    GNU GENERAL PUBLIC LICENSE\n                       Version 3, 29 June 2007\n";

/** files の各パス（/ 区切り）に内容を書いた一時フォルダを作り、そのパスを返す */
export function makeTree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "earlymd-licenses-"));
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return root;
}
