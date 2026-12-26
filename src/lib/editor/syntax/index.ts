// Markdown の構文拡張（契約 frontend.md 4 章：`[[ ]]`・`![[ ]]`・`$` の構文拡張は D1。フロントマターは D2 が追加）。
import type { MarkdownExtension } from "@lezer/markdown";
import { frontmatterSyntax } from "./frontmatter";
import { mathSyntax } from "./math";
import { wikiLinkSyntax } from "./wikiLink";

/** エディタの Markdown に足す構文拡張（GFM とは別。setup.ts が入れる）。 */
export const obsidianSyntax: MarkdownExtension = [frontmatterSyntax, wikiLinkSyntax, mathSyntax];

export { findFrontmatter, frontmatterSyntax } from "./frontmatter";
export type { FrontmatterSpan } from "./frontmatter";
export { mathSyntax } from "./math";
export { readWikiLink, wikiLinkSyntax } from "./wikiLink";
export type { WikiLinkParts } from "./wikiLink";
