import { expect, test } from "bun:test";
import { SLASH_COMMANDS } from "../src/daemon/sessions/commands.ts";
import { Command } from "../src/protocol/files.ts";

test("slash commands that need text advertise args", () => {
  const withArgs = SLASH_COMMANDS.filter((c) => "args" in c).map((c) => c.name);
  expect(withArgs.sort()).toEqual(["/btw", "/rewind"]);
  for (const c of SLASH_COMMANDS) expect(Command.safeParse(c).success).toBe(true);
});
