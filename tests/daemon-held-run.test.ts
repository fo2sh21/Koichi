import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { acquireWorkspaceLease, releaseWorkspaceLease } from "../src/core/lease.ts";
import { buildSessionBundle } from "../src/runtime/bundle/export.ts";
import { importSessionBundle } from "../src/runtime/bundle/import.ts";
import { readHeld } from "../src/daemon/sessions/held-log.ts";
import { heldSession, stamp } from "./daemon-held-fixture.ts";

type Session = Awaited<ReturnType<typeof heldSession>>;
const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const s of open.splice(0).reverse()) await s.close();
});
async function session(...args: Parameters<typeof heldSession>) {
  const s = await heldSession(...args);
  open.push(s);
  return s;
}
const ended = (s: Session) => s.until((i) => i["type"] === "turn.ended");
const file = (s: Session, name: string) => (existsSync(join(s.root, name)) ? readFileSync(join(s.root, name), "utf8").trim() : null);
async function sayYes(s: Session) {
  const [held] = await s.held();
  expect(await s.answer(held!, "yes")).toBe("accepted");
  return ended(s);
}
const runScript = { name: "run_cmd", args: { command: "powershell -NoProfile -ExecutionPolicy Bypass -File ./job.ps1" } };
const job = (word: string) => `Add-Content -LiteralPath out.txt -Value "${word}" -NoNewline; Write-Output "printed ${word}"`;

test("a yes runs the stored call once, without the model, and the next turn hears how it went", async () => {
  const s = await session([[runScript], [], []]);
  writeFileSync(join(s.root, "job.ps1"), job("one"));
  await s.turn("go");
  expect(file(s, "out.txt")).toBeNull();
  const asked = s.agentBodies.length;
  await sayYes(s);
  expect(file(s, "out.txt")).toBe("one");
  expect(s.agentBodies.length).toBe(asked);
  expect(await s.held()).toEqual([]);

  await s.turn("and now?");
  const body = s.agentBodies.at(-1)!;
  expect(body).toContain("the person said yes. It ran and succeeded.");
  expect(body).not.toContain("printed one");
  expect(s.events("held.reported")).toHaveLength(1);
  const saved = /Its output is in (\S+\.txt)/.exec(s.events("held.reported")[0]!["text"])![1]!;
  expect(readFileSync(saved.replace(/^~/, process.env["USERPROFILE"] ?? process.env["HOME"]!), "utf8")).toContain("printed one");
  await s.turn("again");
  expect(s.events("held.reported")).toHaveLength(1);
  expect(file(s, "out.txt")).toBe("one");
});

test("a no is told to the agent with its reason and nothing runs", async () => {
  const s = await session([[stamp("a.txt")], [], []]);
  await s.turn("go");
  await s.answer((await s.held())[0]!, "no", { reason: "wrong folder" });
  await s.turn("next");
  expect(s.agentBodies.at(-1)!).toContain("the person said NO");
  expect(s.agentBodies.at(-1)!).toContain("wrong folder");
  expect(s.events("held.started")).toEqual([]);
  expect(file(s, "a.txt")).toBeNull();
});

test("when what the call relies on changed, the yes is not used and the call waits again", async () => {
  const s = await session([[runScript], [], []]);
  writeFileSync(join(s.root, "job.ps1"), job("one"));
  await s.turn("go");
  const [first] = await s.held();
  writeFileSync(join(s.root, "job.ps1"), job("two"));
  await sayYes(s);
  expect(file(s, "out.txt")).toBeNull();
  const again = await s.held();
  expect(again).toMatchObject([{ recheck: true, state: "waiting", humanOnly: true }]);
  expect(again[0]!["heldId"]).not.toBe(first!["heldId"]);
  await sayYes(s);
  expect(file(s, "out.txt")).toBe("two");
  await s.turn("next");
  expect(s.agentBodies.at(-1)!).toContain("waits for the person again");
  expect(s.agentBodies.at(-1)!).toContain("It ran and succeeded");
});

test("a held write outside the project runs on a yes", async () => {
  const s = await session([[]]);
  const outside = join(s.base, "outside.txt");
  s.turns.splice(0, 1, [{ name: "write_file", args: { path: outside, content: "hello" } }], []);
  await s.turn("go");
  expect(await s.held()).toHaveLength(1);
  expect(existsSync(outside)).toBe(false);
  await sayYes(s);
  expect(readFileSync(outside, "utf8")).toBe("hello");
});

