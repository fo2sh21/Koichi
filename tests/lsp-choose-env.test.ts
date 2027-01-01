import { describe, expect, test } from "bun:test";
import { createChooseServerCache, envCacheKey } from "../src/index/lsp/choose-cache.ts";

describe("chooseServer cache environment keys", () => {
  test("Windows keys include every case variant in order", () => {
    const first = envCacheKey({ path: "A", PATH: "B" }, "PATH", "win32");
    const changed = envCacheKey({ path: "C", PATH: "B" }, "PATH", "win32");
    const reordered = envCacheKey({ PATH: "B", path: "A" }, "PATH", "win32");
    expect(first).not.toBe(changed);
    expect(first).not.toBe(reordered);
    expect(envCacheKey({ PATH: "B" }, "PATHEXT", "win32")).toBe("[]");
    expect(envCacheKey({ path: "A", PATH: "B" }, "PATH", "linux")).toBe("B");
  });

  test("changing a lowercase path variant misses the cache on Windows", () => {
    let calls = 0;
    const cache = createChooseServerCache({
      resolve: () => {
        calls++;
        return null;
      },
    });
    const cfg = { enabled: true };
    const first = cache.get(".ts", cfg, { projectRoot: "/p", env: { path: "/a", PATH: "/bin", PATHEXT: ".EXE" } });
    expect(first.fromCache).toBe(false);
    const second = cache.get(".ts", cfg, { projectRoot: "/p", env: { path: "/other", PATH: "/bin", PATHEXT: ".EXE" } });
    if (process.platform === "win32") {
      expect(second.fromCache).toBe(false);
      expect(calls).toBe(2);
    } else {
      expect(second.fromCache).toBe(true);
      expect(calls).toBe(1);
    }
  });
});
