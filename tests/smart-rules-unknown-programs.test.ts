import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
import { smartGate, type SmartGate } from "./smart-gate-fixture.ts";

const PROGRAMS = ["patch", "split", "gzip", "yq", "ruff", "black", "gofmt", "clang-format", "time", "mytool", "node", "python", "cp"];
const REVIEW = { build: "person", smart: "reviewer", auto: "allow" } as const;
const PERSON = { build: "person", smart: "person", auto: "allow" } as const;
const ALLOW = { build: "allow", smart: "allow", auto: "allow" } as const;

let g: SmartGate;
const oldPath = process.env.PATH;
beforeAll(() => {
  g = smartGate();
  const bin = join(g.root, "..", "bin");
  mkdirSync(bin);
  for (const name of PROGRAMS) writeFileSync(join(bin, process.platform === "win32" ? `${name}.exe` : name), "", { mode: 0o755 });
  process.env.PATH = `${bin}${delimiter}${oldPath ?? ""}`;
});
afterAll(() => {
  process.env.PATH = oldPath;
  g.close();
});

const check = (commands: string[], answer: Record<string, string>): void => {
  for (const command of commands) expect({ command, ...g.cmd(command) }).toEqual({ command, ...answer } as never);
};

test("a program Koichi cannot parse goes to the reviewer when it names an outside path", () => {
  check(
    [
      "patch ../other/f.txt fix.diff",
      "split a.txt ../other/part-",
      "gzip ../other/f.txt",
      "yq -i .a=1 ../other/f.yaml",
      "ruff check --fix ../other",
      "black ../other/x.py",
      "gofmt -w ../other/x.go",
      "clang-format -i ../other/x.c",
      "time sed -i s/x/y/ ../other/f.txt",
      "mytool --dest=../other/x",
      "mytool -d../other/x",
      "mytool ~/x",
      "mytool dest=../other/x",
      `mytool ${g.outside.replaceAll("\\", "/")}/x`,
      "node ../other/x.js",
      "node ../other/x.js src/runtime/cli.ts --state-dir ../other/s",
      "node ../other/src/runtime/cli.ts --state-dir ../other/s",
      "python gen.py ../other/out.txt",
    ],
    REVIEW,
  );
});

test("the same programs inside the project, and arguments that are not outside paths, do not ask", () => {
  check(
    ["patch a.txt fix.diff", "ruff check --fix .", "black src/x.py", "mytool --url=http://example.test/../x", "mytool /dev/null", "mytool /nosuchswitch", "mytool @scope/name", "node x.js a/b"],
    ALLOW,
  );
});

test("a known outside write still waits for the person, alone or beside an unknown program", () => {
  check(["cp a.txt ../other/b.txt", "mytool --out=../other/x", "mytool ../other/x && cp a.txt ../other/b.txt"], PERSON);
});

test("an outside folder the person already allowed is not outside", () => {
  const classify = (extraRoots: string[]) => classifyCommand("mytool ../other/x", { projectRoot: g.root, extraRoots });
  expect(classify([])).toMatchObject({ outsideWrite: true, outsideUnclear: true });
  expect(classify([g.outside]).outsideWrite).toBe(false);
});
