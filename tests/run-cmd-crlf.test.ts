import { expect, test } from "bun:test";
import { collapseCarriageReturns, renderCapturedText } from "../src/tools/run_cmd/exec.ts";

test("CRLF line endings keep their text", () => {
  expect(collapseCarriageReturns("Python 3.12.1\r\nline two\r\n")).toBe("Python 3.12.1\nline two\n");
});

test("progress redraws still keep only the last frame", () => {
  expect(collapseCarriageReturns("10%\r50%\r100%\r\ndone\n")).toBe("100%\ndone\n");
});

test("captured Windows output reaches the model", () => {
  expect(renderCapturedText(" Volume in drive F\r\n Directory of F:\\x\r\n")).toBe(" Volume in drive F\n Directory of F:\\x\n");
});

test("real CRLF output from a child process is kept", () => {
  const r = Bun.spawnSync([process.execPath, "-e", "process.stdout.write('alpha\\r\\nbeta\\r\\n')"]);
  expect(renderCapturedText(r.stdout.toString())).toBe("alpha\nbeta\n");
});
