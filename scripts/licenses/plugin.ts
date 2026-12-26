// ライセンス一覧を画面の製品ビルドの中で生成し、画面に埋め込む Vite プラグイン（C5、設計書 14 章）。
//
// npm 側の一覧は、実際に出力されたチャンクの moduleIds をパッケージの実体（lockfile のキー）に解決して作る。
// 一覧の本文は出力が決まってからでないと作れないので、画面は仮想モジュール virtual:earlymd-licenses を読み込み、
// その中身（目印の文字列）を generateBundle で一覧の本文に差し替える。同時に build/LICENSES.txt にも書く。
// 開発時だけの依存が取り込まれた・GPL 系を避けられない・ライセンスを判定できない、のどれかでビルドを失敗させる。

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Plugin } from "vite";
import { generateLicenses, type GeneratedLicenses, readOwnLicense } from "./generate.ts";
import { LicenseCheckError, renderOwnLicense } from "./render.ts";

export const LICENSES_MODULE_ID = "virtual:earlymd-licenses";
const RESOLVED_ID = "\0" + LICENSES_MODULE_ID;
const PLACEHOLDER = "__EARLYMD_LICENSES_TEXT__";
const PLACEHOLDER_LITERAL = new RegExp(`(["'\`])${PLACEHOLDER}\\1`, "g");

/** 開発用の起動（npm run dev）で見せる文の終わり。一覧はバンドルの出力が無いと作れない */
export const DEV_LICENSES_NOTE =
  "開発用の起動ではライセンス一覧を作らない。製品ビルド（npm run build）で生成し、画面に埋め込む。";

/**
 * 開発用の起動（とテスト）で見せる文。EarlyMD 自身の著作権とライセンスの節（LC1）は LICENSE だけで作れるので、
 * 製品ビルドの一覧と同じ形で先に置き、第三者の一覧の代わりに DEV_LICENSES_NOTE を置く。
 */
export function devLicensesText(projectRoot: string): string {
  return [...renderOwnLicense("EarlyMD", readOwnLicense(projectRoot)), DEV_LICENSES_NOTE].join("\n");
}

export interface LicensesPluginOptions {
  projectRoot: string;
  /** LICENSES.txt の書き出し先 */
  outputPath: string;
  /** 生成のたびに呼ばれる（テスト用） */
  onGenerated?: (result: GeneratedLicenses, moduleIds: string[]) => void;
}

/** 目印の文字列リテラルを一覧の本文に差し替える。目印がちょうど 1 つでなければ null */
export function replacePlaceholder(code: string, text: string): string | null {
  const matches = code.match(PLACEHOLDER_LITERAL);
  if (matches === null || matches.length !== 1) {
    return null;
  }
  return code.replace(PLACEHOLDER_LITERAL, () => JSON.stringify(text));
}

export function licensesPlugin(options: LicensesPluginOptions): Plugin {
  let isBuild = false;
  return {
    name: "earlymd-licenses",
    configResolved(config) {
      isBuild = config.command === "build";
    },
    resolveId(id) {
      return id === LICENSES_MODULE_ID ? RESOLVED_ID : null;
    },
    load(id) {
      if (id !== RESOLVED_ID) {
        return null;
      }
      return `export default ${JSON.stringify(isBuild ? PLACEHOLDER : devLicensesText(options.projectRoot))};`;
    },
    generateBundle(_outputOptions, bundle) {
      const chunks = Object.values(bundle).flatMap((item) => (item.type === "chunk" ? [item] : []));
      const moduleIds = chunks.flatMap((chunk) => chunk.moduleIds);

      let result: GeneratedLicenses;
      try {
        result = generateLicenses(moduleIds, options.projectRoot);
      } catch (e) {
        if (e instanceof LicenseCheckError) {
          this.error(e.message);
        }
        throw e;
      }

      const targets = chunks.filter((chunk) => chunk.code.includes(PLACEHOLDER));
      const replaced = targets.length === 1 ? replacePlaceholder(targets[0].code, result.text) : null;
      if (replaced === null) {
        this.error(`ライセンス一覧の埋め込み先（${LICENSES_MODULE_ID}）が出力の中に 1 つだけ見つからない`);
      }
      targets[0].code = replaced;

      mkdirSync(dirname(options.outputPath), { recursive: true });
      writeFileSync(options.outputPath, result.text, "utf8");
      this.info(`ライセンス一覧を生成した：${options.outputPath}`);
      options.onGenerated?.(result, moduleIds);
    },
  };
}
