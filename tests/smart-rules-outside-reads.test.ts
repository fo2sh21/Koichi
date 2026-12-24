import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { smartGate, type SmartGate } from "./smart-gate-fixture.ts";

let g: SmartGate;
const savedPath = process.env["PATH"];

// Commands missing from PATH are refused before any rule runs, and CI has no rg.
beforeAll(() => {
  g = smartGate();
  const bin = join(g.outside, "bin");
  mkdirSync(bin);
  for (const name of ["rg", "rg.exe"]) {
    writeFileSync(join(bin, name), "stub");
    chmodSync(join(bin, name), 0o755);
  }
  process.env["PATH"] = `${bin}${delimiter}${savedPath ?? ""}`;
});
afterAll(() => {
  if (savedPath === undefined) delete process.env["PATH"];
  else process.env["PATH"] = savedPath;
  g.close();
});

describe("a command that only reads outside the project", () => {
  for (const command of ["cat ../other/f.txt", "ls ../other", "find ../other -name f", "rg x ../other", "uniq ../other/f.txt", "cat a.txt && head ../other/f.txt"]) {
    test(`${command}: a person in build, the reviewer in smart, allowed in auto`, () => {
      expect(g.cmd(command)).toEqual({ build: "person", smart: "reviewer", auto: "allow" });
    });
  }

  test("an outside cwd counts as an outside read too", () => {
    expect(g.all("run_cmd", { command: "cat f.txt", cwd: g.outside })).toEqual({ build: "person", smart: "reviewer", auto: "allow" });
  });
});

describe("a command that can write outside still asks a person in smart", () => {
  for (const command of [
    "cp a.txt ../other/b.txt",
    "tee ../other/t.txt",
    "sort -o ../other/s.txt a.txt",
    "sort -ro ../other/s.txt a.txt",
    "uniq a.txt ../other/u.txt",
    "find ../other -delete",
    "find ../other -exec rm {} +",
    "tree -o ../other/t.txt",
    "rg --hostname-bin=x x ../other",
    "head ../other/f.txt && cp a.txt ../other/b.txt",
    "cat ../other/f.txt && npx y",
    "cat ../other/f.txt | sh",
  ]) {
    test(command, () => {
      expect(g.cmd(command)).toEqual({ build: "person", smart: "person", auto: "allow" });
    });
  }

  for (const background of ["run", "detached"]) {
    test(`an outside read left running (${background})`, () => {
      expect(g.all("run_cmd", { command: "tail -f ../other/f.txt", background }).smart).toBe("person");
    });
  }
});

describe("filters that write are not reads", () => {
  for (const command of ["sort -ro s.txt a.txt", "sort --outp=s.txt a.txt", "sort --compress-program=x a.txt", "uniq a.txt u.txt"]) {
    test(`${command} is refused in plan`, () => {
      expect(g.verdict("run_cmd", { command }, { mode: "plan" })).toBe("deny");
    });
  }
  for (const command of ["sort -rn a.txt", "sort -k 2 a.txt", "sort -t o a.txt", "uniq -c a.txt"]) {
    test(`${command} is allowed in plan`, () => {
      expect(g.verdict("run_cmd", { command }, { mode: "plan" })).toBe("allow");
    });
  }
});
