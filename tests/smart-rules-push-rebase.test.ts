import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { smartGate, type SmartGate } from "./smart-gate-fixture.ts";

let g: SmartGate;
beforeAll(() => {
  g = smartGate();
});
afterAll(() => g.close());

const reversibility = (command: string) => (g.raw("run_cmd", { command }) as { reversibility?: string }).reversibility;

describe("git push asks instead of being refused", () => {
  for (const command of [
    "git push",
    "git -C . push",
    "git --no-pager push origin main",
    "git push -u origin main",
    "git push --receive-pack=x origin",
    "node -v && git push",
    "npx y && git push",
    "git push && npx y",
    "env A=1 git push",
    "sh -c \"git push\"",
    "git push --force origin main",
  ]) {
    test(command, () => {
      expect(g.cmd(command)).toEqual({ build: "person", smart: "person", auto: "allow" });
    });
  }
});

describe("a push that overwrites or deletes remote work cannot be undone", () => {
  for (const command of [
    "git push -f",
    "git push --force-with-lease origin main",
    "git push origin +main",
    "git push origin :old",
    "git push --delete origin old",
    "git push -d origin old",
    "git push --mirror",
    "env A=1 git push --force",
    "sh -c \"git push -f\"",
  ]) {
    test(command, () => {
      expect(reversibility(command)).toBe("irreversible");
    });
  }
  for (const command of ["git push origin main", "git push -u origin main", "git push --follow-tags"]) {
    test(`plain: ${command}`, () => {
      expect(reversibility(command)).not.toBe("irreversible");
    });
  }
});

describe("git rebase", () => {
  for (const command of ["git rebase main", "git rebase -Xtheirs main", "git rebase --continue", "env A=1 git rebase main"]) {
    test(command, () => {
      expect(g.cmd(command)).toEqual({ build: "person", smart: "reviewer", auto: "allow" });
      expect(reversibility(command)).toBe("irreversible");
    });
  }
  for (const command of ["git rebase -x \"npm test\" main", "git rebase --exec=ls main", "git rebase -i main", "git rebase -ix ls main", "sh -c \"git rebase -x ls main\""]) {
    test(`hidden command or editor: ${command}`, () => {
      expect(g.cmd(command)).toEqual({ build: "deny", smart: "deny", auto: "deny" });
    });
  }
});

test("git commit still goes through its own tool", () => {
  expect(g.cmd("git commit -m x")).toEqual({ build: "deny", smart: "deny", auto: "deny" });
  expect(g.cmd("sh -c \"git commit -m x\"").auto).toBe("deny");
});
