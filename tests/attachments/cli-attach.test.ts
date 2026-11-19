import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAttachment } from "../../src/context/attachments.ts";
import { USER_CONFIG_ENV } from "../../src/core/app-name.ts";
import { openLog } from "../../src/core/event-log.ts";
import type { GraphManifestSpec } from "../../src/graph/nodes.ts";
import { runCli } from "../../src/runtime/cli.ts";

const tempDirs: string[] = [];

afterAll(() => {
  for (const d of tempDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);

function makeEnv(name: string) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), `lma-cli-attach-${name}-`)));
  tempDirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  const ext = join(base, "ext");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(ext, { recursive: true });
  return { base, root, stateDir, ext, dbPath: join(base, "runs.db") };
}

function loopManifest(prompt = "inspect the attachments"): GraphManifestSpec {
  return {
    id: "cli-attach-loop",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    nodes: [
      {
        id: "loop-1",
        kind: "loop",
        declaredEffectClass: "read",
        maxIterations: 4,
        terminationCondition: { op: "eq", path: "done", value: true },
        prompt,
      },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

async function withEnv(overrides: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(overrides)) {
    saved[k] = process.env[k];
    if (overrides[k] === undefined) delete process.env[k];
    else process.env[k] = overrides[k];
  }
  try {
    await fn();
  } finally {
    for (const k of Object.keys(overrides)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

describe("CLI run --attach", () => {
  test("rejects refused paths with exit 2 and creates no run row", async () => {
    const { base, root, stateDir, ext, dbPath } = makeEnv("refuse");
    const manifestPath = join(base, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify(loopManifest()), "utf8");
    writeFileSync(join(ext, "outside.txt"), "outside", "utf8");
    writeFileSync(join(root, ".env"), "LOCAL=1\n", "utf8");
    writeFileSync(join(root, "good.txt"), "hello", "utf8");

    for (const badPath of [join(ext, "outside.txt"), ".env", "missing.png"]) {
      const expected = loadAttachment(badPath, { projectRoot: root, stateDir });
      if (expected.ok) throw new Error(`expected refusal for ${badPath}`);
      const res = await runCli([
        "run",
        manifestPath,
        "--run-id",
        "should-not-exist",
        "--attach",
        "good.txt",
        "--attach",
        badPath,
        "--db",
        dbPath,
        "--state-dir",
        stateDir,
        "--project-root",
        root,
      ]);
      expect(res.exitCode).toBe(2);
      expect(res.output).toBe(expected.reason);
      const db = openLog(dbPath);
      const count = (db.query("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n;
      expect(count).toBe(0);
      db.close();
    }
  });

  test("repeatable --attach works end-to-end with audit and replay", async () => {
    const { base, root, stateDir, ext, dbPath } = makeEnv("e2e");
    writeFileSync(join(root, "pic.png"), PNG_BYTES);
    writeFileSync(join(ext, "notes.md"), "from allowed root", "utf8");
    const manifestPath = join(base, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify(loopManifest("check CLI attachments")), "utf8");

    const receivedBodies: Record<string, unknown>[] = [];
    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        receivedBodies.push((await req.json()) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            id: "resp-1",
            choices: [{ message: { role: "assistant", content: "cli done" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 4 },
          }),
          { headers: { "content-type": "application/json" } },
        );
      },
    });

    try {
      const cfgPath = join(base, "config.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({
          providers: {
            "opencode-go": {
              baseUrl: `http://127.0.0.1:${srv.port}`,
              apiKey: "test-key",
              model: "vision-model",
              imageInput: true,
            },
          },
        }),
        "utf8",
      );

      await withEnv(
        {
          [USER_CONFIG_ENV]: cfgPath,
          OPENCODE_GO_API_KEY: undefined,
          OPENCODE_GO_BASE_URL: undefined,
          OPENCODE_GO_API_BASE: undefined,
          HARNESS_DISABLE_PRICE_FETCH: "1",
        },
        async () => {
          const runRes = await runCli([
            "run",
            manifestPath,
            "--run-id",
            "cli-attach-run",
            "--attach",
            "pic.png",
            "--attach",
            join(ext, "notes.md"),
            "--allowed-roots",
            ext,
            "--db",
            dbPath,
            "--state-dir",
            stateDir,
            "--project-root",
            root,
          ]);
          expect(runRes.exitCode).toBe(0);
          expect(receivedBodies).toHaveLength(1);
          const msgs = receivedBodies[0]!.messages as Record<string, unknown>[];
          expect(msgs.slice(1)).toEqual([
            { role: "user", content: "check CLI attachments" },
            {
              role: "user",
              content: [
                { type: "text", text: "Attached image: pic.png" },
                { type: "image_url", image_url: { url: `data:image/png;base64,${PNG_BYTES.toString("base64")}` } },
              ],
            },
            { role: "user", content: "Attached file notes.md (text/markdown):\nfrom allowed root" },
          ]);

          const auditRes = await runCli(["audit", "cli-attach-run", "--db", dbPath, "--state-dir", stateDir]);
          expect(auditRes.exitCode).toBe(0);
          expect((auditRes.output as { ok: boolean }).ok).toBe(true);

          const replayRes = await runCli(["replay", "cli-attach-run", "--db", dbPath, "--state-dir", stateDir]);
          expect(replayRes.exitCode).toBe(0);
          expect((replayRes.output as { status: string }).status).toBe("succeeded");
        },
      );
    } finally {
      srv.stop(true);
    }
  });
});
