import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { scrubSecrets } from "../src/core/event-log.ts";

test("object keys holding home-folder paths keep their exact spelling", () => {
  const key = join(homedir(), "proj", "a.txt");
  const out = scrubSecrets({ readSet: { [key]: "hash" } }) as { readSet: Record<string, string> };
  expect(Object.keys(out.readSet)).toEqual([key]);
});
