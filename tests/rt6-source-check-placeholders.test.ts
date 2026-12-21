import { expect, test } from "bun:test";
import type { TranscriptItem } from "../src/core/transcript.ts";
import { buildSourcePool, sourceCheck } from "../src/context/source-check.ts";

const items: TranscriptItem[] = [{ kind: "user_text", text: "Fix src/parser.ts." }];
const pool = buildSourcePool([], items);

test("sourceCheck drops a redirection command even inside a placeholder-shaped span", () => {
  const out = sourceCheck("## Done\n- Ran `cat < secret.txt > /tmp/out` and it succeeded.", pool);
  expect(out.dropped.map((d) => [d.kind, d.claim])).toEqual([["command", "cat < secret.txt > /tmp/out"]]);
});

test("sourceCheck does not treat a Next-prefixed fake heading as the Next section", () => {
  const out = sourceCheck("## Next-steps-fake\n- Ran `npm run lint` and it passed.", pool);
  expect(out.dropped.map((d) => [d.kind, d.claim])).toEqual([["command", "npm run lint"]]);
});

test("sourceCheck still keeps placeholders and the Next steps heading", () => {
  const placeholder = sourceCheck("## Done\n- Run `bun test <path>` for each file.", pool);
  expect(placeholder.dropped).toEqual([]);
  const next = sourceCheck("## Next steps\n- Run `npm run lint`.", pool);
  expect(next.dropped).toEqual([]);
});
