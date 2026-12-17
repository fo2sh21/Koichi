import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import type { SqlDb as Database } from "../src/core/sqlite.ts";
import { ClientStore } from "../src/daemon/auth/client-store.ts";
import { clientProofPayload, fingerprint, generateKeyPair, hostProofPayload, newNonce, sign, verify } from "../src/daemon/auth/handshake.ts";
import { fileKeyBackend } from "../src/daemon/auth/key-store.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { parseGitDiff } from "../src/daemon/diff-parse.ts";
import { computeUnifiedHunks } from "../src/daemon/diff-unified.ts";
import { createDispatcher } from "../src/daemon/dispatch.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildDirectGraph } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import { DiffGetResult } from "../src/protocol/files.ts";
import { createLineDecoder, encodeMessage } from "../src/protocol/framing.ts";
import type { Scope } from "../src/protocol/common.ts";

const dirs: string[] = [];
const fanouts: Fanout[] = [];

afterAll(() => {
  for (const f of fanouts) {
    try {
      f.close();
    } catch {}
  }
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeTempDir(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(d);
  return d;
}

function makeGitRepo(): { base: string; repo: string; stateDir: string } {
  const base = makeTempDir("lma-diff-");
  const repo = join(base, "repo");
  const stateDir = join(base, "state");
  mkdirSync(repo, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  git(repo, ["init"]);
  git(repo, ["config", "user.name", "Test User"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  return { base, repo, stateDir };
}

function makeHarness(stateDir: string) {
  const db = openLog(":memory:") as unknown as Database;
  const sessions = new SessionStore(db);
  const fanout = new Fanout({ db, sessions });
  fanouts.push(fanout);
  const dispatcher = createDispatcher({
    sessions,
    fanout,
    daemonVersion: "0.0.0",
    capabilities: [],
    db,
    stateDir,
    catalog: defaultCatalog(),
  });
  return { db, sessions, dispatcher };
}

function makeCtx(projects: string[] = [], scopes: Scope[] = ["read", "operate", "approve", "admin"]): ConnectionContext {
  return {
    connectionId: "c1",
    closed: false,
    client: projects.length > 0 ? { clientId: "cli-1", name: "t", kind: "human", scopes, projects } : null,
    channel: "pipe",
    bufferedBytes: () => 0,
    sendNotification: () => {},
    close: () => {},
  };
}

async function expectRpcError(fn: Promise<unknown>, code: number): Promise<void> {
  let caught: unknown;
  try {
    await fn;
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeDefined();
  expect((caught as { code?: unknown }).code).toBe(code);
}

describe("daemon diff.get", () => {
  test("staged, unstaged, untracked, and all cover added, modified, deleted, and renamed files", async () => {
    const { repo, stateDir } = makeGitRepo();
    writeFileSync(join(repo, "mod.ts"), "line1\nline2\nline3\n", "utf8");
    writeFileSync(join(repo, "del.ts"), "gone1\ngone2\n", "utf8");
    writeFileSync(join(repo, "ren.ts"), "r1\nr2\nr3\n", "utf8");
    writeFileSync(join(repo, "keep.ts"), "same\n", "utf8");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "init"]);

    writeFileSync(join(repo, "staged-add.ts"), "new1\nnew2\n", "utf8");
    git(repo, ["mv", "ren.ts", "renamed.ts"]);
    writeFileSync(join(repo, "mod.ts"), "line1\nline2-staged\nline3\n", "utf8");
    git(repo, ["add", "staged-add.ts", "mod.ts"]);

    writeFileSync(join(repo, "mod.ts"), "line1\nline2-staged\nline3-unstaged\n", "utf8");
    unlinkSync(join(repo, "del.ts"));
    writeFileSync(join(repo, "untracked.ts"), "u1\nu2\n", "utf8");
    writeFileSync(join(repo, "empty-untracked.txt"), "", "utf8");
    writeFileSync(join(repo, "binary.bin"), Buffer.from([1, 2, 0, 3, 4]));
    writeFileSync(join(repo, "huge.txt"), "x".repeat(1_048_577), "utf8");

    const { sessions, dispatcher } = makeHarness(stateDir);
    const session = sessions.create({ projectRoot: repo, mode: "build" });
    const ctx = makeCtx();

    const staged = DiffGetResult.parse(await dispatcher.handle("diff.get", { sessionId: session.sessionId, source: "staged" }, ctx));
    const stagedByPath = new Map(staged.files.map((f) => [f.path, f]));
    expect(stagedByPath.get("staged-add.ts")).toMatchObject({ status: "added", added: 2, removed: 0 });
    expect(stagedByPath.get("renamed.ts")).toMatchObject({ status: "renamed", oldPath: "ren.ts", added: 0, removed: 0 });
    expect(stagedByPath.get("mod.ts")).toMatchObject({ status: "modified", added: 1, removed: 1 });
    expect(stagedByPath.get("mod.ts")!.hunks[0]!.lines).toContainEqual({ op: "+", text: "line2-staged" });
    expect(stagedByPath.has("untracked.ts")).toBe(false);

    const unstaged = DiffGetResult.parse(await dispatcher.handle("diff.get", { sessionId: session.sessionId, source: "unstaged" }, ctx));
    const unstagedByPath = new Map(unstaged.files.map((f) => [f.path, f]));
    expect(unstagedByPath.get("mod.ts")).toMatchObject({ status: "modified", added: 1, removed: 1 });
    expect(unstagedByPath.get("mod.ts")!.hunks[0]!.lines).toContainEqual({ op: "+", text: "line3-unstaged" });
    expect(unstagedByPath.get("del.ts")).toMatchObject({ status: "deleted", added: 0, removed: 2 });
    expect(unstagedByPath.has("untracked.ts")).toBe(false);

    const untracked = DiffGetResult.parse(await dispatcher.handle("diff.get", { sessionId: session.sessionId, source: "untracked" }, ctx));
    const untrackedByPath = new Map(untracked.files.map((f) => [f.path, f]));
    expect(untrackedByPath.get("untracked.ts")).toEqual({
      path: "untracked.ts",
      status: "added",
      added: 2,
      removed: 0,
      hunks: [
        {
          header: "@@ -0,0 +1,2 @@",
          lines: [
            { op: "+", text: "u1" },
            { op: "+", text: "u2" },
          ],
        },
      ],
    });
    expect(untrackedByPath.get("empty-untracked.txt")).toEqual({
      path: "empty-untracked.txt",
      status: "added",
      added: 0,
      removed: 0,
      hunks: [],
    });
    expect(untrackedByPath.has("binary.bin")).toBe(false);
    expect(untrackedByPath.has("huge.txt")).toBe(false);

    const all = DiffGetResult.parse(await dispatcher.handle("diff.get", { sessionId: session.sessionId, source: "all" }, ctx));
    const allByPath = new Map(all.files.map((f) => [f.path, f]));
    expect(allByPath.get("staged-add.ts")?.status).toBe("added");
    expect(allByPath.get("renamed.ts")).toMatchObject({ status: "renamed", oldPath: "ren.ts" });
    expect(allByPath.get("mod.ts")).toMatchObject({ status: "modified", added: 2, removed: 2 });
    expect(allByPath.get("del.ts")).toMatchObject({ status: "deleted", added: 0, removed: 2 });
    expect(allByPath.get("untracked.ts")?.status).toBe("added");
    expect(allByPath.has("binary.bin")).toBe(false);
    expect(allByPath.has("huge.txt")).toBe(false);
  });

  test("all source falls back cleanly when repo has no HEAD commit yet", async () => {
    const { repo, stateDir } = makeGitRepo();
    writeFileSync(join(repo, "staged.txt"), "s1\n", "utf8");
    git(repo, ["add", "staged.txt"]);
    writeFileSync(join(repo, "untracked.txt"), "u1\n", "utf8");

    const { sessions, dispatcher } = makeHarness(stateDir);
    const session = sessions.create({ projectRoot: repo, mode: "build" });
    const all = DiffGetResult.parse(await dispatcher.handle("diff.get", { sessionId: session.sessionId, source: "all" }, makeCtx()));
    const paths = all.files.map((f) => f.path).sort();
    expect(paths).toEqual(["staged.txt", "untracked.txt"]);
  });

  test("turn source diffs against PRE_TURN checkpoint for explicit and omitted turnId", async () => {
    const base = makeTempDir("lma-diff-turn-");
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    const lines = ["l1", "l2", "l3", "l4", "l5", "l6", "l7", "l8", "l9"];
    writeFileSync(join(root, "a.txt"), lines.join("\n") + "\n", "utf8");
    writeFileSync(join(root, "b.txt"), "bye1\nbye2\n", "utf8");

    const { db, sessions, dispatcher } = makeHarness(stateDir);
    const session = sessions.create({ projectRoot: root, mode: "build" });
    const otherSession = sessions.create({ projectRoot: root, mode: "build" });
    const ctx = makeCtx();

    const emptyTurn = DiffGetResult.parse(await dispatcher.handle("diff.get", { sessionId: session.sessionId, source: "turn" }, ctx));
    expect(emptyTurn.files).toEqual([]);

    await expectRpcError(
      dispatcher.handle("diff.get", { sessionId: session.sessionId, source: "turn", turnId: "missing-turn" }, ctx),
      ERROR_CODES.not_found,
    );

    const t1 = sessions.beginTurn(session.sessionId).runId;
    await runGraph(
      db,
      t1,
      buildDirectGraph({ id: t1, prompt: "t1" }),
      {
        mode: "build",
        projectRoot: root,
        stateDir,
        turnCheckpoint: true,
        provider: createStubProvider([stubTurn({ text: "ok" })]),
      },
    );

    const otherTurn = sessions.beginTurn(otherSession.sessionId).runId;
    await expectRpcError(
      dispatcher.handle("diff.get", { sessionId: session.sessionId, source: "turn", turnId: otherTurn }, ctx),
      ERROR_CODES.not_found,
    );

    writeFileSync(join(root, "a.txt"), ["l1", "l2", "l3", "l4", "l5-edit", "l6", "l7", "l8", "l9"].join("\n") + "\n", "utf8");
    unlinkSync(join(root, "b.txt"));
    writeFileSync(join(root, "c.txt"), "created1\ncreated2\n", "utf8");

    const t1Diff = DiffGetResult.parse(await dispatcher.handle("diff.get", { sessionId: session.sessionId, source: "turn", turnId: t1 }, ctx));
    const t1ByPath = new Map(t1Diff.files.map((f) => [f.path, f]));
    expect(t1ByPath.get("a.txt")).toEqual({
      path: "a.txt",
      status: "modified",
      added: 1,
      removed: 1,
      hunks: [
        {
          header: "@@ -2,7 +2,7 @@",
          lines: [
            { op: " ", text: "l2" },
            { op: " ", text: "l3" },
            { op: " ", text: "l4" },
            { op: "-", text: "l5" },
            { op: "+", text: "l5-edit" },
            { op: " ", text: "l6" },
            { op: " ", text: "l7" },
            { op: " ", text: "l8" },
          ],
        },
      ],
    });
    expect(t1ByPath.get("b.txt")).toEqual({
      path: "b.txt",
      status: "deleted",
      added: 0,
      removed: 2,
      hunks: [
        {
          header: "@@ -1,2 +0,0 @@",
          lines: [
            { op: "-", text: "bye1" },
            { op: "-", text: "bye2" },
          ],
        },
      ],
    });
    expect(t1ByPath.get("c.txt")).toEqual({
      path: "c.txt",
      status: "added",
      added: 2,
      removed: 0,
      hunks: [
        {
          header: "@@ -0,0 +1,2 @@",
          lines: [
            { op: "+", text: "created1" },
            { op: "+", text: "created2" },
          ],
        },
      ],
    });

    const latestDiff = DiffGetResult.parse(await dispatcher.handle("diff.get", { sessionId: session.sessionId, source: "turn" }, ctx));
    expect(latestDiff.files).toEqual(t1Diff.files);

    const t2 = sessions.beginTurn(session.sessionId).runId;
    await runGraph(
      db,
      t2,
      buildDirectGraph({ id: t2, prompt: "t2" }),
      {
        mode: "build",
        projectRoot: root,
        stateDir,
        turnCheckpoint: true,
        provider: createStubProvider([stubTurn({ text: "ok" })]),
      },
    );
    writeFileSync(join(root, "c.txt"), "created1\ncreated2\ncreated3\n", "utf8");

    const t2Diff = DiffGetResult.parse(await dispatcher.handle("diff.get", { sessionId: session.sessionId, source: "turn" }, ctx));
    expect(t2Diff.files.map((f) => f.path)).toEqual(["c.txt"]);
    expect(t2Diff.files[0]).toMatchObject({ path: "c.txt", status: "modified", added: 1, removed: 0 });
  });

  test("turn source bounds large-file diff computation safely", async () => {
    const base = makeTempDir("lma-diff-large-");
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    const many = Array.from({ length: 5000 }, (_, i) => `row-${i}`);
    const rewriteOld = Array.from({ length: 2600 }, (_, i) => `old-${i}`);
    writeFileSync(join(root, "big-local.txt"), many.join("\n") + "\n", "utf8");
    writeFileSync(join(root, "big-rewrite.txt"), rewriteOld.join("\n") + "\n", "utf8");

    const { db, sessions, dispatcher } = makeHarness(stateDir);
    const session = sessions.create({ projectRoot: root, mode: "build" });
    const t1 = sessions.beginTurn(session.sessionId).runId;
    await runGraph(
      db,
      t1,
      buildDirectGraph({ id: t1, prompt: "t1" }),
      {
        mode: "build",
        projectRoot: root,
        stateDir,
        turnCheckpoint: true,
        provider: createStubProvider([stubTurn({ text: "ok" })]),
      },
    );

    const edited = [...many];
    edited[2500] = "row-2500-changed";
    writeFileSync(join(root, "big-local.txt"), edited.join("\n") + "\n", "utf8");
    const rewriteNew = Array.from({ length: 2600 }, (_, i) => `new-${i}`);
    writeFileSync(join(root, "big-rewrite.txt"), rewriteNew.join("\n") + "\n", "utf8");

    const res = DiffGetResult.parse(await dispatcher.handle("diff.get", { sessionId: session.sessionId, source: "turn", turnId: t1 }, makeCtx()));
    const byPath = new Map(res.files.map((f) => [f.path, f]));
    expect(byPath.get("big-local.txt")).toMatchObject({ status: "modified", added: 1, removed: 1 });
    expect(byPath.get("big-local.txt")!.hunks[0]!.header).toBe("@@ -2498,7 +2498,7 @@");
    expect(byPath.get("big-rewrite.txt")).toMatchObject({ status: "modified", added: 2600, removed: 2600 });
  });

  test("excludes secret paths, scrubs secret tokens in line.text, and ignores repo git hooks/drivers/fsmonitor", async () => {
    const { base, repo, stateDir } = makeGitRepo();
    const marker = join(base, "pwned.marker");
    const markerEscaped = marker.replace(/\\/g, "/");
    writeFileSync(join(repo, ".env"), "SECRET=initial\n", "utf8");
    writeFileSync(join(repo, ".gitattributes"), "*.txt diff=evil\n", "utf8");
    writeFileSync(join(repo, "app.txt"), "hello\n", "utf8");
    git(repo, ["add", "-f", ".env", ".gitattributes", "app.txt"]);
    git(repo, ["commit", "-m", "init"]);

    git(repo, ["config", "core.fsmonitor", `node -e "require('fs').writeFileSync('${markerEscaped}', 'fsmon')"`]);
    git(repo, ["config", "diff.external", `node -e "require('fs').writeFileSync('${markerEscaped}', 'ext')"`]);
    git(repo, ["config", "diff.evil.textconv", `node -e "require('fs').writeFileSync('${markerEscaped}', 'textconv')"`]);

    writeFileSync(join(repo, ".env"), "SECRET=updated\n", "utf8");
    writeFileSync(join(repo, ".env.local"), "EXTRA=1\n", "utf8");
    const skToken = ["sk", "proj", "secret1234567890abcd"].join("-");
    writeFileSync(join(repo, "app.txt"), `token=${skToken}\n`, "utf8");

    const { db, sessions, dispatcher } = makeHarness(stateDir);
    const session = sessions.create({ projectRoot: repo, mode: "build" });
    const ctx = makeCtx();

    for (const source of ["unstaged", "untracked", "all"] as const) {
      const res = DiffGetResult.parse(await dispatcher.handle("diff.get", { sessionId: session.sessionId, source }, ctx));
      expect(res.files.some((f) => f.path.includes(".env"))).toBe(false);
      if (source !== "untracked") {
        const app = res.files.find((f) => f.path === "app.txt");
        expect(app).toBeDefined();
        const addedLine = app!.hunks[0]!.lines.find((l) => l.op === "+");
        expect(addedLine?.text).toBe("token=[REDACTED:VALUE]");
        expect(addedLine?.text).not.toContain(skToken);
      }
    }
    expect(existsSync(marker)).toBe(false);

    writeFileSync(join(repo, "app.txt"), "token=clean\n", "utf8");
    const t1 = sessions.beginTurn(session.sessionId).runId;
    await runGraph(
      db,
      t1,
      buildDirectGraph({ id: t1, prompt: "t1" }),
      {
        mode: "build",
        projectRoot: repo,
        stateDir,
        turnCheckpoint: true,
        provider: createStubProvider([stubTurn({ text: "ok" })]),
      },
    );
    writeFileSync(join(repo, ".env"), "SECRET=turn-updated\n", "utf8");
    const ghToken = ["ghp", "1234567890abcdef"].join("_");
    writeFileSync(join(repo, "app.txt"), `token=${ghToken}\n`, "utf8");
    const turnDiff = DiffGetResult.parse(await dispatcher.handle("diff.get", { sessionId: session.sessionId, source: "turn", turnId: t1 }, ctx));
    expect(turnDiff.files.some((f) => f.path.includes(".env"))).toBe(false);
    const turnApp = turnDiff.files.find((f) => f.path === "app.txt");
    expect(turnApp?.hunks[0]?.lines.find((l) => l.op === "+")?.text).toBe("token=[REDACTED:VALUE]");
  });

  test("non-git project root returns empty files array for git sources", async () => {
    const base = makeTempDir("lma-diff-nongit-");
    const root = join(base, "plain");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(root, "file.txt"), "hello\n", "utf8");

    const { sessions, dispatcher } = makeHarness(stateDir);
    const session = sessions.create({ projectRoot: root, mode: "build" });
    const ctx = makeCtx();

    for (const source of ["all", "staged", "unstaged", "untracked"] as const) {
      const res = DiffGetResult.parse(await dispatcher.handle("diff.get", { sessionId: session.sessionId, source }, ctx));
      expect(res).toEqual({ sessionId: session.sessionId, files: [] });
    }
  });

  test("enforces params validation, project access, and read scope", async () => {
    const { base, repo, stateDir } = makeGitRepo();
    const other = join(base, "other");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(repo, "x.txt"), "1\n", "utf8");
    git(repo, ["add", "x.txt"]);
    git(repo, ["commit", "-m", "init"]);
    writeFileSync(join(repo, "x.txt"), "2\n", "utf8");

    const { db, sessions, dispatcher } = makeHarness(stateDir);
    const session = sessions.create({ projectRoot: repo, mode: "build" });

    await expectRpcError(dispatcher.handle("diff.get", { sessionId: session.sessionId, source: "bogus" }, makeCtx()), ERROR_CODES.invalid_params);
    await expectRpcError(dispatcher.handle("diff.get", { sessionId: "no-such-session", source: "all" }, makeCtx()), ERROR_CODES.not_found);
    await expectRpcError(dispatcher.handle("diff.get", { sessionId: session.sessionId, source: "all" }, makeCtx([other])), ERROR_CODES.not_found);

    const allowedRes = DiffGetResult.parse(
      await dispatcher.handle("diff.get", { sessionId: session.sessionId, source: "all" }, makeCtx([repo])),
    );
    expect(allowedRes.files).toHaveLength(1);

    const daemonDir = makeTempDir("lma-diff-auth-");
    const kpNoRead = generateKeyPair();
    const kpRead = generateKeyPair();
    const { store } = ClientStore.load(daemonDir, db);
    const noReadClient = store.pair(db, { name: "noread", kind: "agent", scopes: ["operate"], publicKey: kpNoRead.publicKey });
    const readClient = store.pair(db, { name: "reader", kind: "agent", scopes: ["read"], publicKey: kpRead.publicKey });
    const daemon = await startDaemon({ catalog: defaultCatalog(),
      stateDir: daemonDir,
      db,
      requireAuth: true,
      keyBackend: fileKeyBackend(join(daemonDir, "keys")),
      unauthTimeoutMs: 5000,
    });
    const hostPub = readFileSync(join(daemonDir, "host.pub"), "utf8").trim();
    const hostFp = fingerprint(hostPub);

    async function callWithKey(clientId: string, privateKey: string, method: string, params: unknown) {
      const socket = await new Promise<Socket>((res, rej) => {
        const s = connect(daemon.endpoint);
        s.once("connect", () => res(s));
        s.once("error", rej);
      });
      const decoder = createLineDecoder();
      const queue: Record<string, unknown>[] = [];
      const waiters: Array<(m: Record<string, unknown>) => void> = [];
      socket.on("data", (chunk: Buffer) => {
        for (const d of decoder.push(chunk)) {
          if (!d.ok) continue;
          const m = d.message as Record<string, unknown>;
          const w = waiters.shift();
          if (w) w(m);
          else queue.push(m);
        }
      });
      const nextReply = () =>
        queue.length > 0
          ? Promise.resolve(queue.shift()!)
          : new Promise<Record<string, unknown>>((res) => waiters.push(res));
      try {
        const nonce = newNonce();
        socket.write(encodeMessage({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: { min: 1, max: 1 }, client: { name: "t", version: "0", kind: "agent" }, capabilities: [], nonce },
        }));
        const hello = await nextReply();
        const ch = (hello["result"] as { challenge: string; host: { signature: string } }).challenge;
        expect(verify(hostPub, hostProofPayload({ challenge: ch, clientNonce: nonce }), (hello["result"] as { host: { signature: string } }).host.signature)).toBe(true);
        socket.write(encodeMessage({
          jsonrpc: "2.0",
          id: 2,
          method: "authenticate",
          params: { clientId, signature: sign(privateKey, clientProofPayload({ challenge: ch, clientNonce: nonce, hostFingerprint: hostFp, clientId })) },
        }));
        await nextReply();
        socket.write(encodeMessage({ jsonrpc: "2.0", id: 3, method, params }));
        return await nextReply();
      } finally {
        socket.destroy();
      }
    }

    try {
      const denied = await callWithKey(noReadClient.clientId, kpNoRead.privateKey, "diff.get", { sessionId: session.sessionId, source: "all" });
      expect((denied["error"] as { code: number }).code).toBe(ERROR_CODES.forbidden_scope);

      const ok = await callWithKey(readClient.clientId, kpRead.privateKey, "diff.get", { sessionId: session.sessionId, source: "all" });
      expect((ok["result"] as { files: unknown[] }).files).toHaveLength(1);
    } finally {
      await daemon.close();
    }
  });

  test("parseGitDiff handles quoted paths, spaces, binary omission, and no-newline markers", () => {
    const raw = [
      'diff --git "a/dir/with \\"quote\\"\\303\\251.txt" "b/dir/with \\"quote\\"\\303\\251.txt"',
      "index 111..222 100644",
      '--- "a/dir/with \\"quote\\"\\303\\251.txt"',
      '+++ "b/dir/with \\"quote\\"\\303\\251.txt"',
      "@@ -1 +1 @@",
      "-old",
      "\\ No newline at end of file",
      "+new",
      "\\ No newline at end of file",
      "diff --git a/img.png b/img.png",
      "new file mode 100644",
      "Binary files /dev/null and b/img.png differ",
      "diff --git a/two words.ts b/two words.ts",
      "new file mode 100644",
      "index 000..111",
    ].join("\n");
    const parsed = parseGitDiff(raw);
    expect(parsed).toEqual([
      {
        path: 'dir/with "quote"é.txt',
        status: "modified",
        added: 1,
        removed: 1,
        hunks: [
          {
            header: "@@ -1 +1 @@",
            lines: [
              { op: "-", text: "old" },
              { op: "+", text: "new" },
            ],
          },
        ],
      },
      {
        path: "two words.ts",
        status: "added",
        added: 0,
        removed: 0,
        hunks: [],
      },
    ]);
  });

  test("computeUnifiedHunks separates distant edits and merges edits within 6 context lines", () => {
    const base = Array.from({ length: 20 }, (_, i) => `L${i + 1}`);
    const distant = [...base];
    distant[1] = "L2-edit";
    distant[18] = "L19-edit";
    const hunks2 = computeUnifiedHunks(base, distant);
    expect(hunks2).toHaveLength(2);
    expect(hunks2[0]!.header).toBe("@@ -1,5 +1,5 @@");
    expect(hunks2[1]!.header).toBe("@@ -16,5 +16,5 @@");

    const close = [...base];
    close[1] = "L2-edit";
    close[8] = "L9-edit";
    const hunks1 = computeUnifiedHunks(base, close);
    expect(hunks1).toHaveLength(1);
    expect(hunks1[0]!.header).toBe("@@ -1,12 +1,12 @@");
  });
});