test("several approved calls run one after another, before a queued message", async () => {
  const s = await session([[stamp("a.txt")], [stamp("b.txt")], [], []]);
  await s.turn("go");
  const list = await s.held();
  const answers = list.map((h) => ({ heldId: h["heldId"], argHash: h["argHash"], decision: "yes" }));
  await s.ask("held.respond", { sessionId: s.sessionId, answers });
  await ended(s);
  await ended(s);
  expect([file(s, "a.txt"), file(s, "b.txt")]).toEqual(["done", "done"]);
  const runs = s.events("held.started").map((e) => e["heldId"]);
  expect(runs).toEqual([...runs].sort((x, y) => x - y));
});

test("a yes in plan mode does not get past the mode", async () => {
  const s = await session([[stamp("a.txt")], []]);
  await s.turn("go");
  await s.ask("sessions.setMode", { sessionId: s.sessionId, mode: "plan" });
  await sayYes(s);
  expect(file(s, "a.txt")).toBeNull();
});

test("a yes that had not run when the daemon stopped runs once after a restart", async () => {
  const s = await session([[stamp("a.txt")], [stamp("b.txt")], []]);
  await s.turn("go");
  const [a, b] = (await s.held()).map((h) => Number(String(h["heldId"]).slice(1)));
  s.client.close();
  await s.daemon.close();
  const yes = (heldId: number) => appendEvent(s.db, s.sessionId, "held.answered", { heldId, decision: "yes", provenance: { clientId: "c", human: true } }, { actor: "user" });
  yes(a!);
  yes(b!);
  // b had started when the daemon died, so nobody knows how far it got.
  appendEvent(s.db, s.sessionId, "held.started", { heldId: b!, runId: `${s.sessionId}-lost` }, { actor: "kernel" });
  await session([], { db: s.db, base: s.base });
  for (let i = 0; i < 200 && s.events("session.turn_ended").length < 2; i++) await Bun.sleep(50);
  expect(file(s, "a.txt")).toBe("done");
  expect(file(s, "b.txt")).toBeNull();
  expect(s.events("held.started")).toHaveLength(2);
}, 20_000);

test("an approved call that runs after a rewind does not bring the rewound turn back", async () => {
  const s = await session([[stamp("a.txt")], [], [], []]);
  await s.turn("go");
  await s.turn("walrus question");
  const points = (await s.ask("rewind.list", { sessionId: s.sessionId })).checkpoints;
  const point = points.reduce((x: any, y: any) => ((x.id ?? x.checkpointId) > (y.id ?? y.checkpointId) ? x : y));
  await s.ask("rewind.apply", { sessionId: s.sessionId, checkpointId: point.id ?? point.checkpointId, mode: "conversation" });
  expect(await s.held()).toHaveLength(1);
  await sayYes(s);
  expect(file(s, "a.txt")).toBe("done");
  await s.turn("next");
  expect(s.agentBodies.at(-1)!).not.toContain('"content":"walrus question"');
});

test("an imported session brings no held calls and no answers that could run here", async () => {
  const s = await session([[stamp("a.txt")], []]);
  await s.turn("go");
  const [held] = readHeld(s.db, s.sessionId);
  appendEvent(s.db, s.sessionId, "held.answered", { heldId: held!.id, decision: "yes", provenance: { clientId: "c", human: true } }, { actor: "user" });
  const other = join(s.base, "other");
  mkdirSync(other);
  const db = openLog(":memory:");
  const { sessionId } = importSessionBundle(db, other, buildSessionBundle(s.db, s.stateDir, s.sessionId).zip);
  expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'action.held'").get()).toEqual({ n: 1 });
  expect(readHeld(db, sessionId)).toEqual([]);
  db.close();
});

test("an approved call that meets a busy project is not run, frees the session, and the agent hears it did not succeed", async () => {
  const s = await session([[stamp("a.txt")], []]);
  await s.turn("go");
  startRun(s.db, "holder");
  const lease = acquireWorkspaceLease(s.db, "holder", [s.root], { stateDir: s.stateDir });
  await sayYes(s);
  await s.until((i) => i["type"] === "turn.ended" && i["status"] === "interrupted");
  releaseWorkspaceLease(s.db, "holder", lease);
  await s.turn("next");
  expect(file(s, "a.txt")).toBeNull();
  expect(s.agentBodies.at(-1)!).toMatch(/the person said yes[^"]*(cut off|FAILED)/);
});
