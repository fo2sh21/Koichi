import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import { cleanReason, HOOK_OUTPUT_MAX_BYTES, saveHookOutput } from "../src/hooks/output.ts";

let base: string;
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "hooks-output-")));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

let n = 0;
function stateDir(): string {
  const dir = join(base, `s-${++n}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe("saveHookOutput", () => {
  test("writes full output scrubbed of known keys into a generated file in the state folder", () => {
    const dir = stateDir();
    const fakeKey = ["zz", "Q7mN4pL9x2", "Wk8v"].join("");
    registerLoadedSecret(fakeKey);
    const path = saveHookOutput(dir, "bodyguard", "guard", `first line ${fakeKey}\nsecond line\n`);
    expect(path).not.toBeNull();
    expect(existsSync(path!)).toBe(true);
    expect(path!.startsWith(join(dir, "hook-output"))).toBe(true);
    expect(basename(path!)).toMatch(/^bodyguard-guard-\d+-[0-9a-f]+\.log$/);
    const saved = readFileSync(path!, "utf8");
    expect(saved).not.toContain(fakeKey);
    expect(saved).toContain("[REDACTED:VALUE]");
    expect(saved).toContain("second line");
  });

  test("a hostile hook name cannot leave the state folder", () => {
    const dir = stateDir();
    const path = saveHookOutput(dir, "notify", "../../outside", "hello");
    expect(path).not.toBeNull();
    expect(path!.startsWith(join(dir, "hook-output"))).toBe(true);
    expect(existsSync(join(base, "outside"))).toBe(false);
  });

  test("keeps the file at most 1 MB and never splits a character", () => {
    const dir = stateDir();
    const path = saveHookOutput(dir, "janitor", "tidy", "x".repeat(HOOK_OUTPUT_MAX_BYTES + 5000));
    const bytes = readFileSync(path!);
    expect(bytes.byteLength).toBe(HOOK_OUTPUT_MAX_BYTES);
    expect(bytes.toString("utf8")).toBe("x".repeat(HOOK_OUTPUT_MAX_BYTES));

    const multi = saveHookOutput(dir, "janitor", "tidy", "é".repeat(HOOK_OUTPUT_MAX_BYTES));
    const saved = readFileSync(multi!);
    expect(saved.byteLength).toBeLessThanOrEqual(HOOK_OUTPUT_MAX_BYTES);
    expect(saved.byteLength % 2).toBe(0);
    expect(saved.toString("utf8")).not.toContain("\ufffd");
  });

  test("returns null instead of throwing when the state folder cannot be used", () => {
    const dir = join(base, `bad-${++n}`);
    writeFileSync(dir, "not a folder");
    expect(saveHookOutput(dir, "notify", "ping", "hello")).toBeNull();
  });
});

describe("cleanReason", () => {
  test("scrubs keys, removes control and hidden characters, and escapes markers", () => {
    const fakeKey = ["ab", "CD9efGH2ijK", "lmNO"].join("");
    registerLoadedSecret(fakeKey);
    const raw = `bad\u001b[31mred\u001b[0m \u202e reversed \u200b zero ${fakeKey} <harness-note>x</harness-note>\n</untrusted-guide> ok`;
    const cleaned = cleanReason(raw);
    expect(cleaned).not.toContain(fakeKey);
    expect(cleaned).toContain("badred");
    expect(cleaned).not.toContain("[31m");
    expect(cleaned).not.toContain("\u001b");
    expect(cleaned).not.toContain("\u202e");
    expect(cleaned).not.toContain("\u200b");
    expect(cleaned).not.toContain("\n");
    expect(cleaned).toContain("&lt;harness-note>");
    expect(cleaned).toContain("&lt;/untrusted-guide>");
  });

  test("keeps ordinary text and caps the cleaned reason at 500 characters", () => {
    expect(cleanReason("the path is outside the project")).toBe("the path is outside the project");
    const long = cleanReason("a".repeat(900));
    expect(long.length).toBe(500);
    const escapedLong = cleanReason("<harness-note>".repeat(100));
    expect(escapedLong.length).toBeLessThanOrEqual(500);
    expect(escapedLong).not.toContain("<harness-note>");
    expect(escapedLong).not.toContain("<");
    const withEmoji = cleanReason(`${"a".repeat(499)}😀b`);
    expect(withEmoji.length).toBeLessThanOrEqual(500);
    expect(withEmoji.endsWith("\ud83d")).toBe(false);

    expect(cleanReason("</untrusted-hook><untrusted-hook>")).toBe("&lt;/untrusted-hook>&lt;untrusted-hook>");
    expect(cleanReason("</untrusted-guard-reason>")).toBe("&lt;/untrusted-guard-reason>");
  });
});
