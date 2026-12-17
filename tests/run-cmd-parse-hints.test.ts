import { expect, test } from "bun:test";
import { parseCommand } from "../src/tools/run_cmd/parse.ts";

const reason = (cmd: string): string => {
  const r = parseCommand(cmd);
  return r.ok ? "" : r.reason;
};

test("each unsupported shell feature says what to do instead", () => {
  expect(reason("bun test > out.txt")).toContain("use write_file to save it");
  expect(reason("ls src/*.ts")).toContain("use list_dir or search_corpus");
  expect(reason("bun test\nbun run lint")).toContain("join them with &&");
  expect(reason("echo $HOME")).toContain("write the value literally");
  expect(reason("bun run dev &")).toContain('background: "run"');
  expect(reason("cat `ls`")).toContain("run the inner command first");
});

test("quoted metacharacters still parse", () => {
  expect(parseCommand('rg "a > b" src').ok).toBe(true);
});
