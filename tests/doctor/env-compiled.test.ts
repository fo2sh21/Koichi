import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkOpenTui } from "../../src/runtime/doctor/env/setup.ts";
import type { EnvContext } from "../../src/runtime/doctor/env/types.ts";
import { KOICHI_ENGINES } from "../../src/runtime/version.ts";

describe("doctor env in the compiled binary", () => {
  test("OpenTUI check reports embedded without spawning", () => {
    let spawned = false;
    const ctx = {
      openTui: null,
      now: () => 0,
      spawn: () => {
        spawned = true;
        throw new Error("must not spawn");
      },
    } as unknown as EnvContext;
    const check = checkOpenTui(ctx);
    expect(check.level).toBe("ok");
    expect(check.message).toContain("embedded");
    expect(spawned).toBe(false);
  });

  test("engines come from the bundled package.json", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf8")) as {
      engines?: { bun?: string; node?: string };
    };
    expect(KOICHI_ENGINES.bun).toBe(pkg.engines?.bun ?? null);
    expect(KOICHI_ENGINES.node).toBe(pkg.engines?.node ?? null);
  });
});
