import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { startDaemon } from "../src/daemon/server.ts";
import type { Provider } from "../src/providers/types.ts";
import { EXIT_CODES, runExec, type ExecIO } from "../src/runtime/exec/exec.ts";
import { scripted } from "./scripted-provider.ts";

const tmpRoots: string[] = [];
afterAll(() => {
  for (const dir of tmpRoots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function makeDirs(prefix: string): { base: string; root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), prefix));
  tmpRoots.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, stateDir };
}

function capture(): { out: string[]; err: string[]; io: ExecIO } {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s) } };
}

function daemonFor(provider: Provider, stateDir: string) {
  return startDaemon({ stateDir, db: openLog(":memory:"), providerFactory: () => provider, pollMs: 10 });
}

function answer(text: string): Provider {
  return scripted([{ finalAnswer: text, stopReason: "completed", tokensIn: 1, tokensOut: 1 }]);
}

function writeSchema(base: string): string {
  const path = join(base, "schema.json");
  writeFileSync(
    path,
    JSON.stringify({
      type: "object",
      properties: { name: { type: "string" }, count: { type: "number" } },
      required: ["name", "count"],
      additionalProperties: false,
    }),
  );
  return path;
}

describe("exec --approve tools and --output-schema", () => {
  test("--approve tools answers the run_cmd amendment ask and the command runs", async () => {
    const { root, stateDir } = makeDirs("lma-exec-tools-");
    const provider = scripted([
      {
        proposals: [{ tool: "run_cmd", args: { command: "node -e \"require('fs').writeFileSync('marker.txt','x')\"" } }],
        stopReason: "continue",
        tokensIn: 1,
        tokensOut: 1,
      },
      { finalAnswer: "ran", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    ]);
    const daemon = await daemonFor(provider, stateDir);
    const { out, err, io } = capture();
    try {
      const code = await runExec(["--project-root", root, "--state-dir", stateDir, "--approve", "tools", "run it"], io);
      expect(err.join("")).toContain("ask amendment");
      expect(code).toBe(EXIT_CODES.SUCCESS);
      expect(existsSync(join(root, "marker.txt"))).toBe(true);
      expect(out.join("")).toBe("ran\n");
    } finally {
      await daemon.close();
    }
  });

  test("a conforming answer exits 0 and prints the parsed JSON", async () => {
    const { base, root, stateDir } = makeDirs("lma-exec-schema-ok-");
    const daemon = await daemonFor(answer('```json\n{"name":"a","count":2}\n```'), stateDir);
    const { out, io } = capture();
    try {
      const code = await runExec(
        ["--project-root", root, "--state-dir", stateDir, "--output-schema", writeSchema(base), "give json"],
        io,
      );
      expect(code).toBe(EXIT_CODES.SUCCESS);
      expect(JSON.parse(out.join(""))).toEqual({ name: "a", count: 2 });
    } finally {
      await daemon.close();
    }
  });

  test("a non-conforming answer exits 1 and names the problem", async () => {
    const { base, root, stateDir } = makeDirs("lma-exec-schema-bad-");
    const daemon = await daemonFor(answer('{"name":"a"}'), stateDir);
    const { out, err, io } = capture();
    try {
      const code = await runExec(
        ["--project-root", root, "--state-dir", stateDir, "--output-schema", writeSchema(base), "give json"],
        io,
      );
      expect(code).toBe(EXIT_CODES.FAILED);
      expect(out.join("")).toBe("");
      expect(err.join("")).toContain("output schema mismatch");
      expect(err.join("")).toContain("count");
    } finally {
      await daemon.close();
    }
  });

  test("--json with a non-conforming answer still exits 1", async () => {
    const { base, root, stateDir } = makeDirs("lma-exec-schema-json-");
    const daemon = await daemonFor(answer("not json"), stateDir);
    const { out, io } = capture();
    try {
      const code = await runExec(
        ["--json", "--project-root", root, "--state-dir", stateDir, "--output-schema", writeSchema(base), "give json"],
        io,
      );
      expect(code).toBe(EXIT_CODES.FAILED);
      for (const line of out.join("").split("\n").filter((l) => l.length > 0)) {
        expect((JSON.parse(line) as { method: string }).method).toBe("event");
      }
    } finally {
      await daemon.close();
    }
  });

  test("a missing schema file exits 3 before connecting", async () => {
    const { base, root, stateDir } = makeDirs("lma-exec-schema-missing-");
    const { err, io } = capture();
    const code = await runExec(
      ["--project-root", root, "--state-dir", stateDir, "--output-schema", join(base, "nope.json"), "give json"],
      io,
    );
    expect(code).toBe(EXIT_CODES.ERROR);
    expect(err.join("")).toContain("output schema file not found");
  });
});
