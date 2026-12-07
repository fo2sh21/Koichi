import { expect, test } from "bun:test";
import { finalClassification } from "../src/gateway/classify.ts";
import type { Classification, ToolDef } from "../src/tools/contracts.ts";

const def = { name: "run_cmd" } as unknown as ToolDef;
const base: Classification = { effectClass: "read", readOnly: true, grantKey: "run_cmd", outsideWrite: false, runsProjectCode: false };

test("raised class drops readOnly", () => {
  expect(finalClassification(def, base, "file_write").readOnly).toBe(false);
  expect(finalClassification(def, base, "read").readOnly).toBe(true);
  expect(finalClassification(def, undefined, "file_write").readOnly).toBe(false);
});
