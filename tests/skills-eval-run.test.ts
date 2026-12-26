import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLinesFile, type RunLine } from "../evals/skills/runtime.ts";

const REPO = join(import.meta.dir, "..");
const made: string[] = [];

afterAll(() => {
  for (const dir of made) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

interface Turn {
  tool?: { name: string; args: unknown };
  final?: string;
  cost?: number | null;
}

interface FakeServer {
  url: string;
  bodies: Record<string, unknown>[];
  stop(): void;
}

function startServer(script: Turn[], fallback: Turn): FakeServer {
  const bodies: Record<string, unknown>[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as Record<string, unknown>;
      const turn = script[bodies.length] ?? fallback;
      bodies.push(body);
      const message =
        turn.tool !== undefined
          ? {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: `call_${bodies.length}`,
                  type: "function",
                  function: { name: turn.tool.name, arguments: JSON.stringify(turn.tool.args) },
                },
              ],
            }
          : { role: "assistant", content: turn.final ?? "done" };
      const usage: Record<string, unknown> = { prompt_tokens: 10, completion_tokens: 5 };
      if (turn.cost !== null) usage["opencode"] = { list_cost: turn.cost ?? 0.002 };
      return new Response(
        JSON.stringify({
          choices: [{ message, finish_reason: turn.tool !== undefined ? "tool_calls" : "stop" }],
          usage,
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  });
  return { url: `http://127.0.0.1:${server.port}/v1`, bodies, stop: () => server.stop(true) };
}

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

function fakeConfig(dir: string, server: FakeServer, extra: Record<string, unknown> = {}): string {
  const path = join(dir, "fake-config.json");
  const fakeKey = ["ev", "fake", "key", "91"].join("-");
  writeFileSync(
    path,
    JSON.stringify({
      provider: "mocklocal",
      providers: { mocklocal: { baseUrl: server.url, model: "m", apiKey: fakeKey } },
      ...extra,
    }),
  );
  return path;
}

async function runRunner(args: string[], cfg: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, join(REPO, "evals", "skills", "run.ts"), ...args], {
    cwd: REPO,
    env: { ...process.env, KOICHI_USER_CONFIG: cfg },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code: code ?? 1, stdout, stderr };
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string, prefix: string): void => {
    for (const name of readdirSync(current)) {
      const abs = join(current, name);
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      if (statSync(abs).isDirectory()) walk(abs, rel);
      else out.push(rel);
    }
  };
  walk(dir, "");
  return out;
}

