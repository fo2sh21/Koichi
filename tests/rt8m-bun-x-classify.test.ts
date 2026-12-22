import { describe, expect, test } from "bun:test";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";

describe("rt8m-bun-x-classify (#382)", () => {
  const ctx = { projectRoot: "/repo" };

  test("tsc writing flags are not readOnly even with --noEmit, and bun leading flags before x are recognized", () => {
    const notReadOnly = [
      "bun x tsc --noEmit --outFile x.js",
      "bun x tsc --noEmit --outFile=x.js",
      "bun x tsc --noEmit --outDir dist",
      "bun x tsc --noEmit --outDir=dist",
      "bun x tsc --noEmit --declarationDir types",
      "bun x tsc --noEmit --tsBuildInfoFile .tsbuildinfo",
      "bun x tsc --noEmit --generateTrace trace",
      "bun x tsc --noEmit --incremental",
      "bun --smol x tsc --noEmit --outFile x.js",
      "tsc --noEmit --outFile x.js",
      "tsc --noEmit --outDir dist",
      "tsc --noEmit --declarationDir types",
      "tsc --noEmit --tsBuildInfoFile .tsbuildinfo",
      "tsc --noEmit --generateTrace trace",
      "tsc --noEmit --incremental",
    ];
    const readOnly = [
      "bun x tsc --noEmit -p .",
      "bun x tsc --noEmit",
      "bun --smol x tsc --noEmit -p .",
      "tsc --noEmit -p .",
      "tsc --noEmit",
      "tsc --noEmit --strict",
      "tsc --noEmit --pretty false",
      "bun x tsc --noEmit --skipLibCheck",
      "bun --smol x tsc --noEmit --skipLibCheck",
      "bun x tsc --noEmit -p tsconfig.json",
      "tsc --noEmit -p tsconfig.json",
      "tsc --noEmit --project tsconfig.json",
      "bun x tsc --noEmit --project .",
      "tsc --noEmit --listFiles",
      "bun x tsc --noEmit --noUnusedLocals",
    ];

    const badNotReadOnly = notReadOnly.filter((cmd) => classifyCommand(cmd, ctx).readOnly);
    const badReadOnly = readOnly.filter((cmd) => !classifyCommand(cmd, ctx).readOnly);
    expect({ badNotReadOnly, badReadOnly }).toEqual({ badNotReadOnly: [], badReadOnly: [] });

    const opaque = [
      "bun --smol x agent-browser snapshot",
      "bun --smol x eslint .",
      "bun --env-file .env x agent-browser snapshot",
      "bun --cwd sub x foo",
    ];
    const nonOpaque = opaque.filter((cmd) => classifyCommand(cmd, ctx).effectClass !== "opaque");
    expect(nonOpaque).toEqual([]);
  });
});
