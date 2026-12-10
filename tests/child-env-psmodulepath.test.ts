import { expect, test } from "bun:test";
import { childEnv } from "../src/tools/run_cmd/env.ts";

test.if(process.platform === "win32")("childEnv keeps PSModulePath so Windows PowerShell starts", () => {
  const out = childEnv("C:\proj", { PATH: "C:\bin", PSModulePath: "C:\Modules" });
  expect(out["PSModulePath"]).toBe("C:\Modules");
});
