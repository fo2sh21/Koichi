import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectLocal } from "../src/client/index.ts";
import { handshake, type Transport } from "../src/client/connection.ts";
import { openLog } from "../src/core/event-log.ts";
import { MAX_LIST_BYTES } from "../src/daemon/outside-methods.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import { DEFAULT_MAX_LINE_BYTES, encodeMessage } from "../src/protocol/framing.ts";
import { OutsideListResult } from "../src/protocol/outside.ts";
import { PROTOCOL_VERSION } from "../src/protocol/version.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

describe("large messages and large cards", () => {
  test("an incoming line that is too long fails pending requests with a clear error", async () => {
    let onData: ((chunk: Buffer) => void) | null = null;
    let destroyed = false;
    const transport: Transport = {
      send(line: string): void {
        const msg = JSON.parse(line) as { id?: number; method?: string };
        if (msg.method === "initialize") {
          onData?.(Buffer.from(encodeMessage({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: PROTOCOL_VERSION } })));
        }
      },
      onData(cb): void {
        onData = cb;
      },
      onClose(): void {},
      destroy(): void {
        destroyed = true;
      },
    };
    const client = await handshake(transport, { name: "test", version: "0", kind: "human" }, { allowUnidentifiedDaemon: true });
    const pending = client.request("outside.list", { projectRoot: "/not-used" });
    onData!(Buffer.alloc(DEFAULT_MAX_LINE_BYTES + 1, 120));
    const error = await pending.then(
      () => null,
      (e: unknown) => e,
    );
    expect(String((error as Error | null)?.message)).toContain("too large");
    expect(destroyed).toBe(true);
    await client.close();
  });

  test("a huge card is listed briefly and cannot be approved", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "outside-large-")));
    made.push(base);
    const stateDir = join(base, "state");
    const project = join(base, "proj");
    mkdirSync(stateDir);
    mkdirSync(project);
    writeFileSync(join(project, "s.js"), "1");
    const good = outsideItem("mcp-server", "good", { command: "node", args: ["./s.js"] }, { layer: "project", definedIn: "config.json", projectRoot: project });
    const huge = outsideItem("mcp-server", "huge", { command: "node", args: ["./s.js", "x".repeat(300 * 1024)] }, { layer: "project", definedIn: "config.json", projectRoot: project });
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, pollMs: 10, outsideItems: () => [good, huge] });
    const local = await connectLocal({ stateDir }, { name: "local", version: "0", kind: "human" });
    try {
      const listed = OutsideListResult.parse(await local.request("outside.list", { projectRoot: project }));
      const hugeItem = listed.items.find((item) => item.name === "huge")!;
      const goodItem = listed.items.find((item) => item.name === "good")!;
      expect(goodItem.state).toBe("new");
      expect(typeof goodItem.hash).toBe("string");
      expect(hugeItem.state).toBe("broken");
      expect(hugeItem.hash).toBeUndefined();
      expect(hugeItem.card.join("\n")).toContain("too large to show in full");
      expect(Buffer.byteLength(hugeItem.card.join("\n"), "utf8")).toBeLessThan(1000);
      const error = await local.request("outside.approve", { projectRoot: project, kind: "mcp-server", name: "huge", hash: "0".repeat(64) }).then(
        () => null,
        (e: unknown) => e,
      );
      expect((error as { code?: number } | null)?.code).toBe(ERROR_CODES.invalid_state);
      expect((error as Error).message).toContain("too large");
    } finally {
      await local.close();
      await daemon.close();
      db.close();
    }
  });

  test("a long list keeps user items first and refuses cards too long to list", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "outside-long-list-")));
    made.push(base);
    const stateDir = join(base, "state");
    const project = join(base, "proj");
    mkdirSync(stateDir);
    mkdirSync(project);
    writeFileSync(join(project, "s.js"), "1");
    const chunk = "x".repeat(80 * 1024);
    const bigItems = Array.from({ length: 8 }, (_, i) =>
      outsideItem("mcp-server", `big-${i}`, { command: "node", args: ["./s.js", chunk] }, { layer: "project", definedIn: "config.json", projectRoot: project }),
    );
    const userItem = outsideItem("mcp-server", "mine", { url: "https://example.com/mcp" }, { layer: "user", definedIn: "user-config.json" });
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, pollMs: 10, outsideItems: () => [...bigItems, userItem] });
    const local = await connectLocal({ stateDir }, { name: "local", version: "0", kind: "human" });
    try {
      const raw = await local.request<OutsideListResult>("outside.list", { projectRoot: project });
      const listed = OutsideListResult.parse(raw);
      expect(Buffer.byteLength(JSON.stringify(raw), "utf8")).toBeLessThanOrEqual(MAX_LIST_BYTES);
      expect(Buffer.byteLength(JSON.stringify(raw), "utf8")).toBeLessThan(DEFAULT_MAX_LINE_BYTES);

      const first = listed.items[0]!;
      expect(first.name).toBe("mine");
      expect(typeof first.hash).toBe("string");
      expect(first.card.join("\n")).not.toContain("too long to list");

      const truncated = listed.items.filter((item) => item.card.join("\n").includes("too long to list"));
      expect(truncated.length).toBeGreaterThan(0);
      for (const item of truncated) {
        expect(item.state).toBe("broken");
        expect(item.hash).toBeUndefined();
        expect(Buffer.byteLength(item.card.join("\n"), "utf8")).toBeLessThan(1000);
      }

      const cut = truncated[0]!;
      const rawCut = bigItems.find((item) => item.name === cut.name)!;
      const fullHash = inspectItem(rawCut, { projectRoot: project }).hash;
      const refused = await local.request("outside.approve", { projectRoot: project, kind: cut.kind, name: cut.name, hash: fullHash }).then(
        () => null,
        (e: unknown) => e,
      );
      expect((refused as { code?: number } | null)?.code).toBe(ERROR_CODES.invalid_state);
      expect((refused as Error).message).toContain("too long to list");

      const shown = listed.items.find((item) => item.name.startsWith("big-") && typeof item.hash === "string")!;
      const approved = await local.request("outside.approve", { projectRoot: project, kind: shown.kind, name: shown.name, hash: shown.hash! });
      expect(approved).toHaveProperty("approval");
    } finally {
      await local.close();
      await daemon.close();
      db.close();
    }
  });
});
