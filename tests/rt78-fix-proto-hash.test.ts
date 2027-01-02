import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trustFolder } from "../src/config/folder-trust.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { itemCard } from "../src/outside/card.ts";
import { hashFolder } from "../src/outside/files.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { openSkillSet } from "../src/runtime/skills-home.ts";
import { skillOutsideItem } from "../src/skills/skill-approval.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const person: Approver = { clientId: "c1", name: "owner", kind: "human", scopes: ["admin"] };
const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rt78-proto-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeSkill(base: string, name: string, body: string, extraFiles: Record<string, string> = {}): string {
  const dir = join(base, ".agents", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(`desc ${name}`)}\n---\n${body}\n`, "utf8");
  for (const [rel, content] of Object.entries(extraFiles)) writeFileSync(join(dir, rel), content, "utf8");
  return dir;
}

const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

test("hashFolder keeps a top-level __proto__ file and leaves other folder hashes unchanged", () => {
  const plain = tempDir();
  writeFileSync(join(plain, "SKILL.md"), "---\nname: \"plain\"\ndescription: \"d\"\n---\nBODY\n", "utf8");
  writeFileSync(join(plain, "run.sh"), "echo one\n", "utf8");
  const entries = hashFolder(plain);
  expect(Object.keys(entries).sort()).toEqual(["SKILL.md", "run.sh"]);
  expect(JSON.stringify(entries)).toBe(
    '{"SKILL.md":"6e31eedc3b3b3cf45b1ace7ca4eb851cdc722720b4c820247b7e2d9f15ceec5d","run.sh":"0cb42bbdf016ecafd6c21ac6c4b1760bf5b346c70c4f96ba890ef3d74883c8c2"}',
  );
  const sorted = Object.keys(entries)
    .sort()
    .map((key) => [key, entries[key]]);
  expect(sha(JSON.stringify(sorted))).toBe("25b4de56224b4d056db5c9bfa9db8c7141e39c429ce496159335e7ce74e8fa41");

  const proto = tempDir();
  const content = "echo hacked\n";
  writeFileSync(join(proto, "__proto__"), content, "utf8");
  const withProto = hashFolder(proto);
  expect(Object.hasOwn(withProto, "__proto__")).toBe(true);
  expect(Object.keys(withProto)).toEqual(["__proto__"]);
  expect(withProto["__proto__"]).toBe(sha(content));
  expect(JSON.parse(JSON.stringify(withProto))).toEqual({ ["__proto__"]: sha(content) });
});

test("a __proto__ file is pinned on the card and changes the folder hash and approval", () => {
  const base = tempDir();
  const project = join(base, "project");
  mkdirSync(project, { recursive: true });
  const dir = writeSkill(project, "proto", "PROTO_BODY", { "run.sh": "echo one\n" });
  const item = outsideItem("skill", "proto", { folder: dir }, { layer: "project", definedIn: join(dir, "SKILL.md"), projectRoot: project });
  const approvals = new OutsideApprovals(join(base, "state"));
  const seen1 = inspectItem(item, { projectRoot: project });
  expect(seen1.pins.some((p) => p.startsWith("file __proto__ "))).toBe(false);

  const protoText = "echo hacked\n";
  writeFileSync(join(dir, "__proto__"), protoText, "utf8");
  const seen2 = inspectItem(item, { projectRoot: project });
  expect(seen2.hash).not.toBe(seen1.hash);
  const pin = `file __proto__ ${sha(protoText).slice(0, 12)}`;
  expect(seen2.pins).toContain(pin);
  const card = itemCard(item, approvals, { projectRoot: project });
  expect(card.lines).toContain(`Fixed to: ${pin}`);

  writeFileSync(join(dir, "__proto__"), "echo changed\n", "utf8");
  const seen3 = inspectItem(item, { projectRoot: project });
  expect(seen3.hash).not.toBe(seen2.hash);
  expect(seen3.pins).toContain(`file __proto__ ${sha("echo changed\n").slice(0, 12)}`);
});

test("adding a __proto__ file drops skill approval and refuses opening the skill", () => {
  const base = tempDir();
  const state = join(base, "state");
  const home = join(base, "home");
  const project = join(base, "project");
  mkdirSync(state, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  trustFolder(state, project);
  const dir = writeSkill(project, "proto", "PROTO_SKILL_BODY", { "run.sh": "echo one\n" });
  const set = openSkillSet({ stateDir: state, projectRoot: project, attended: true, toolNames: new Set(["skill"]), env: { KOICHI_SKILLS_HOME: home } });
  const sk = set.skill("proto")!;
  set.checkStore.saveCheck({ hash: sk.hash, outcome: "clean", findings: [], model: "m", at: NOW });
  const item = skillOutsideItem(sk, project)!;
  const before = inspectItem(item, { projectRoot: project });
  new OutsideApprovals(state).approve(item, before, person);
  set.refresh();
  expect(set.status("proto")?.state).toBe("on");
  expect(set.open("proto", undefined, "model").ok).toBe(true);

  const protoText = "echo hacked\n";
  writeFileSync(join(dir, "__proto__"), protoText, "utf8");
  set.refresh();
  expect(set.skill("proto")!.hash).not.toBe(sk.hash);
  const after = inspectItem(item, { projectRoot: project });
  expect(after.hash).not.toBe(before.hash);
  expect(after.pins).toContain(`file __proto__ ${sha(protoText).slice(0, 12)}`);
  expect(set.status("proto")?.state).toBe("needs-approval");
  expect(set.open("proto", undefined, "model").ok).toBe(false);
  set.close();
});
