import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
import { programWriteTargets } from "../src/tools/run_cmd/write-programs.ts";
import { smartGate } from "./smart-gate-fixture.ts";

const PROGRAMS = ["sed", "perl", "gawk", "truncate", "chmod", "chown", "mv", "prettier", "eslint", "tar"];
const PERSON = { build: "person", smart: "person", auto: "allow" } as const;
const ALLOW = { build: "allow", smart: "allow", auto: "allow" } as const;

let g: ReturnType<typeof smartGate>;
let savedPath: string | undefined;

beforeAll(() => {
  g = smartGate();
  const bin = join(g.outside, "bin");
  mkdirSync(bin);
  for (const name of PROGRAMS) {
    for (const file of [name, `${name}.exe`]) {
      writeFileSync(join(bin, file), "stub");
      chmodSync(join(bin, file), 0o755);
    }
  }
  savedPath = process.env["PATH"];
  process.env["PATH"] = `${bin}${delimiter}${savedPath ?? ""}`;
});

afterAll(() => {
  if (savedPath === undefined) delete process.env["PATH"];
  else process.env["PATH"] = savedPath;
  g.close();
});

const edits = (file: string): string[] => [
  `sed -i s/x/y/ ${file}`,
  `sed -Ei s/x/y/ ${file}`,
  `sed --in-place s/x/y/ ${file}`,
  `sed --in-pl s/x/y/ ${file}`,
  `sed -i.bak s/x/y/ ${file}`,
  `sed -i -e s/x/y/ ${file}`,
  `perl -i -pe s/x/y/ ${file}`,
  `gawk -i inplace "{print}" ${file}`,
  `truncate -s 0 ${file}`,
  `chmod 600 ${file}`,
  `chown me ${file}`,
  `mv ${file} moved.txt`,
  `prettier --write ${file}`,
  `eslint --fix ${file}`,
];

test("edits outside the project ask a person", () => {
  for (const command of [...edits("../other/f.txt"), "perl -pi -e s/x/y/ ../other/f.txt", "tar cf ../other/o.tar a.txt", "tar cfv ../other/o.tar a.txt"]) {
    expect({ command, ...g.cmd(command) }).toEqual({ command, ...PERSON });
  }
});

test("edits to files that run code ask a person", () => {
  for (const file of [".git/hooks/pre-commit", ".vscode/tasks.json"]) {
    for (const command of edits(file)) {
      expect({ command, ...g.cmd(command) }).toEqual({ command, ...PERSON });
    }
  }
});

test("the same edits inside the project do not ask", () => {
  for (const command of [...edits("a.txt"), "prettier --write .", "eslint --fix .", "mv a.txt b.txt", "tar cf o.tar a.txt", "tar xf a.tar"]) {
    expect({ command, ...g.cmd(command) }).toEqual({ command, ...ALLOW });
  }
});

test("an edit in a folder the person already allowed is not outside", () => {
  const classify = (extraRoots: string[]) => classifyCommand("sed -i s/x/y/ ../other/f.txt", { projectRoot: g.root, extraRoots });
  expect(classify([]).outsideWrite).toBe(true);
  expect(classify([]).outsideReadOnly).toBeUndefined();
  expect(classify([g.outside]).outsideWrite).toBe(false);
});

test("reading a hook file does not ask", () => {
  expect(g.cmd("sed -n p .git/hooks/pre-commit")).toEqual(ALLOW);
});

test("gawk names only the files it edits in place", () => {
  const paths = (...argv: string[]): string[] => programWriteTargets("gawk", ["gawk", ...argv]).map((t) => t.path);
  expect(paths("-i", "inplace", "/x/", "a.txt", "b.txt")).toEqual(["a.txt", "b.txt"]);
  expect(paths("--include=inplace", "-f", "p.awk", "a.txt")).toEqual(["a.txt"]);
  expect(paths("-v", "n=1", "/x/", "a.txt")).toEqual([]);
});
