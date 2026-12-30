import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { connectLocal } from "../src/client/index.ts";
import { trustFolder } from "../src/config/folder-trust.ts";
import { readHookConfig } from "../src/config/hooks.ts";
import { openLog } from "../src/core/event-log.ts";
import { userConfigPathForState } from "../src/core/user-config-path.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { hasActiveSettleJanitor, waitProjectSettleJanitors, waitSessionSettling } from "../src/daemon/sessions/hook-turns.ts";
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
  scopes: ["admin"] as Scope[],
  projects: [] as string[],
};
const dirs: string[] = [];

function makeDirs() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-hooks-rewind-wait-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  trustFolder(stateDir, projectRoot);
  return { stateDir, projectRoot };
}

function writeAndApproveJanitor(stateDir: string, projectRoot: string, scriptBody: string) {
  const cfgPath = userConfigPathForState(stateDir);
  mkdirSync(dirname(cfgPath), { recursive: true });
  const scriptPath = join(stateDir, "settle.mjs");
  writeFileSync(scriptPath, scriptBody, "utf8");
  writeFileSync(
    cfgPath,
    JSON.stringify({
      hooks: {
        "settle-slow": {
          job: "janitor",
          on: ["settled"],
          command: process.execPath,
          args: [scriptPath],
          timeoutSeconds: 10,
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

type Listed = { checkpointId: string; label?: string | null };
async function listCheckpoints(client: Awaited<ReturnType<typeof connectLocal>>, sessionId: string): Promise<Listed[]> {
  const res = await client.request<{ checkpoints: Listed[] }>("rewind.list", { sessionId });
  return res.checkpoints;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("same-project settle janitors block file-changing commands", () => {
  test("rewind.apply, /rewind, sessions.fork and files.write wait for another session's settle janitor", async () => {
    const { stateDir, projectRoot } = makeDirs();
    const target = join(projectRoot, "target.txt");
    writeFileSync(target, "initial\n", "utf8");
    const started = join(stateDir, "started");
    const release = join(stateDir, "release");
    const gate = join(stateDir, "gate");
    const order = join(stateDir, "order.log");

    writeAndApproveJanitor(
      stateDir,
      projectRoot,
      `
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
if (!existsSync(${JSON.stringify(gate)})) {
  appendFileSync(${JSON.stringify(order)}, "skip\\n");
  process.exit(0);
}
writeFileSync(${JSON.stringify(started)}, "1");
const deadline = Date.now() + 8000;
while (!existsSync(${JSON.stringify(release)}) && Date.now() < deadline) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
}
appendFileSync(${JSON.stringify(order)}, "janitor\\n");
`,
    );

    const db = openLog(":memory:");
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      pollMs: 10,
      providerFactory: () => scriptProvider([]),
      outsideItems: (root) => hookOutsideItemsForProject(stateDir, root),
    });
    const client = await connectLocal({ stateDir }, INFO);
    const lines = () => (existsSync(order) ? readFileSync(order, "utf8").trim().split(/\r?\n/).filter(Boolean) : []);
    const create = async () =>
      (await client.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot, mode: "build" })).session.sessionId;
    try {
      const a = await create();
      const b = await create();

      await client.request("prompt", { sessionId: b, text: "b-one" });
      await waitFor(() => lines().length === 1);
      await waitSessionSettling(daemon.sessions.get(b)!);
      const first = await listCheckpoints(client, b);
      const ckpt1 = first.find((c) => (c.label ?? "").includes("start"))?.checkpointId ?? first[0]!.checkpointId;

      writeFileSync(gate, "1");
      await client.request("prompt", { sessionId: a, text: "a-one" });
      await waitFor(() => existsSync(started));
      expect(hasActiveSettleJanitor(daemon.sessions.get(a)!)).toBe(true);

      let rewindSettled = false;
      const rewindP = client
        .request("rewind.apply", { sessionId: b, checkpointId: ckpt1, mode: "both" })
        .then((r) => ((rewindSettled = true), r));
      await new Promise((r) => setTimeout(r, 150));
      expect(rewindSettled).toBe(false);
      writeFileSync(release, "1");
      expect(await rewindP).toMatchObject({ sessionId: b, checkpointId: ckpt1 });
      expect(readFileSync(target, "utf8")).toBe("initial\n");
      expect(lines()).toEqual(["skip", "janitor"]);

      rmSync(gate, { force: true });
      const beforeSecond = new Set((await listCheckpoints(client, b)).map((c) => c.checkpointId));
      await client.request("prompt", { sessionId: b, text: "b-two" });
      await waitFor(() => lines().length === 3);
      await waitSessionSettling(daemon.sessions.get(b)!);
      const fresh = (await listCheckpoints(client, b)).filter((c) => !beforeSecond.has(c.checkpointId));
      const ckpt2 = fresh.find((c) => (c.label ?? "").includes("start"))?.checkpointId ?? fresh[0]!.checkpointId;

      writeFileSync(gate, "1");
      rmSync(started, { force: true });
      rmSync(release, { force: true });
      await client.request("prompt", { sessionId: a, text: "a-two" });
      await waitFor(() => existsSync(started));

      let slashSettled = false;
      const slashP = client.request("prompt", { sessionId: b, text: `/rewind ${ckpt2} both` }).then((r) => ((slashSettled = true), r));
      let helperSettled = false;
      const helperP = waitProjectSettleJanitors(daemon.sessions, projectRoot).then(() => {
        helperSettled = true;
      });
      await new Promise((r) => setTimeout(r, 150));
      expect(slashSettled).toBe(false);
      expect(helperSettled).toBe(false);
      writeFileSync(release, "1");
      expect(await slashP).toMatchObject({ disposition: "handled" });
      await helperP;
      expect(readFileSync(target, "utf8")).toBe("initial\n");
      expect(lines()).toEqual(["skip", "janitor", "skip", "janitor"]);

      rmSync(started, { force: true });
      rmSync(release, { force: true });
      await client.request("prompt", { sessionId: a, text: "a-three" });
      await waitFor(() => existsSync(started));

      let forkSettled = false;
      const forkP = client
        .request<{ session: { sessionId: string } }>("sessions.fork", { sessionId: b, checkpointId: ckpt2, mode: "both" })
        .then((r) => ((forkSettled = true), r));
      await new Promise((r) => setTimeout(r, 150));
      expect(forkSettled).toBe(false);
      writeFileSync(release, "1");
      expect((await forkP).session.sessionId).not.toBe(b);

      rmSync(started, { force: true });
      rmSync(release, { force: true });
      await client.request("prompt", { sessionId: a, text: "a-four" });
      await waitFor(() => existsSync(started));

      let writeSettled = false;
      const writeP = client
        .request<{ path: string }>("files.write", { sessionId: b, path: "written.txt", content: "from-client\n" })
        .then((r) => ((writeSettled = true), r));
      await new Promise((r) => setTimeout(r, 150));
      expect(writeSettled).toBe(false);
      writeFileSync(release, "1");
      expect((await writeP).path).toBe("written.txt");
      expect(readFileSync(join(projectRoot, "written.txt"), "utf8")).toBe("from-client\n");
      await waitSessionSettling(daemon.sessions.get(b)!);
    } finally {
      await client.close();
      await daemon.close();
      db.close();
    }
  });
});