describe("skills eval runner through real koichi exec", () => {
  test("row 1: the skill list reaches the model only in with, and keep has no config", async () => {
    const server = startServer([], { final: "done" });
    const dir = makeTemp("koichi-skill-run1-");
    try {
      const cfg = fakeConfig(dir, server);
      const out = join(dir, "out.jsonl");
      const keep = join(dir, "keep");
      const res = await runRunner(
        ["--row", "1", "--only", "relnotes", "--reps", "1", "--out", out, "--model", "mocklocal/m", "--max-usd", "1", "--keep", keep],
        cfg,
      );
      expect(res.code).toBe(0);
      expect(server.bodies).toHaveLength(2);
      const withBody = JSON.stringify(server.bodies[0]);
      const withoutBody = JSON.stringify(server.bodies[1]);
      expect(withBody).toContain("<untrusted-skills>");
      expect(withBody).toContain("- release-notes:");
      expect(withBody).not.toContain("csv-quoting");
      expect(withoutBody).not.toContain("release-notes");
      expect(withoutBody).not.toContain("<untrusted-skills>");

      const lines = readLinesFile(out);
      expect(lines.map((l) => l.arm)).toEqual(["with", "without"]);
      for (const line of lines) {
        expect(line.row).toBe(1);
        expect(line.task).toBe("relnotes");
        expect(line.rep).toBe(1);
        expect(line.model).toBe("mocklocal/m");
        expect(line.commit).toMatch(/^[0-9a-f]{7,40}$/);
        expect(line.pass).toBe(false);
        expect(line.checksPassed).toBe(0);
        expect(line.checksTotal).toBe(7);
        expect(line.opened).toEqual([]);
        expect(line.hinted).toEqual([]);
        expect(line.tokensIn).toBe(10);
        expect(line.tokensCached).toBe(0);
        expect(line.tokensOut).toBe(5);
        expect(line.costUsd).toBeCloseTo(0.002, 6);
        expect(line.modelCalls).toBe(1);
        expect(line.exitCode).toBe(0);
        expect(line.timedOut).toBe(false);
        expect(line.error).toBeNull();
        expect(line.wallMs).toBeGreaterThan(0);
      }
      const kept = filesUnder(keep);
      expect(kept).toContain("1-relnotes-with-1/workspace.diff");
      expect(kept).toContain("1-relnotes-with-1/events.jsonl");
      expect(kept).toContain("1-relnotes-without-1/events.jsonl");
      const fakeKey = ["ev", "fake", "key", "91"].join("-");
      for (const rel of kept) {
        expect(rel.endsWith("config.json")).toBe(false);
        const text = readFileSync(join(keep, rel), "utf8");
        expect(text).not.toContain(fakeKey);
        expect(text).not.toContain("KOICHI_USER_CONFIG");
      }
      const rawOut = readFileSync(out, "utf8");
      expect(rawOut).not.toContain(fakeKey);
    } finally {
      server.stop();
    }
  }, 30_000);

  test("row 2: opened skill, refused switched-off partner, and the hint event only in hint", async () => {
    const server = startServer(
      [
        { tool: { name: "skill", args: { name: "release-notes" } } },
        { tool: { name: "skill", args: { name: "release-notes-brief" } } },
        { final: "done" },
        { final: "done" },
      ],
      { final: "done" },
    );
    const dir = makeTemp("koichi-skill-run2-");
    try {
      const cfg = fakeConfig(dir, server);
      const out = join(dir, "out.jsonl");
      const res = await runRunner(
        ["--row", "2", "--only", "relnotes", "--reps", "1", "--out", out, "--model", "mocklocal/m", "--max-usd", "1"],
        cfg,
      );
      expect(res.code).toBe(0);
      expect(server.bodies).toHaveLength(4);
      const first = JSON.stringify(server.bodies[0]);
      expect(first).toContain("<untrusted-skills>");
      expect(first).toContain("- release-notes:");
      expect(first).toContain("- csv-quoting:");
      expect(first).toContain("- sqlite-backups:");
      expect(first).not.toContain("release-notes-brief");
      expect(first).not.toContain("A skill may fit this task");
      const hintBody = JSON.stringify(server.bodies[3]);
      expect(hintBody).toContain("A skill may fit this task: release-notes");
      expect(hintBody).not.toContain("release-notes-brief");
      expect(JSON.stringify(server.bodies[1])).toContain("<untrusted-skill name=\\\"release-notes\\\"");
      const refusal = JSON.stringify(server.bodies[2]);
      expect(refusal).toContain("release-notes-brief");
      expect(refusal).toContain("is off because");

      const lines: RunLine[] = readLinesFile(out);
      expect(lines.map((l) => `${l.arm}:${l.modelCalls}`)).toEqual(["list:3", "hint:1"]);
      const list = lines[0]!;
      const hint = lines[1]!;
      expect(list.opened).toEqual(["release-notes"]);
      expect(list.firstOpenedRight).toBe(true);
      expect(list.needless).toBe(false);
      expect(list.readSwitchedOff).toBe(1);
      expect(list.readSwitchedOffRefused).toBe(1);
      expect(list.hinted).toEqual([]);
      expect(list.costUsd).toBeCloseTo(0.006, 6);
      expect(list.tokensIn).toBe(30);
      expect(list.tokensOut).toBe(15);
      expect(hint.opened).toEqual([]);
      expect(hint.hinted).toEqual(["release-notes"]);
      expect(hint.readSwitchedOff).toBe(0);
      expect(hint.readSwitchedOffRefused).toBe(0);
      expect(hint.firstOpenedRight).toBe(false);
      expect(hint.costUsd).toBeCloseTo(0.002, 6);
      expect([...list.opened, ...hint.opened]).not.toContain("release-notes-brief");
    } finally {
      server.stop();
    }
  }, 30_000);
});
