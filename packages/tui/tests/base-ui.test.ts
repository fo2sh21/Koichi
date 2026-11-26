import { expect, test } from "bun:test";
import { DARK_THEME, LIGHT_THEME, resolveTheme } from "../src/theme.ts";
import { ev, mount, waitForFrame } from "./tui-harness.ts";

test("resolveTheme selects dark, light, and falls back to dark", () => {
  expect(resolveTheme()).toBe(DARK_THEME);
  expect(resolveTheme("dark")).toBe(DARK_THEME);
  expect(resolveTheme("light")).toBe(LIGHT_THEME);
  expect(resolveTheme("LIGHT")).toBe(LIGHT_THEME);
  expect(resolveTheme("unknown")).toBe(DARK_THEME);
});

test("auto-mode banner shows in auto mode and hides in build and plan modes", async () => {
  const { setup, fake, attached } = await mount({}, 80);
  try {
    await setup.waitForVisualIdle();
    expect(setup.captureCharFrame()).not.toContain("AUTO MODE");

    fake.push(ev(1, { type: "mode.changed", mode: "build", by: "user" }));
    await waitForFrame(setup, (f) => f.includes("build"));
    expect(setup.captureCharFrame()).not.toContain("AUTO MODE");

    fake.push(ev(2, { type: "mode.changed", mode: "plan", by: "user" }));
    await waitForFrame(setup, (f) => f.includes("plan"));
    expect(setup.captureCharFrame()).not.toContain("AUTO MODE");

    fake.push(ev(3, { type: "mode.changed", mode: "auto", by: "user" }));
    await waitForFrame(setup, (f) => f.includes("AUTO MODE"));
    expect(setup.captureCharFrame()).toContain("AUTO MODE · tools approved automatically within kernel policy");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});
