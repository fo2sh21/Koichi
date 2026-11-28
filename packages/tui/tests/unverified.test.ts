import { expect, test } from "bun:test";
import { KERNEL_INSTRUCTIONS } from "../../../src/context/compiler.ts";
import { splitUnverified } from "../src/views/unverified.ts";
import { ev, mount, waitForFrame } from "./tui-harness.ts";

test("kernel instructions carry the honesty rule and the Unverified footer", () => {
  expect(KERNEL_INSTRUCTIONS).toContain("Do not make up data");
  expect(KERNEL_INSTRUCTIONS).toContain("Unverified:");
});

test("no section leaves the text alone", () => {
  const r = splitUnverified("did the thing\nall good");
  expect(r.items).toBeNull();
  expect(r.body).toBe("did the thing\nall good");
});

test("Unverified: none drops the line", () => {
  const r = splitUnverified("did the thing\nUnverified: none");
  expect(r.items).toBeNull();
  expect(r.body).toBe("did the thing");
});

test("bold Unverified none with a period drops the line", () => {
  const r = splitUnverified("did the thing\n**Unverified:** None.");
  expect(r.items).toBeNull();
  expect(r.body).toBe("did the thing");
});

test("inline list stays one item, commas kept", () => {
  const r = splitUnverified("done\nUnverified: the GitHub link, the email");
  expect(r.items).toEqual(["the GitHub link, the email"]);
  expect(r.body).toBe("done");
});

test("markdown list under the heading", () => {
  const r = splitUnverified("done\nUnverified:\n- the email\n- the port");
  expect(r.items).toEqual(["the email", "the port"]);
  expect(r.body).toBe("done");
});

test("the word unverified mid-sentence is not a section", () => {
  const r = splitUnverified("the unverified claim was checked");
  expect(r.items).toBeNull();
  expect(r.body).toBe("the unverified claim was checked");
});

test("only the last section counts", () => {
  const r = splitUnverified("a\nUnverified: stale\nb\nUnverified: fresh");
  expect(r.items).toEqual(["fresh"]);
  expect(r.body).toBe("a\nUnverified: stale\nb");
});

test("a finished answer shows the warning block", async () => {
  const { setup, fake, attached } = await mount({}, 80);
  try {
    fake.push(ev(1, { type: "assistant_message", turnId: "t1", itemId: "a1", text: "done\nUnverified: the email address" }));
    await waitForFrame(setup, (f) => f.includes("not verified"));
    const frame = setup.captureCharFrame();
    expect(frame).toContain("not verified");
    expect(frame).toContain("the email address");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("Unverified: none renders nothing extra", async () => {
  const { setup, fake, attached } = await mount({}, 80);
  try {
    fake.push(ev(1, { type: "assistant_message", turnId: "t1", itemId: "a1", text: "done\nUnverified: none" }));
    await waitForFrame(setup, (f) => f.includes("done"));
    const frame = setup.captureCharFrame();
    expect(frame).not.toContain("not verified");
    expect(frame).not.toContain("Unverified");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});
