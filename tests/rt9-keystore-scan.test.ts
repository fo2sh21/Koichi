import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keystoreDenyReason } from "../src/tools/run_cmd/keystore-deny.ts";
import { parseCommand } from "../src/tools/run_cmd/parse.ts";

const ksCall = ["Bun", ".secrets", ".get('svc','acct')"].join("");

test("large bun x chains do not stat every argument and stay fast", () => {
  const proj = mkdtempSync(join(tmpdir(), "rt9-kscan-"));
  try {
    const command = "bun x ".repeat(1300) + "tsc";
    expect(command.length).toBeLessThanOrEqual(8000);
    const parsed = parseCommand(command);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(keystoreDenyReason(["bun", "x", "tsc"], proj)).toBeNull();
    const started = performance.now();
    const reason = keystoreDenyReason(parsed.chain.stages[0]!.argv, proj);
    const elapsed = performance.now() - started;
    expect(reason).toBeNull();
    expect(elapsed).toBeLessThan(100);
  } finally {
    rmSync(proj, { recursive: true, force: true });
  }
});

test("only the first positional script and preload values are scanned", () => {
  const proj = mkdtempSync(join(tmpdir(), "rt9-kscan-"));
  try {
    writeFileSync(join(proj, "safe.js"), "console.log('ok');\n", "utf8");
    writeFileSync(join(proj, "evil.js"), `console.log(${ksCall});\n`, "utf8");
    writeFileSync(join(proj, "preload-evil.js"), `console.log(${ksCall});\n`, "utf8");
    writeFileSync(join(proj, "x"), `console.log(${ksCall});\n`, "utf8");

    expect(keystoreDenyReason(["node", "safe.js", "evil.js"], proj)).toBeNull();
    expect(keystoreDenyReason(["node", "-r", "./preload-evil.js", "safe.js"], proj)).not.toBeNull();
    expect(keystoreDenyReason(["bun", "--preload=./preload-evil.js", "safe.js"], proj)).not.toBeNull();
    expect(keystoreDenyReason(["node", "-r", "./safe.js", "evil.js"], proj)).not.toBeNull();
    expect(keystoreDenyReason(["bun", "x", "pkg"], proj)).toBeNull();
    expect(keystoreDenyReason(["bun", "x", "node", "evil.js"], proj)).not.toBeNull();
  } finally {
    rmSync(proj, { recursive: true, force: true });
  }
});

test("bun test scans all 200 test file arguments quickly", () => {
  const proj = mkdtempSync(join(tmpdir(), "rt9-kscan-"));
  try {
    const files = Array.from({ length: 200 }, (_, i) => `case-${String(i).padStart(3, "0")}.test.ts`);
    for (let i = 0; i < files.length - 1; i++) {
      writeFileSync(join(proj, files[i]!), "console.log('ok');\n", "utf8");
    }
    writeFileSync(join(proj, files[files.length - 1]!), `console.log(${ksCall});\n`, "utf8");

    expect(keystoreDenyReason(["bun", "test", files[0]!], proj)).toBeNull();
    const started = performance.now();
    const reason = keystoreDenyReason(["bun", "test", ...files], proj);
    const elapsed = performance.now() - started;
    expect(reason).not.toBeNull();
    expect(elapsed).toBeLessThan(100);
  } finally {
    rmSync(proj, { recursive: true, force: true });
  }
});

test("every interpreter form in the scan probe is classified", () => {
  const proj = mkdtempSync(join(tmpdir(), "rt9-kscan-"));
  try {
    const bad = `console.log(${ksCall});` + "\n";
    for (const file of ["evil.js", "evil.py", "evil", "evil.test.js"]) writeFileSync(join(proj, file), bad, "utf8");
    writeFileSync(join(proj, "safe.js"), "1\n", "utf8");
    writeFileSync(join(proj, "deno.json"), "{}\n", "utf8");
    mkdirSync(join(proj, "sub"));
    writeFileSync(join(proj, "sub", "inner.js"), bad, "utf8");
    const cases: [string, boolean][] = [
      ["node evil.js", true],
      ["node --inspect-port 9229 evil.js", true],
      ["node -C dev evil.js", true],
      ["node --conditions dev evil.js", true],
      ["node --title foo evil.js", true],
      ["node --stack-trace-limit 5 evil.js", true],
      ["node --env-file x evil.js", true],
      ["node --watch-path sub evil.js", true],
      ["node --watch evil.js", true],
      ["node --test-reporter spec --test evil.test.js", true],
      ["node --test safe.js evil.test.js", true],
      ["node inspect evil.js", true],
      ["node debug evil.js", true],
      ["node --require ./safe.js evil.js", true],
      ["bun run evil.js", true],
      ["bun evil.js", true],
      ["bun --cwd sub evil.js", false],
      ["bun --cwd sub inner.js", true],
      ["bun --cwd . run evil.js", true],
      ["bun -c bunfig evil.js", true],
      ["bun --config bunfig evil.js", true],
      ["bun run --shell bun evil.js", true],
      ["bun --port 3000 evil.js", true],
      ["bun -d A=1 evil.js", true],
      ["bun --hot evil.js", true],
      ["bun --conditions dev run evil.js", true],
      ["bun build evil.js", true],
      ["bun test safe.js evil.test.js", true],
      ["bun x evil.js", false],
      ["bun x node evil.js", true],
      ["bun x tsx evil.js", true],
      ["bun exec evil", true],
      ["bun --bun run evil.js", true],
      ["bun repl evil.js", true],
      ["deno run evil.js", true],
      ["deno run -A evil.js", true],
      ["deno run -c deno.json evil.js", true],
      ["deno run --config deno.json evil.js", true],
      ["deno run --allow-read . evil.js", true],
      ["deno serve evil.js", true],
      ["deno watch evil.js", true],
      ["deno run --lock l evil.js", true],
      ["deno compile evil.js", true],
      ["deno install evil.js", true],
      ["python evil.py", true],
      ["python -W ignore evil.py", true],
      ["python -X utf8 evil.py", true],
      ["python -u evil.py", true],
      ["python -m evil.py", false],
      ["python3 -W ignore evil", true],
      ["py -3 evil.py", true],
      ["py -V:3.12 evil.py", true],
      ["tsx evil.js", false],
      ["tsx watch evil.js", false],
      ["ts-node evil.js", false],
      ["ts-node -P t.json evil.js", false],
      ["tsx --tsconfig t.json evil.js", false],
    ];
    for (const [command, denied] of cases) {
      const argv = command.split(" ");
      expect(Boolean(keystoreDenyReason(argv, proj)), command).toBe(denied);
    }
  } finally {
    rmSync(proj, { recursive: true, force: true });
  }
});
