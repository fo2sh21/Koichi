import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { koichiMain, routeKoichi } from "../src/runtime/koichi-main.ts";
import { parseTuiArgs } from "../src/runtime/tui-cmd.ts";

async function captureStdout(fn: () => Promise<number>): Promise<{ code: number; text: string }> {
  const origLog = console.log;
  const origWrite = process.stdout.write;
  let text = "";
  console.log = (...args: unknown[]) => {
    text += args.map(String).join(" ") + "\n";
  };
  process.stdout.write = ((chunk: unknown): boolean => {
    text += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    const code = await fn();
    return { code, text };
  } finally {
    console.log = origLog;
    process.stdout.write = origWrite;
  }
}

test("koichi --version prints the package version", async () => {
  const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as { version: string };
  const { code, text } = await captureStdout(() => koichiMain(["--version"]));
  expect(code).toBe(0);
  expect(text).toContain(pkg.version);
});

test("koichi --help mentions --continue", async () => {
  const { code, text } = await captureStdout(() => koichiMain(["--help"]));
  expect(code).toBe(0);
  expect(text).toContain("--continue");
});

test("parseTuiArgs accepts -c as --continue", () => {
  expect(parseTuiArgs(["-c"]).continueLast).toBe(true);
});

test("routeKoichi sends bare and flag args to tui, words to cli", () => {
  expect(routeKoichi([])).toBe("tui");
  expect(routeKoichi(["--model", "a/b"])).toBe("tui");
  expect(routeKoichi(["-c"])).toBe("tui");
  expect(routeKoichi(["exec", "x"])).toBe("cli");
  expect(routeKoichi(["tui"])).toBe("cli");
});
