import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { scrubStringLarge, scrubStringWithFlag, StreamScrubber } from "../src/core/scrub.ts";

test("Windows JSON-escaped home path is redacted inside JSON and serialized event payloads", () => {
  if (process.platform !== "win32") return;
  const hd = homedir();
  const escaped = hd.replaceAll("\\", "\\\\");
  const input = JSON.stringify({ path: `${hd}\\secret.txt` });
  const out = scrubStringWithFlag(input).out;
  expect(out).not.toContain(escaped);
  expect(out).toBe('{"path":"~\\\\secret.txt"}');
  expect(scrubStringWithFlag(out).out).toBe(out);

  const nested = JSON.stringify({ body: input });
  expect(scrubStringWithFlag(nested).out).not.toContain(hd.split("\\").pop()!);

  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    const ev = appendEvent(db, "r", "tool.result", { tool: "read_file", ok: true, output: { stdout: input } }, { actor: "tool" });
    expect(ev.payload).not.toContain(hd.split("\\").pop()!);
  } finally {
    db.close();
  }
});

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

test("a token field holding a plain label is kept, and real values are still redacted", () => {
  const stream = (text: string): string => {
    const s = new StreamScrubber();
    return s.push(text) + s.flush();
  };
  for (const scrub of [(t: string) => scrubStringWithFlag(t).out, scrubStringLarge, stream]) {
    expect(scrub('{"token":"count"}')).toBe('{"token":"count"}');
    for (const hidden of ['{"token":"hunter2"}', '{"token":"Count"}', '{"password":"count"}', '{"secret":{"token":"count"}}']) {
      expect(scrub(hidden)).toContain('"[REDACTED]"');
    }
  }
});
