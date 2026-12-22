import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { scrubStringWithFlag } from "../src/core/scrub.ts";

test("mixed-slash and MSYS Windows home paths are redacted", () => {
  if (process.platform !== "win32") return;
  const hd = homedir();
  const mixed = hd.replaceAll("\\", "/").replace(/^([A-Za-z]:)\//, "$1\\") + "/foo";
  const msys = "/" + hd[0]!.toLowerCase() + hd.slice(2).replaceAll("\\", "/") + "/foo";
  expect(scrubStringWithFlag(mixed).out).toBe("~/foo");
  expect(scrubStringWithFlag(msys).out).toBe("~/foo");
  // Non-root substring must not be treated as an MSYS home path.
  const nested = "prefix" + msys;
  expect(scrubStringWithFlag(nested).out).toBe(nested);
});

test("sibling folder sharing the home dir prefix is not corrupted", () => {
  const hd = homedir();
  const sep = process.platform === "win32" ? "\\" : "/";
  const siblingNum = `${hd}2/project/index.ts`;
  const siblingDot = `${hd}.old${sep}file.ts`;
  const siblingDash = `${hd}-backup/file.ts`;
  expect(scrubStringWithFlag(siblingNum).out).toBe(siblingNum);
  expect(scrubStringWithFlag(siblingDot).out).toBe(siblingDot);
  expect(scrubStringWithFlag(siblingDash).out).toBe(siblingDash);

  // Exact home path and subdirectory still redact to ~.
  expect(scrubStringWithFlag(hd).out).toBe("~");
  expect(scrubStringWithFlag(`${hd}/project/index.ts`).out).toBe("~/project/index.ts");
});

test("existing JSON token-field redaction behavior is unchanged", () => {
  expect(scrubStringWithFlag('{"token":"count"}').out).toBe('{"token":"[REDACTED]"}');
});
