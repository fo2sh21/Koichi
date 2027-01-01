import { expect, test } from "bun:test";
import { koichiMain } from "../src/runtime/koichi-main.ts";

test("koichi --help mentions mcp-serve next to connect", async () => {
  const origLog = console.log;
  let text = "";
  console.log = (...args: unknown[]) => {
    text += args.map(String).join(" ") + "\n";
  };
  let code = -1;
  try {
    code = await koichiMain(["--help"]);
  } finally {
    console.log = origLog;
  }
  expect(code).toBe(0);
  expect(text).toContain("mcp-serve");
  expect(text).toContain("--program <name>");
  const lines = text.split("\n");
  const connectLine = lines.findIndex((line) => line.includes("connect <name>"));
  const serveLine = lines.findIndex((line) => line.includes("mcp-serve"));
  expect(Math.abs(serveLine - connectLine)).toBe(1);
});
