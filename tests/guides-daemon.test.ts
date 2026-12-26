import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OutsideItemRef } from "../src/graph/engine/outside-open-ask.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { heldSession } from "./daemon-held-fixture.ts";

const bases: string[] = [];
const savedConfig = process.env.KOICHI_USER_CONFIG;

beforeAll(() => {
  delete process.env.KOICHI_USER_CONFIG;
});

afterAll(() => {
  if (savedConfig !== undefined) process.env.KOICHI_USER_CONFIG = savedConfig;
});

afterEach(() => {
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

function guideFixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-guide-daemon-")));
  bases.push(base);
  const script = join(base, "guide.js");
  const marker = join(base, "ran.txt");
  writeFileSync(
    script,
    `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "ran\\n"); console.log("GUIDE_DAEMON_OK");\n`,
    "utf8",
  );
  writeFileSync(
    join(base, "config.json"),
    JSON.stringify({ guides: { core: { description: "Core guide", command: process.execPath, args: [script] } } }),
    "utf8",
  );
  const ran = () => (existsSync(marker) ? readFileSync(marker, "utf8").split("\n").filter(Boolean).length : 0);
  return { base, marker, ran };
}

describe("guides through daemon sessions", () => {
  test("build session: yes on a guide ask records the approval and starts the program", async () => {
    const g = guideFixture();
    const s = await heldSession([[{ name: "guide", args: { name: "core" } }], []], { base: g.base, mode: "build" });
    try {
      const { turnId } = await s.ask("prompt", { sessionId: s.sessionId, text: "open core" });
      const items = await s.until((i) => i["type"] === "ask.opened" && i["turnId"] === turnId);
      const opened = items.find((i) => i["type"] === "ask.opened")!;
      expect(existsSync(g.marker)).toBe(false);
      expect(new OutsideApprovals(s.stateDir).list()).toEqual([]);

      const res = await s.ask("approvals.respond", {
        sessionId: s.sessionId,
        askId: opened["askId"],
        argHash: opened["argHash"],
        decision: "once",
      });
      expect(res).toMatchObject({ accepted: true });
      await s.until((i) => i["type"] === "turn.ended" && i["turnId"] === turnId);
      expect(g.ran()).toBe(1);
      const approvals = new OutsideApprovals(s.stateDir).list();
      expect(approvals.map((a) => [a.kind, a.name])).toEqual([["guide", "core"]]);
      expect(approvals[0]!.hash).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      await s.close();
    }
  });

  test("smart session: yes on a held guide card records the approval and starts the program", async () => {
    const g = guideFixture();
    const s = await heldSession([[{ name: "guide", args: { name: "core" } }], []], { base: g.base, mode: "smart" });
    try {
      const items = await s.turn("open core");
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      expect(existsSync(g.marker)).toBe(false);
      const held = await s.held();
      expect(held).toHaveLength(1);
      expect(held[0]!.tool).toBe("guide");
      expect(String(held[0]!.reason)).toContain("Command:");
      expect(new OutsideApprovals(s.stateDir).list()).toEqual([]);

      const outside = (s.events("action.held")[0] as { outsideItem: OutsideItemRef }).outsideItem;
      expect(outside.kind).toBe("guide");
      expect(outside.name).toBe("core");
      expect(await s.answer(held[0]!, "yes")).toBe("accepted");
      for (let i = 0; i < 200; i++) {
        if (g.ran() === 1 && s.daemon.sessions.activeTurnCount() === 0) break;
        await Bun.sleep(20);
      }
      expect(g.ran()).toBe(1);
      expect(new OutsideApprovals(s.stateDir).isApproved("guide", "core", outside.hash)).toBe(true);
    } finally {
      await s.close();
    }
  });
});
