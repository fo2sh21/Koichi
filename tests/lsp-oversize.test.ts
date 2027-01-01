import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LspClient } from "../src/index/lsp/client.ts";
import {
  createLspManager,
  type LspFailedEvent,
  type LspLaunchSpec,
  type LspManager,
} from "../src/index/lsp/manager.ts";
import { serverRow } from "../src/index/lsp/registry.ts";

const FAKE_SERVER = resolve(import.meta.dir, "fixtures", "lsp", "fake-server.mjs");
const temps: string[] = [];
const managers: LspManager[] = [];

function makeTemp(): { root: string; state: string } {
  const base = mkdtempSync(join(tmpdir(), "koichi-lsp-oversize-"));
  temps.push(base);
  const root = join(base, "proj");
  const state = join(base, "state");
  for (const d of [root, state]) mkdirSync(d, { recursive: true });
  return { root, state };
}

function makeLaunch(stateDir: string): LspLaunchSpec {
  return {
    row: serverRow("tsgo")!,
    resolved: { ok: true, file: process.execPath, args: [FAKE_SERVER, "--mode=pull"], program: FAKE_SERVER },
    stateDir,
  };
}

function hugeText(): string {
  const line = "\x01".repeat(40) + "\n";
  return line.repeat(Math.floor(800_000 / line.length));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("timed out waiting for condition");
}

afterEach(async () => {
  while (managers.length > 0) await managers.pop()!.close();
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("files too large for one message", () => {
  test("client reports not sent and keeps its document state", async () => {
    const { root, state } = makeTemp();
    const fileA = join(root, "a.ts");
    const huge = hugeText();
    const client = new LspClient({
      file: process.execPath,
      args: [FAKE_SERVER, "--mode=pull"],
      projectRoot: root,
      stateDir: state,
    });
    try {
      await client.initialize();
      expect(client.didOpen(fileA, "typescript", huge)).toBe("not sent");
      expect(client.versionOf(fileA)).toBeUndefined();
      expect(client.isReady).toBe(true);

      expect(client.didOpen(fileA, "typescript", "const ok = 1;\n")).toBe("sent");
      expect(client.versionOf(fileA)).toBe(1);
      expect(client.didChange(fileA, huge)).toBe(0);
      expect(client.versionOf(fileA)).toBe(1);
      expect(client.isReady).toBe(true);
      expect(await client.diagnosticsFor(fileA, { timeoutMs: 1000 })).toEqual({ status: "ok", diagnostics: [] });

      expect(client.didChange(fileA, "const bad = 1; // BAD:boom\n")).toBe(2);
      const res = await client.diagnosticsFor(fileA, { timeoutMs: 1000 });
      expect(res.status).toBe("ok");
      if (res.status === "ok") expect(res.diagnostics.map((d) => d.message)).toEqual(["boom"]);
    } finally {
      await client.close();
    }
  });

  test("start-up sync and before skip an oversized file while the server stays ready", async () => {
    const { root, state } = makeTemp();
    const hugeFile = join(root, "huge.ts");
    const normalFile = join(root, "a.ts");
    writeFileSync(hugeFile, hugeText(), "utf8");
    writeFileSync(normalFile, "const a = 1;\n", "utf8");
    const events: LspFailedEvent[] = [];
    const mgr = createLspManager({ onEvent: (e) => events.push(e) });
    managers.push(mgr);
    const spec = makeLaunch(state);
    mgr.touch({ server: spec, root, abs: hugeFile });
    mgr.touch({ server: spec, root, abs: normalFile });
    await waitFor(() => mgr.status()[0]?.state === "ready" && mgr.status()[0]?.openDocs === 1);

    expect(await mgr.before({ root, abs: hugeFile })).toBeNull();
    expect(mgr.status()[0]?.state).toBe("ready");
    expect(mgr.status()[0]?.restarts).toBe(0);
    expect(mgr.status()[0]?.openDocs).toBe(1);
    expect(events).toEqual([]);

    const tok = await mgr.before({ root, abs: normalFile });
    expect(tok).not.toBeNull();
    writeFileSync(normalFile, "const a = 1; // BAD:boom\n", "utf8");
    const res = await mgr.after(tok, { abs: normalFile });
    expect(res?.shown.map((d) => d.message)).toEqual(["boom"]);
    expect(mgr.status()[0]?.state).toBe("ready");
  });

  test("an edit that makes a file too large shows nothing and drops it", async () => {
    const { root, state } = makeTemp();
    const fileA = join(root, "a.ts");
    writeFileSync(fileA, "const a = 1;\n", "utf8");
    const mgr = createLspManager();
    managers.push(mgr);
    mgr.touch({ server: makeLaunch(state), root, abs: fileA });
    await waitFor(() => mgr.status()[0]?.state === "ready" && mgr.status()[0]?.openDocs === 1);

    const tok = await mgr.before({ root, abs: fileA });
    expect(tok).not.toBeNull();
    writeFileSync(fileA, hugeText(), "utf8");
    expect(await mgr.after(tok, { abs: fileA })).toBeNull();
    expect(mgr.status()[0]?.state).toBe("ready");
    expect(mgr.status()[0]?.restarts).toBe(0);
    expect(mgr.status()[0]?.openDocs).toBe(0);

    writeFileSync(fileA, "const a = 1;\n", "utf8");
    const tok2 = await mgr.before({ root, abs: fileA });
    expect(tok2).not.toBeNull();
    writeFileSync(fileA, "const a = 2; // BAD:fresh\n", "utf8");
    const res = await mgr.after(tok2, { abs: fileA });
    expect(res?.shown.map((d) => d.message)).toEqual(["fresh"]);
  });
});
