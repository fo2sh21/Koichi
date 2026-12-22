import { describe, expect, test } from "bun:test";
import { buildSourcePool, lineClaims, sourceCheck } from "../src/context/source-check.ts";

const poolFrom = (content: string) =>
  buildSourcePool([], [{ kind: "tool_result", toolCallId: "c1", ok: true, content }]);

describe("sourceCheck path roots and URL schemes", () => {
  test("keeps the // root of UNC claims in lineClaims", () => {
    expect(lineClaims("- Edited `//server/share/file.ts`.").paths).toEqual(["//server/share/file.ts"]);
  });

  test("drops a UNC claim that only matches the POSIX path after losing a slash", () => {
    const out = sourceCheck("- Edited `//server/share/file.ts`.", poolFrom("Read /server/share/file.ts"));
    expect(out.dropped.map((d) => [d.kind, d.claim])).toEqual([["path", "//server/share/file.ts"]]);
  });

  test("matches a UNC claim against its logged UNC path", () => {
    const pool = poolFrom("Read //server/share/file.ts");
    expect(sourceCheck("- Edited `//server/share/file.ts`.", pool).dropped).toEqual([]);
    const backslashPool = buildSourcePool(
      [{ kind: "tool.result", payload: JSON.stringify({ output: { path: String.raw`\\server\share\file.ts` } }) }],
      [],
    );
    expect(sourceCheck("- Edited `//server/share/file.ts`.", backslashPool).dropped).toEqual([]);
  });

  test("rejects relative claims matching file:// and http:// URL paths", () => {
    expect(sourceCheck("- Edited `src/a.ts`.", poolFrom("See file:///src/a.ts")).dropped).toHaveLength(1);
    expect(sourceCheck("- Edited `src/a.ts`.", poolFrom("See http://host/src/a.ts")).dropped).toHaveLength(1);
  });

  test("keeps drive-path and real relative path matching", () => {
    const drivePool = poolFrom("Read C:/src/a.ts");
    expect(sourceCheck("- Edited `C:/src/a.ts`.", drivePool).dropped).toEqual([]);
    expect(sourceCheck("- Edited `src/a.ts`.", drivePool).dropped).toEqual([]);
    const relPool = poolFrom("Read src/a.ts");
    expect(sourceCheck("- Edited `src/a.ts`.", relPool).dropped).toEqual([]);
  });

  test("drops a drive claim against a URL path with the same tail", () => {
    const out = sourceCheck("- Edited `C:/src/a.ts`.", poolFrom("See file:///src/a.ts"));
    expect(out.dropped).toHaveLength(1);
  });
});
