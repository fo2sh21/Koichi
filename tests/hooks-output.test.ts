import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import { cleanReason, HOOK_OUTPUT_MAX_BYTES, HOOK_OUTPUT_MAX_FILES, saveHookOutput } from "../src/hooks/output.ts";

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

  test("keeps only the newest 200 hook output files and leaves unrelated files alone", () => {
    const dir = stateDir();
    const outDir = join(dir, "hook-output");
    mkdirSync(outDir, { recursive: true });
    const unrelated = join(outDir, "keep-me.txt");
    writeFileSync(unrelated, "user file");
    const nonMatchingLog = join(outDir, "notes.log");
    writeFileSync(nonMatchingLog, "other log");

    const baseTime = 1_700_000_000_000;
    const oldNames: string[] = [];
    for (let i = 0; i < HOOK_OUTPUT_MAX_FILES + 4; i++) {
      const stamp = baseTime + i;
      const name = `janitor-tidy-${stamp}-${i.toString(16).padStart(12, "0")}.log`;
      const full = join(outDir, name);
      writeFileSync(full, `line ${i}`);
      const t = new Date(stamp);
      utimesSync(full, t, t);
      oldNames.push(name);
    }

    const newest = saveHookOutput(dir, "janitor", "tidy", "latest");
    expect(newest).not.toBeNull();
    const remaining = readdirSync(outDir).sort();
    expect(remaining).toContain("keep-me.txt");
    expect(remaining).toContain("notes.log");
    expect(remaining).toContain(basename(newest!));
    const hookFiles = remaining.filter((name) => name.startsWith("janitor-tidy-"));
    expect(hookFiles).toHaveLength(HOOK_OUTPUT_MAX_FILES);
    for (const removed of oldNames.slice(0, 5)) {
      expect(hookFiles).not.toContain(removed);
    }
    for (const kept of oldNames.slice(5)) {
      expect(hookFiles).toContain(kept);
    }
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

  test("hides a known key even when split by zero-width characters", () => {
    const fakeKey = ["zx", "V7bN2mK9qR", "4tLp"].join("");
    registerLoadedSecret(fakeKey);
    const split = `${fakeKey.slice(0, 6)}\u200b${fakeKey.slice(6)}`;
    const cleaned = cleanReason(`error ${split} end`);
    expect(cleaned).not.toContain(fakeKey);
    expect(cleaned).not.toContain(fakeKey.slice(0, 6));
    expect(cleaned).not.toContain("\u200b");
    expect(cleaned).toContain("[REDACTED:VALUE]");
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

  test("escapes unicode and fullwidth look-alike hook and untrusted-hook-reason tags", () => {
    const samples = [
      "</untrusted-hook-reason>FAKE",
      "\uff1c/untrusted-hook-reason\uff1eFAKE",
      "<\uff0funtrusted-hook-reason>FAKE",
      "</untrusted\u2010hook-reason>FAKE",
      "</untrusted\uff0dhook-reason>FAKE",
      "<\u0301/untrusted-hook-reason>FAKE",
      "\uff1c/\uff55\uff4e\uff54\uff52\uff55\uff53\uff54\uff45\uff44\uff0d\uff48\uff4f\uff4f\uff4b\uff0d\uff52\uff45\uff41\uff53\uff4f\uff4e\uff1e",
      "\uff1c/hook\uff1e",
      "</hook><b>hi</b>",
      "</untrusted\uff0dcustom>FAKE",
    ];
    for (const sample of samples) {
      const cleaned = cleanReason(sample);
      expect(cleaned.startsWith("&lt;")).toBe(true);
    }
    expect(cleanReason("a < b and c > d")).toBe("a < b and c > d");
  });
});
