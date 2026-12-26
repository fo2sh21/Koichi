import { describe, expect, test } from "bun:test";
import { checkResourceUri, isListedResourceUri, nearestMcpToolNames } from "../src/mcp/server-tool.ts";

describe("resource template matching and nearest tool names stay bounded", () => {
  test("hostile long templates with many expressions finish quickly and do not match", () => {
    const nonMatching = Array.from({ length: 39 }, (_, i) => `{+a${i}}`).join("") + "ZZZ";
    const uri = "a".repeat(1999) + "!";
    const t0 = performance.now();
    const res = isListedResourceUri([{ uri: nonMatching, name: "evil", template: true }], uri);
    const ms = performance.now() - t0;
    expect(res).toBe(false);
    expect(ms).toBeLessThan(50);

    const withLiteral = Array.from({ length: 40 }, (_, i) => `{+a${i}}`).join("") + "X";
    const t1 = performance.now();
    const res2 = isListedResourceUri([{ uri: withLiteral, name: "evil2", template: true }], "a".repeat(1900));
    const ms2 = performance.now() - t1;
    expect(res2).toBe(false);
    expect(ms2).toBeLessThan(50);
  });

  test("hostile query templates also finish quickly", () => {
    const longName = "a".repeat(900);
    const template = Array.from({ length: 12 }, (_, i) => `{?${longName}${i},x}`).join("");
    const uri = ("?" + "a".repeat(100) + "=1").repeat(10);
    const t0 = performance.now();
    const res = isListedResourceUri([{ uri: template, name: "q", template: true }], uri);
    const ms = performance.now() - t0;
    expect(res).toBe(false);
    expect(ms).toBeLessThan(50);
  });

  test("ordinary URI templates still match and refuse non-matching values", () => {
    const resources = [
      { uri: "fixture://t/{id}", name: "one", template: true },
      { uri: "fixture://{+path}/items{?page,limit}", name: "two", template: true },
    ];
    expect(isListedResourceUri(resources, "fixture://t/42")).toBe(true);
    expect(isListedResourceUri(resources, "fixture://t/42/extra/zzz")).toBe(false);
    expect(isListedResourceUri(resources, "fixture://a/b/items?page=2&limit=10")).toBe(true);
    expect(isListedResourceUri(resources, "fixture://a/b/items?page=2&nope=1")).toBe(false);
    expect(isListedResourceUri(resources, "fixture://a/b/items?page=2#frag")).toBe(false);
    expect(checkResourceUri(resources, "fixture://a/b/items?page=2")).toEqual({ allowed: true });
  });

  test("too many expressions, too long URIs, and complex templates are refused with a clear reason", () => {
    const tooMany = Array.from({ length: 20 }, (_, i) => `{+a${i}}`).join("");
    const manyCheck = checkResourceUri([{ uri: tooMany, name: "many", template: true }], "abc");
    expect(manyCheck.allowed).toBe(false);
    if (!manyCheck.allowed) expect(manyCheck.reason).toContain("more than");

    const longCheck = checkResourceUri([{ uri: "fixture://t/{id}", name: "one", template: true }], "a".repeat(2001));
    expect(longCheck.allowed).toBe(false);
    if (!longCheck.allowed) expect(longCheck.reason).toContain("too long");

    const plainCheck = checkResourceUri([{ uri: "doc://x", name: "x" }], "doc://y");
    expect(plainCheck).toEqual({ allowed: false, reason: "This resource URI was not listed by the server." });
    expect(isListedResourceUri([{ uri: "doc://x", name: "x" }], "doc://x")).toBe(true);
  });

  test("one work budget covers all templates in a call, and normal templates still match after ordinary ones", () => {
    const name = "b".repeat(110);
    const hostile = ("{?" + name + "}").repeat(16) + "ZZZ";
    const uri = ("?" + (name + "=?").repeat(30)).slice(0, 2000);
    expect(uri).toHaveLength(2000);
    const resources = Array.from({ length: 500 }, (_, i) => ({ uri: hostile, name: `evil${i}`, template: true }));
    const t0 = performance.now();
    const res = checkResourceUri(resources, uri);
    const ms = performance.now() - t0;
    expect(res).toEqual({ allowed: false, reason: "This resource template is too complex to check safely." });
    expect(ms).toBeLessThan(250);

    const ordinary = Array.from({ length: 50 }, (_, i) => ({ uri: `fixture://t${i}/{id}`, name: `t${i}`, template: true }));
    const last = { uri: "fixture://item/{id}", name: "item", template: true };
    expect(checkResourceUri([...ordinary, last], "fixture://item/42")).toEqual({ allowed: true });
  });

  test("nearest tool names skip punctuation for names over 128 characters and stay fast", () => {
    const candidates = Array.from({ length: 500 }, (_, i) => `s1__tool_${String(i).padStart(4, "0")}_${"a".repeat(40)}`);
    const target = "s1__" + "b".repeat(10_000);
    const t0 = performance.now();
    const names = nearestMcpToolNames(target, candidates);
    const ms = performance.now() - t0;
    expect(names).toEqual([]);
    expect(ms).toBeLessThan(50);

    const t1 = performance.now();
    const nearby = nearestMcpToolNames("s1__tool_0001", candidates);
    expect(performance.now() - t1).toBeLessThan(50);
    expect(nearby[0]).toBe("s1__tool_0001_" + "a".repeat(40));
  });
});
