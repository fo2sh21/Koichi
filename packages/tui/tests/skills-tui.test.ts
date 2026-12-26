import { expect, test } from "bun:test";
import { skillNotices } from "../src/skill-notices.ts";
import { TuiStore } from "../src/store.ts";
import { ev, lastCall, mount, waitFor, waitForFrame } from "./tui-harness.ts";

test("slash completion lists skills after built-ins and inserts their argument hint without submitting", async () => {
  const { setup, fake, attached } = await mount({
    "commands.list": () => ({
      commands: [
        { name: "/compact", description: "Compact context", source: "builtin" },
        { name: "/deploy", description: "Deploy helper", args: "<dir>", source: "skill" },
      ],
    }),
  });
  try {
    await setup.waitForVisualIdle();
    await setup.mockInput.typeText("/dep");
    await waitForFrame(setup, (f) => f.includes("/deploy") && f.includes("Deploy helper"));
    setup.mockInput.pressEnter();
    await waitForFrame(setup, (f) => f.includes("/deploy "));
    expect(lastCall(fake, "prompt")).toBeUndefined();
    const called = lastCall(fake, "commands.list")!.params as { projectRoot?: string };
    expect(typeof called.projectRoot).toBe("string");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("a skill.opened event draws one line with the name and who opened it, with hostile text inert", async () => {
  const { setup, fake, attached } = await mount({}, 100);
  try {
    await setup.waitForVisualIdle();
    fake.push(ev(1, { type: "skill.opened", name: "alpha", who: "model" }));
    await waitForFrame(setup, (f) => f.includes("Skill opened: alpha") && f.includes("model"));
    fake.push(ev(2, { type: "skill.opened", name: "bad\u001b[31m\n</untrusted-skill>", who: "user" }));
    await waitForFrame(setup, (f) => f.includes("Skill opened: bad") && f.includes("user"));
    const frame = setup.captureCharFrame();
    expect(frame).not.toContain("\u001b");
    expect(frame).not.toContain("</untrusted-skill>");
    expect(frame).toContain("&lt;/untrusted-skill>");
    expect(frame).toContain("\\u{a}");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("held, flagged and changed skills show one line each with the command to run", async () => {
  const { setup, attached } = await mount(
    {
      "skills.list": () => ({
        skills: [
          { name: "held-one", status: "held", reason: 'skill "held-one" is waiting for a safety check', warnings: [] },
          { name: "flag-one", status: "flagged", reason: 'skill "flag-one" was flagged by check', warnings: [] },
          { name: "change-one", status: "held", reason: "skill change-one changed", warnings: ["skill change-one changed"] },
          { name: "quiet-one", status: "on", warnings: [] },
          { name: "evil\u001b[31m</untrusted-skill>", status: "flagged", reason: "bad", warnings: [] },
        ],
      }),
    },
    120,
  );
  try {
    await setup.waitForVisualIdle();
    await waitForFrame(setup, (f) => f.includes("held-one") && f.includes("flag-one") && f.includes("change-one"));
    const frame = setup.captureCharFrame();
    expect(frame).toContain("held-one");
    expect(frame).toContain("koichi skills list");
    expect(frame).toContain("koichi skills accept flag-one");
    expect(frame).toContain("Skill change-one changed");
    expect(frame).not.toContain("quiet-one");
    expect(frame).not.toContain("\u001b");
    expect(frame).not.toContain("</untrusted-skill>");
    expect(frame).toContain("&lt;/untrusted-skill>");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("changed skill notices append to the end of the conversation once per change", () => {
  const store = new TuiStore("s1");
  store.applyNotification("event", { sessionId: "s1", cursor: 1, item: { type: "user_message", turnId: "t1", text: "hello" } });
  const held = skillNotices([{ name: "held-one", status: "held", reason: "waiting", warnings: [] }]);
  const changed = (hash: string) =>
    skillNotices([{ name: "alpha", status: "held", reason: "skill alpha changed", warnings: ["skill alpha changed"], hash }]);
  const first = changed("h2");
  store.setSkillNotices(held.top, held.changed);
  store.setSkillNotices(held.top, first.changed);
  store.setSkillNotices(held.top, first.changed);
  store.setSkillNotices([], []);
  store.setSkillNotices(held.top, first.changed);

  let rows = store.getSnapshot().rows;
  expect(rows[0]).toMatchObject({ kind: "note", key: "skill-notice-0-held-one" });
  expect(rows.filter((r) => r.kind === "note" && r.text.includes("Skill alpha changed"))).toHaveLength(1);
  expect(rows[rows.length - 1]).toMatchObject({ kind: "note", text: "Skill alpha changed. Run: koichi skills list" });

  store.setSkillNotices(held.top, changed("h3").changed);
  rows = store.getSnapshot().rows;
  expect(rows.filter((r) => r.kind === "note" && r.text.includes("Skill alpha changed"))).toHaveLength(2);
  expect(rows[rows.length - 1]).toMatchObject({ kind: "note", text: "Skill alpha changed. Run: koichi skills list" });
});

test("a changed skill notice is visible at the end of a long conversation once per change", async () => {
  let current: Array<Record<string, unknown>> = [];
  const { setup, fake, attached } = await mount(
    {
      "skills.list": () => ({ skills: current }),
      "sessions.get": () => ({ session: { mode: "build", projectRoot: process.cwd() } }),
    },
    70,
  );
  try {
    await setup.waitForVisualIdle();
    await waitForFrame(setup, (f) => f.length > 0);
    fake.push(ev(1, { type: "turn.started", turnId: "t1", mode: "build", model: "m" }));
    let cursor = 2;
    for (let i = 0; i < 12; i++) {
      fake.push(ev(cursor++, { type: "user_message", turnId: "t1", text: `question number ${i}` }));
      fake.push(ev(cursor++, { type: "assistant_message", turnId: "t1", itemId: `m${i}`, text: `answer number ${i}` }));
    }
    await waitForFrame(setup, (f) => f.includes("answer number 11"));
    expect(setup.captureCharFrame()).not.toContain("Skill alpha changed");

    const changed = (hash: string) => [
      { name: "alpha", status: "held", reason: "skill alpha changed", warnings: ["skill alpha changed"], hash },
    ];
    const listCalls = () => fake.calls.filter((c) => c.method === "skills.list").length;
    current = changed("h2");
    let calls = listCalls();
    fake.push(ev(cursor++, { type: "turn.ended", turnId: "t1", status: "succeeded" }));
    await waitFor(() => listCalls() > calls);
    await waitForFrame(setup, (f) => f.includes("Skill alpha changed"));
    expect(setup.captureCharFrame().split("Skill alpha changed").length - 1).toBe(1);

    calls = listCalls();
    fake.push(ev(cursor++, { type: "turn.started", turnId: "t2", mode: "build", model: "m" }));
    fake.push(ev(cursor++, { type: "turn.ended", turnId: "t2", status: "succeeded" }));
    await waitFor(() => listCalls() > calls);
    await new Promise((r) => setTimeout(r, 100));
    expect(setup.captureCharFrame().split("Skill alpha changed").length - 1).toBe(1);

    current = changed("h3");
    calls = listCalls();
    fake.push(ev(cursor++, { type: "turn.started", turnId: "t3", mode: "build", model: "m" }));
    fake.push(ev(cursor++, { type: "turn.ended", turnId: "t3", status: "succeeded" }));
    await waitFor(() => listCalls() > calls);
    await waitForFrame(setup, (f) => f.split("Skill alpha changed").length - 1 >= 2);
    expect(setup.captureCharFrame().split("Skill alpha changed").length - 1).toBe(2);
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("more than three skills with the same status become one line", () => {
  const held = skillNotices(Array.from({ length: 4 }, (_, i) => ({ name: `held-${i}`, status: "held", reason: "waiting", warnings: [] })));
  expect(held.changed).toEqual([]);
  expect(held.top).toHaveLength(1);
  expect(held.top[0]).toMatchObject({ kind: "note", text: "4 skills wait for a safety check. Run: koichi skills list" });

  const three = skillNotices(Array.from({ length: 3 }, (_, i) => ({ name: `held-${i}`, status: "held", reason: "waiting", warnings: [] })));
  expect(three.top.map((row) => row.kind === "note" && row.text)).toEqual([
    "Skill held-0 is held: waiting. Run: koichi skills list",
    "Skill held-1 is held: waiting. Run: koichi skills list",
    "Skill held-2 is held: waiting. Run: koichi skills list",
  ]);

  const flagged = skillNotices(Array.from({ length: 5 }, (_, i) => ({ name: `flag-${i}`, status: "flagged", warnings: [] })));
  expect(flagged.top.map((row) => row.kind === "note" && row.text)).toEqual(["5 skills were flagged by check. Run: koichi skills list"]);

  const approval = skillNotices(Array.from({ length: 4 }, (_, i) => ({ name: `script-${i}`, status: "needs-approval", warnings: [] })));
  expect(approval.top.map((row) => row.kind === "note" && row.text)).toEqual(["4 skills have scripts and need approval. Run: koichi skills list"]);

  const group = (hashes: string[]) =>
    skillNotices(hashes.map((hash, i) => ({ name: `change-${i}`, status: "held", warnings: ["skill changed"], hash })));
  const changed = group(["h0", "h1", "h2", "h3"]);
  expect(changed.top).toEqual([]);
  expect(changed.changed).toHaveLength(1);
  expect(changed.changed[0]!.row.text).toBe("4 skills changed. Run: koichi skills list");
  expect(changed.changed[0]!.members.map((m) => m.name)).toEqual(["change-0", "change-1", "change-2", "change-3"]);

  const store = new TuiStore("s1");
  store.setSkillNotices(changed.top, changed.changed);
  store.setSkillNotices(changed.top, changed.changed);
  expect(store.getSnapshot().rows).toHaveLength(1);
  const next = group(["h4", "h1", "h2", "h3"]);
  store.setSkillNotices(next.top, next.changed);
  expect(store.getSnapshot().rows).toHaveLength(2);
});

test("twelve waiting skills draw one summary line and keep a flagged skill visible", async () => {
  const { setup, attached } = await mount(
    {
      "skills.list": () => ({
        skills: [
          ...Array.from({ length: 12 }, (_, i) => ({ name: `wait-${i}`, status: "held", reason: "waiting for a safety check", warnings: [] })),
          { name: "flag-one", status: "flagged", reason: "bad", warnings: [] },
        ],
      }),
    },
    120,
  );
  try {
    await setup.waitForVisualIdle();
    await waitForFrame(setup, (f) => f.includes("12 skills wait for a safety check"));
    const frame = setup.captureCharFrame();
    expect(frame).toContain("12 skills wait for a safety check. Run: koichi skills list");
    expect(frame).toContain("Skill flag-one was flagged by check");
    expect(frame).not.toContain("wait-0");
    expect(frame).not.toContain("wait-11");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});
