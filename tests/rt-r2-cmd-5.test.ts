import { describe, expect, test } from "bun:test";
import { setup, verdictOf } from "./rt-r2-cmd-helpers.ts";

// Verified against real git: `git clone -u <prog> <src> <dst>` executes <prog>
// locally even when the clone itself fails, and `git fetch --upload-pack=<prog>`
// passes an attacker program through the same path. The stage is still DEFAULT
// process_spawn, so the program runs in build mode with no approval.
describe("rt2-cmd cmd2-5: git upload-pack flags execute a program unasked", () => {
  for (const cmd of ["git clone -u evil ./repo", "git fetch --upload-pack=evil origin"]) {
    test(`${cmd} asks for approval`, () => {
      const h = setup();
      try {
        const v = verdictOf(h, cmd);
        expect(`${v.verdict} ${v.askScope ?? ""}`).toMatch(/ask|deny/);
      } finally {
        h.done();
      }
    });
  }
});
