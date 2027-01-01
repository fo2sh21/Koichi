import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { connectLocal } from "../src/client/index.ts";
import { trustFolder } from "../src/config/folder-trust.ts";
import { readHookConfig } from "../src/config/hooks.ts";
import { openLog } from "../src/core/event-log.ts";
import { userConfigPathForState } from "../src/core/user-config-path.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import type { Scope } from "../src/protocol/common.ts";
import { stubTurn, type StubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest, Provider, StreamEvent } from "../src/providers/types.ts";
import { hookOutsideItemsForProject } from "../src/runtime/hooks-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const INFO = { name: "test", version: "0", kind: "human" } as const;
const humanAdmin = {
  clientId: "h1",
  name: "owner",
  kind: "human" as const,
  scopes: ["admin", "approve"] as Scope[],
  projects: [] as string[],
};
const dirs: string[] = [];

function makeDirs() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-fw-readset-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  trustFolder(stateDir, projectRoot);
  return { stateDir, projectRoot };
}

function writeAndApproveJanitor(stateDir: string, projectRoot: string) {
  const cfgPath = userConfigPathForState(stateDir);
  mkdirSync(dirname(cfgPath), { recursive: true });
  const scriptPath = join(stateDir, "fmt-edit.mjs");
  writeFileSync(
    scriptPath,
    `
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
let s = ""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => {
  const ev = JSON.parse(s);
  for (const f of ev.files) {
    const p = join(ev.project, f);
    const t = readFileSync(p, "utf8");
    if (!t.endsWith("//fmt\\n")) writeFileSync(p, t + "//fmt\\n", "utf8");
  }
});`,
    "utf8",
  );
  writeFileSync(
    cfgPath,
    JSON.stringify({
      hooks: {
        "fmt-edit": {
          job: "janitor",
          on: ["edit"],
          command: process.execPath,
          args: [scriptPath],
        },
      },
    }),
    "utf8",
  );
  const approvals = new OutsideApprovals(stateDir);
  const cfg = readHookConfig({ projectRoot, stateDir })!;
  for (const h of cfg.hooks) approvals.approve(h.item, inspectItem(h.item, { projectRoot }), humanAdmin);
}

function scriptProvider(steps: Array<(req: CompiledRequest, signal: AbortSignal) => StubTurn | Promise<StubTurn>>): Provider {
  let i = 0;
  return {
    id: "stub",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    async *send(req: CompiledRequest, signal: AbortSignal): AsyncIterable<StreamEvent> {
      const step = steps[i++];
      const events = step ? await step(req, signal) : stubTurn({ text: "done" });
      for (const e of events) {
        if (signal.aborted) {
          yield { type: "error", kind: "aborted", message: "aborted", fallbackEligible: false, attempts: 1 };
          return;
        }
        yield e;
      }
    },
  };
}

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = fn();
    if (val) return val;
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("files.write + edit janitor read-set invalidation", () => {
  test("refuses edit on a later turn until the file is read again", async () => {
    const { stateDir, projectRoot } = makeDirs();
    const aPath = join(projectRoot, "a.txt");
    writeFileSync(aPath, "v1\n", "utf8");
    writeAndApproveJanitor(stateDir, projectRoot);

    const db = openLog(join(stateDir, "harness.db"));
    const provider = scriptProvider([
      () => stubTurn({ calls: [{ id: "r1", name: "read_file", args: { path: "a.txt" } }] }),
      () => stubTurn({ text: "read it" }),
      () => stubTurn({ calls: [{ id: "e1", name: "edit_file", args: { path: "a.txt", old_string: "v2", new_string: "v3" } }] }),
      () => stubTurn({ calls: [{ id: "r2", name: "read_file", args: { path: "a.txt" } }] }),
      () => stubTurn({ calls: [{ id: "e2", name: "edit_file", args: { path: "a.txt", old_string: "v2", new_string: "v3" } }] }),
      () => stubTurn({ text: "turn 2 done" }),
    ]);

    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      providerFactory: () => provider,
      outsideItems: (root) => hookOutsideItemsForProject(stateDir, root),
    });

    try {
      const client = await connectLocal({ stateDir }, INFO);
      try {
        const { session } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
          projectRoot,
          mode: "build",
        });
        const sid = session.sessionId;
        await client.request("prompt", { sessionId: sid, text: "read a" });
        await waitFor(() => db.query("SELECT id FROM events WHERE run_id = ? AND kind = 'session.turn_ended'").all(sid).length >= 1);

        await client.request("files.read", { sessionId: sid, path: "a.txt" });
        await client.request("files.write", { sessionId: sid, path: "a.txt", content: "v2\n" });
        expect(readFileSync(aPath, "utf8")).toBe("v2\n//fmt\n");

        await client.request("prompt", { sessionId: sid, text: "edit a" });
        await waitFor(() => db.query("SELECT id FROM events WHERE run_id = ? AND kind = 'session.turn_ended'").all(sid).length >= 3);

        const toolResults = db
          .query("SELECT payload FROM events WHERE kind = 'tool.result' AND payload LIKE '%edit_file%' ORDER BY id ASC")
          .all() as { payload: string }[];
        const denied = db
          .query("SELECT payload FROM events WHERE kind = 'tool.denied' AND payload LIKE '%edit_file%' ORDER BY id ASC")
          .all() as { payload: string }[];

        const firstEditRefused =
          denied.length > 0 ||
          (toolResults.length > 0 && JSON.parse(toolResults[0]!.payload).ok === false);
        expect(firstEditRefused).toBe(true);
        const refusalText =
          denied.length > 0
            ? String(JSON.parse(denied[0]!.payload).reason ?? "")
            : String(JSON.parse(toolResults[0]!.payload).error ?? JSON.parse(toolResults[0]!.payload).output?.error ?? "");
        expect(refusalText.toLowerCase()).toMatch(/changed|re-read|read .* again|read.*first/);
        expect(readFileSync(aPath, "utf8")).toBe("v3\n//fmt\n");
      } finally {
        client.close();
      }
    } finally {
      await daemon.close();
      db.close();
    }
  }, 15_000);
});
