// Must stay: without it this folder has no sandbox and the daemon writes keys to the real OS store.
import "../../../tests/setup/state-sandbox.ts";
import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createTestRenderer } from "@opentui/core/testing";
import { connectLocal } from "../../../src/client/transports.ts";
import { heldSession, stamp } from "../../../tests/daemon-held-fixture.ts";
import { attachTui } from "../src/app.ts";
import { TuiStore } from "../src/store.ts";
import { waitFor, waitForFrame } from "./tui-harness.ts";

const open: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of open.splice(0).reverse()) await close();
});

test("a yes in the terminal runs the held call on the daemon, and the list and the recap follow", async () => {
  const s = await heldSession([[stamp("yes.txt")], [{ name: "run_cmd", args: { command: "git clean -fd" } }], []]);
  open.push(() => s.close());
  await s.turn("go");
  const client = await connectLocal({ stateDir: s.stateDir }, { name: "tui", version: "0", kind: "human" });
  open.push(() => client.close());
  const setup = await createTestRenderer({ width: 110, height: 40, exitOnCtrlC: false });
  open.push(() => setup.renderer.destroy());
  const store = new TuiStore(s.sessionId);
  const attached = attachTui(client, s.sessionId, store, setup.renderer);
  setup.renderer.root.add(attached.root);
  await client.request("sessions.subscribe", { sessionId: s.sessionId });
  await waitForFrame(setup, (f) => f.includes("Done, except these 2 things. Do them?"));
  setup.mockInput.pressTab();
  await waitForFrame(setup, (f) => f.includes("command: powershell"));
  setup.mockInput.pressKey("y");
  setup.mockInput.pressEnter();
  await waitFor(() => existsSync(join(s.root, "yes.txt")));
  await waitForFrame(setup, (f) => f.includes("Done, except this. Do it?") && f.includes("git clean -fd"));
  expect(setup.captureCharFrame()).not.toContain("turn failed");
  await client.request("prompt", { sessionId: s.sessionId, text: "/recap" });
  await waitForFrame(setup, (f) => /Held calls: h\d+ Run git clean -fd/.test(f));
}, 20_000);
