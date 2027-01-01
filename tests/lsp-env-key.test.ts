import { describe, expect, test } from "bun:test";
import { envCacheKey } from "../src/index/lsp/choose-cache.ts";

describe("chooseServer cache PATH key", () => {
  test("uses the first matching key even when its value is undefined", () => {
    const firstMatchUndefined = envCacheKey({ Path: undefined, PATH: "x" }, "PATH", "win32");
    const laterValue = envCacheKey({ PATH: "x" }, "PATH", "win32");
    expect(firstMatchUndefined).not.toBe(laterValue);

    const otherLaterValue = envCacheKey({ Path: undefined, PATH: "y" }, "PATH", "win32");
    expect(firstMatchUndefined).toBe(otherLaterValue);

    const definedFirst = envCacheKey({ Path: "a", PATH: "b" }, "PATH", "win32");
    expect(definedFirst).toBe(envCacheKey({ Path: "a", PATH: "c" }, "PATH", "win32"));
    expect(definedFirst).not.toBe(envCacheKey({ PATH: "a" }, "PATH", "win32"));
  });
});
