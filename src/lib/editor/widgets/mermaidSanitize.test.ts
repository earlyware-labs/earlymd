// @vitest-environment jsdom
// Mermaid の出力の無害化（MM1、設計書 6.3・9.3.3、N-09）。Mermaid が出さないはずのものを含む SVG を直接渡し、
// DOMPurify と追加の規則で消えることを確かめる（Mermaid 側の守りが抜けた場合の二重の守り）。
import { describe, expect, it } from "vitest";
import { decodeCssEscapes, referencesExternal, sanitizeMermaidSvg } from "./mermaidSanitize";

const NS = 'xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"';

function clean(inner: string, rootAttrs = ""): SVGSVGElement {
  const svg = sanitizeMermaidSvg(`<svg ${NS} ${rootAttrs}>${inner}</svg>`);
  if (svg === null) throw new Error("根が残らない");
  return svg;
}

/** 残った要素と属性をすべて文字列にする（どこにも残っていないことを確かめるため） */
function dumpAll(svg: SVGSVGElement): string {
  return svg.outerHTML;
}

describe("Mermaid の SVG の無害化", () => {
  it("図形・文字・矢印の印（url(#…)）・data・aria の属性は残す", () => {
    const svg = clean(
      '<defs><marker id="m1"><path d="M0,0L1,1"/></marker><linearGradient id="g"><stop offset="0"/></linearGradient></defs>' +
        '<g class="node" data-id="A" transform="translate(1,2)"><rect width="10" height="5" fill="url(#g)"/>' +
        '<path d="M0,0L5,5" marker-end="url(#m1)" stroke="var(--_l)"/><text x="0" y="5" text-anchor="middle">開始</text></g>',
      'viewBox="0 0 10 10" role="img" aria-roledescription="flowchart" style="max-width:10px;--_p:var(--mermaid-primaryColor,#eee)"',
    );
    expect(svg.getAttribute("viewBox")).toBe("0 0 10 10");
    expect(svg.getAttribute("aria-roledescription")).toBe("flowchart");
    expect(svg.getAttribute("style")).toContain("--_p:var(--mermaid-primaryColor,#eee)");
    expect(svg.querySelector("rect")?.getAttribute("fill")).toBe("url(#g)");
    expect(svg.querySelector("g.node path")?.getAttribute("marker-end")).toBe("url(#m1)");
    expect(svg.querySelector("g")?.getAttribute("data-id")).toBe("A");
    expect(svg.querySelector("text")?.textContent).toBe("開始");
    expect(svg.querySelector("marker")).not.toBeNull();
  });

  it("<script>・イベント属性・javascript: を消す", () => {
    const svg = clean(
      '<script>alert(1)</script><g onclick="alert(2)" onload="alert(3)"><rect onmouseover="alert(4)" width="1"/></g>',
      'onload="alert(5)"',
    );
    const out = dumpAll(svg);
    expect(svg.querySelector("script")).toBeNull();
    expect(out).not.toMatch(/\bon[a-z]+=/i);
    expect(out).not.toContain("alert");
    expect(svg.querySelector("rect")).not.toBeNull();
  });

  it("リンク（<a>）は外し、中の図形と文字は残す。href・xlink:href はどこにも残さない", () => {
    const svg = clean(
      '<a href="javascript:alert(1)"><text>押す</text></a><a xlink:href="https://example.com/"><rect width="1"/></a>' +
        '<g href="https://example.com/"><circle r="1"/></g>',
    );
    const out = dumpAll(svg);
    expect(svg.querySelector("a")).toBeNull();
    expect(svg.querySelector("text")?.textContent).toBe("押す");
    expect(svg.querySelector("rect")).not.toBeNull();
    expect(out).not.toMatch(/href/i);
    expect(out).not.toContain("javascript:");
    expect(out).not.toContain("example.com");
  });

  it("外のものを読み込む要素（image・use・foreignObject・style・feImage・アニメーション）を消す", () => {
    const svg = clean(
      '<image href="https://evil.example/a.png" width="1"/><use xlink:href="https://evil.example/s.svg#x"/>' +
        '<foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><img src="https://evil.example/b.png"/>ラベル</div></foreignObject>' +
        '<style>@import url(https://evil.example/c.css); .x{background:url(https://evil.example/d.png)}</style>' +
        '<filter id="f"><feImage href="https://evil.example/e.png"/></filter>' +
        '<rect width="1"><animate attributeName="href" to="javascript:alert(1)"/><set attributeName="fill" to="red"/></rect>',
    );
    const out = dumpAll(svg);
    for (const tag of ["image", "use", "foreignObject", "style", "feImage", "animate", "set", "img", "div"]) {
      expect(svg.getElementsByTagName(tag)).toHaveLength(0);
    }
    expect(out).not.toContain("evil.example");
    expect(out).not.toContain("javascript:");
    expect(svg.querySelector("rect")).not.toBeNull();
  });

  it("# で始まらない url(…) を含む属性は消す（CSS のエスケープ・引用符・コメントで隠したものも）", () => {
    const svg = clean(
      '<rect id="r1" width="1" fill="url(https://evil.example/a)"/>' +
        '<rect id="r2" width="1" style="fill:u\\72l(https://evil.example/b)"/>' +
        '<rect id="r3" width="1" style="fill: url( \'//evil.example/c\' )"/>' +
        '<rect id="r4" width="1" style="fill:url/**/(https://evil.example/d)"/>' +
        '<rect id="r5" width="1" style="background-image:image-set(\'x.png\' 1x)"/>' +
        '<rect id="r6" width="1" filter="url(&quot;#ok&quot;)"/>',
    );
    const out = dumpAll(svg);
    expect(out).not.toContain("evil.example");
    expect(out).not.toContain("image-set");
    expect(svg.querySelector("#r1")?.hasAttribute("fill")).toBe(false);
    expect(svg.querySelector("#r2")?.hasAttribute("style")).toBe(false);
    expect(svg.querySelector("#r6")?.getAttribute("filter")).toBe('url("#ok")');
  });

  it("根が <svg> 1 つでなければ描かない（null）", () => {
    expect(sanitizeMermaidSvg("<div>x</div>")).toBeNull();
    expect(sanitizeMermaidSvg(`<svg ${NS}></svg><svg ${NS}></svg>`)).toBeNull();
    expect(sanitizeMermaidSvg("")).toBeNull();
    expect(sanitizeMermaidSvg(`<script>alert(1)</script>`)).toBeNull();
  });

  it("url の判定の部品：エスケープを戻し、# だけを文書の中の参照として許す", () => {
    expect(decodeCssEscapes("\\75 rl(x)")).toBe("url(x)");
    expect(decodeCssEscapes("\\u\\r\\l")).toBe("url");
    expect(referencesExternal("url(#a)")).toBe(false);
    expect(referencesExternal("url( '#a' ) url(\"#b\")")).toBe(false);
    expect(referencesExternal("url(#a), url(x.png)")).toBe(true);
    expect(referencesExternal("URL(data:image/png;base64,AA)")).toBe(true);
    expect(referencesExternal("@import 'x.css'")).toBe(true);
    expect(referencesExternal("translate(1,2)")).toBe(false);
    expect(referencesExternal("var(--mermaid-fontFamily,'Segoe UI', sans-serif)")).toBe(false);
  });
});
