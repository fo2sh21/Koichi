import { expect, test } from "bun:test";
import { ev, lastCall, mount, waitFor, waitForFrame } from "./tui-harness.ts";

const OSC52 = "\x1b]52;c;SGVsbG8=\x07";
const CLEAR = "\x1b[2J";

const diffFile = (path: string, text: string) => ({
  path,
  status: "modified",
  added: 3,
  removed: 1,
  hunks: [{ header: "@@ -1,2 +1,4 @@", lines: [{ op: " ", text: "keep" }, { op: "-", text: "old" }, { op: "+", text }, { op: "+", text: "b" }, { op: "+", text: "c" }] }],
});

test("diff lists files with counts, switches source, and shows no changes", async () => {
  const sources: unknown[] = [];
  const { setup, fake, attached } = await mount({
    "diff.get": (params) => {
      const p = params as { source: string };
      sources.push(params);
      if (p.source === "unstaged") return { sessionId: "s1", files: [] };
      return { sessionId: "s1", files: [diffFile("src/a.ts", "first-added"), diffFile("src/b.ts", "second-added")] };
    },
  }, 120);
  try {
    await setup.waitForVisualIdle();
    fake.push(ev(1, { type: "user_message", turnId: "t7", text: "hi" }));
    await setup.mockInput.typeText("/diff");
    setup.mockInput.pressEnter();
    await waitForFrame(setup, (f) => f.includes("M src/a.ts +3 -1") && f.includes("first-added"));
    setup.mockInput.pressKey("j");
    await waitForFrame(setup, (f) => f.includes("second-added"));
    setup.mockInput.pressKey("3");
    await waitForFrame(setup, (f) => f.includes("no changes"));
    expect(sources[sources.length - 1]).toEqual({ sessionId: "s1", source: "unstaged" });
    setup.mockInput.pressKey("5");
    await waitFor(() => sources.length === 3);
    expect(sources[2]).toEqual({ sessionId: "s1", source: "turn", turnId: "t7" });
    setup.mockInput.pressEscape();
    await waitForFrame(setup, (f) => !f.includes("diff ·"));
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("palette ranks /rewind for rw, submits a no-arg command, and completes one with args", async () => {
  const { setup, fake, attached } = await mount({
    "commands.list": () => ({
      commands: [
        { name: "/review", description: "Review", source: "custom" },
        { name: "/rewind", description: "Rewind", args: "<checkpointId>", source: "builtin" },
        { name: "/cost", description: "Cost", source: "builtin" },
      ],
    }),
  });
  try {
    await setup.waitForVisualIdle();
    await setup.mockInput.typeText("/rw");
    await waitForFrame(setup, (f) => /> \/rewind/.test(f));
    setup.mockInput.pressEnter();
    await waitForFrame(setup, (f) => f.includes("/rewind ") && !f.includes("commands"));
    expect(lastCall(fake, "prompt")).toBeUndefined();
    for (let i = 0; i < 8; i++) setup.mockInput.pressBackspace();
    await setup.mockInput.typeText("/cos");
    await waitForFrame(setup, (f) => /> \/cost/.test(f));
    setup.mockInput.pressEnter();
    await waitFor(() => lastCall(fake, "prompt") !== undefined);
    expect(lastCall(fake, "prompt")!.params).toEqual({ sessionId: "s1", text: "/cost" });
    await waitForFrame(setup, (f) => !f.includes("/cos"));
    setup.mockInput.pressArrow("up");
    await waitForFrame(setup, (f) => f.includes("/cost"));
    expect(setup.captureCharFrame()).not.toContain("> /cost");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("/help closes on any key and sends nothing", async () => {
  const { setup, fake, attached } = await mount();
  try {
    await setup.waitForVisualIdle();
    await setup.mockInput.typeText("/help");
    setup.mockInput.pressEnter();
    await waitForFrame(setup, (f) => f.includes("any key closes"));
    setup.mockInput.pressKey("x");
    await waitForFrame(setup, (f) => !f.includes("any key closes"));
    expect(lastCall(fake, "prompt")).toBeUndefined();
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("ctrl+r again steps to an older match", async () => {
  const { setup, fake, attached } = await mount();
  try {
    await setup.waitForVisualIdle();
    fake.push(ev(1, { type: "user_message", turnId: "t1", text: "fix alpha" }));
    fake.push(ev(2, { type: "user_message", turnId: "t2", text: "fix beta" }));
    await waitForFrame(setup, (f) => f.includes("fix beta"));
    setup.mockInput.pressKey("r", { ctrl: true });
    await setup.mockInput.typeText("fix");
    setup.mockInput.pressKey("r", { ctrl: true });
    setup.mockInput.pressEnter();
    setup.mockInput.pressEnter();
    await waitFor(() => lastCall(fake, "prompt") !== undefined);
    expect(lastCall(fake, "prompt")!.params).toEqual({ sessionId: "s1", text: "fix alpha" });
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("picker filters and archives after y", async () => {
  const archived: unknown[] = [];
  const { setup, attached } = await mount({
    "sessions.get": () => ({ session: { sessionId: "s1", projectRoot: "/repo", mode: "build" } }),
    "sessions.list": () => ({
      sessions: [
        { sessionId: "s3", projectRoot: "/repo", title: "gamma", mode: "build" },
        { sessionId: "s2", projectRoot: "/repo", title: "beta", mode: "plan" },
        { sessionId: "s9", projectRoot: "/elsewhere", title: "hidden", mode: "build" },
      ],
    }),
    "sessions.archive": (params) => {
      archived.push(params);
      return { session: { sessionId: "s2", projectRoot: "/repo", mode: "plan", archived: true } };
    },
  });
  try {
    await setup.waitForVisualIdle();
    setup.mockInput.pressKey("s", { ctrl: true });
    await waitForFrame(setup, (f) => f.includes("gamma") && f.includes("beta") && !f.includes("hidden"));
    setup.mockInput.pressArrow("down");
    setup.mockInput.pressKey("a");
    await waitForFrame(setup, (f) => f.includes("archive beta? (y/n)"));
    setup.mockInput.pressKey("y");
    await waitFor(() => archived.length === 1);
    expect(archived[0]).toEqual({ sessionId: "s2" });
    await setup.mockInput.typeText("gam");
    await waitForFrame(setup, (f) => f.includes("filter: gam") && f.includes("gamma"));
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("@file ignores a stale response and keeps a #L suffix closed", async () => {
  const pending: Array<{ prefix: string; resolve: (v: unknown) => void }> = [];
  const { setup, fake, attached } = await mount({
    "files.complete": (params) => new Promise((resolve) => pending.push({ prefix: (params as { prefix: string }).prefix, resolve })),
  });
  try {
    await setup.waitForVisualIdle();
    await setup.mockInput.typeText("@sr");
    await waitFor(() => pending.length === 1);
    await setup.mockInput.typeText("c/a");
    await waitFor(() => pending.length === 2);
    pending[1]!.resolve({ sessionId: "s1", prefix: "src/a", completions: ["src/app.ts"] });
    await waitForFrame(setup, (f) => f.includes("@src/app.ts"));
    pending[0]!.resolve({ sessionId: "s1", prefix: "sr", completions: ["srv/old.ts"] });
    await new Promise((r) => setTimeout(r, 150));
    expect(setup.captureCharFrame()).not.toContain("srv/old.ts");
    setup.mockInput.pressTab();
    await waitForFrame(setup, (f) => f.includes("@src/app.ts ") && !f.includes("files"));
    await setup.mockInput.typeText("@src/app.ts#L2");
    await new Promise((r) => setTimeout(r, 200));
    expect(fake.calls.filter((c) => c.method === "files.complete").length).toBe(2);
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("overlays stay shut while answering an approval", async () => {
  const { setup, fake, attached } = await mount({ "commands.list": () => ({ commands: [] }) });
  try {
    await setup.waitForVisualIdle();
    fake.push(ev(1, { type: "ask.opened", askId: "a1", turnId: "t1", kind: "tool", title: "run tests", argHash: "h1" }));
    await waitForFrame(setup, (f) => f.includes("run tests"));
    setup.mockInput.pressKey("s", { ctrl: true });
    setup.mockInput.pressKey("n");
    await setup.mockInput.typeText("/he");
    await new Promise((r) => setTimeout(r, 150));
    const frame = setup.captureCharFrame();
    expect(frame).not.toContain("Show key hints");
    expect(frame).not.toContain("sessions");
    expect(lastCall(fake, "sessions.list")).toBeUndefined();
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("hostile command, session, diff and completion text renders inert", async () => {
  const { setup, attached } = await mount({
    "commands.list": () => ({ commands: [{ name: "/evil", description: `desc${OSC52}${CLEAR}ok`, source: "custom" }] }),
    "sessions.get": () => ({ session: { sessionId: "s1", projectRoot: "/repo", mode: "build" } }),
    "sessions.list": () => ({ sessions: [{ sessionId: "s5", projectRoot: "/repo", title: `ti${OSC52}tle`, mode: "build" }] }),
    "diff.get": () => ({ sessionId: "s1", files: [diffFile("src/x.ts", `li${OSC52}${CLEAR}ne`)] }),
    "files.complete": () => ({ sessionId: "s1", prefix: "x", completions: [`x${OSC52}y.ts`] }),
  });
  const seen: string[] = [];
  const grab = (f: string): boolean => {
    seen.push(f);
    return true;
  };
  try {
    await setup.waitForVisualIdle();
    await setup.mockInput.typeText("/ev");
    await waitForFrame(setup, (f) => f.includes("descok") && grab(f));
    setup.mockInput.pressEscape();
    for (let i = 0; i < 3; i++) setup.mockInput.pressBackspace();
    await setup.mockInput.typeText("@x");
    await waitForFrame(setup, (f) => f.includes("@xy.ts") && grab(f));
    setup.mockInput.pressEscape();
    for (let i = 0; i < 2; i++) setup.mockInput.pressBackspace();
    setup.mockInput.pressKey("s", { ctrl: true });
    await waitForFrame(setup, (f) => f.includes("title") && grab(f));
    setup.mockInput.pressEscape();
    await setup.mockInput.typeText("/diff");
    setup.mockInput.pressEnter();
    await waitForFrame(setup, (f) => f.includes("line") && grab(f));
    for (const f of seen) {
      expect(f).not.toContain("SGVsbG8");
      expect(f).not.toContain("\x1b");
      expect(f).not.toContain("[2J");
    }
  } finally {
    await attached.close();
    await setup.dispose();
  }
});
