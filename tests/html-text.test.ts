import { describe, expect, test } from "bun:test";
import { htmlToText } from "../src/tools/web_fetch.ts";

const ORACLE_NAMED: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function oracleDecodeEntities(text: string): string {
  return text.replace(/&(#[xX][0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos|nbsp);/g, (full, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (entity.startsWith("#")) {
      const code = parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    return ORACLE_NAMED[entity] ?? full;
  });
}

function oracleHtmlToText(html: string): string {
  const stripped = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, "")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\/?(?:p|div|br|li|h[1-6]|tr)\b[^>]*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  return oracleDecodeEntities(stripped)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const PERF_CASES: Array<[string, string]> = [
  ["script opens", "<script>".repeat(65000)],
  ["comment opens", "<!--".repeat(65000)],
  ["tag fragments", "<a ".repeat(65000)],
  ["style opens", "<style>".repeat(65000)],
  ["noscript opens", "<noscript>".repeat(65000)],
  ["entity prefixes", "&#".repeat(150000)],
  ["bare angle brackets", "<".repeat(500000)],
];

describe("htmlToText performance", () => {
  for (const [name, input] of PERF_CASES) {
    test(`${name} finishes in under 500 ms`, () => {
      const start = performance.now();
      htmlToText(input);
      expect(performance.now() - start).toBeLessThan(500);
    });
  }
});

const REALISTIC_PAGES: string[] = [
  "",
  "plain text, no tags at all",
  "<html><head><title>t</title></head><body><div class=\"wrap\"><h1>Head &amp; Shoulders</h1><p>First <b>bold</b> and <a href=\"https://example.com/?a=1&amp;b=2\">link</a></p><ul><li>one</li><li>two</li></ul><br><p>Tail</p></div></body></html>",
  "<head><style>p { color: red; }</style><script>const s = \"</div>\"; const t = '<p>'; if (a < b && c > d) { run(); }</script></head><body><!-- drop me --><p>Keep &lt;this&gt; &#65;&#x42;</p><noscript>no js</noscript></body>",
  "<DIV>\r\nLine one&nbsp;here\rSecond &#39;q&#39; &#x48;i\r\n</DIV>\r\n<SCRIPT>var x = 1;</SCRIPT ><P>after</P><BR/>done",
  "<a title=\"a>b\" href=\"x\">link</a><img src=\"y\"/><p class=\"c\" id=\"d\">text</p>",
  "a<>b",
  "<table><tr><td>cell one</td><td>cell two</td></tr></table>",
  "<p>One &lt; Two</p>\n\n\n<div>Three&nbsp;&amp;&#39;Four&#39;</div>",
  "<!-- lead --><h2>sub</h2><!-- between --><p>para</p><!-- trail -->",
];

describe("htmlToText equivalence with previous implementation", () => {
  for (const [index, page] of REALISTIC_PAGES.entries()) {
    test(`realistic page ${index} matches oracle output`, () => {
      expect(htmlToText(page)).toBe(oracleHtmlToText(page));
    });
  }
});

describe("htmlToText unclosed input drops to end", () => {
  test("unclosed script block", () => {
    expect(htmlToText("<script>alert(1)")).toBe("");
  });
  test("unclosed style block keeps leading text", () => {
    expect(htmlToText("lead <style>p{color:red}")).toBe("lead");
  });
  test("unclosed noscript block", () => {
    expect(htmlToText("<noscript>enable js")).toBe("");
  });
  test("unclosed comment keeps leading text", () => {
    expect(htmlToText("visible <!-- hidden")).toBe("visible");
  });
  test("unclosed opening tag without bracket keeps leading text", () => {
    expect(htmlToText("keep <a ")).toBe("keep");
  });
  test("unclosed block opener without bracket keeps leading text", () => {
    expect(htmlToText("keep <script")).toBe("keep");
  });
  test("case-insensitive close with space before bracket", () => {
    expect(htmlToText("<SCRIPT>x</ScRiPt >tail")).toBe("tail");
  });
  test("bare less-than in text stays literal", () => {
    expect(htmlToText("if a < b then 1 <= 2")).toBe("if a < b then 1 <= 2");
  });
});
