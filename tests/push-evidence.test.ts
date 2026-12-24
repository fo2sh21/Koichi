import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { effectivePermissions } from "../src/gateway/permissions/effective.ts";
import { callStateDigest } from "../src/gateway/review/state-digest.ts";
import { gatherEvidence } from "../src/gateway/review/index.ts";
import { reviewerRun } from "./reviewer-run-fixture.ts";

let f: ReturnType<typeof reviewerRun>;
const git = (...args: string[]) => {
  const p = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: f.root, encoding: "utf8" });
  if (p.status !== 0) throw new Error(p.stderr);
  return p.stdout.trim();
};
const commit = (name: string, subject: string) => {
  writeFileSync(join(f.root, name), subject);
  git("add", name);
  git("commit", "-q", "-m", subject);
};
const call = (command: string) => ({ tool: "run_cmd", args: { command }, abs: undefined, scope: { projectRoot: f.root, allowedRoots: [], stateDir: join(f.base, "state") } });
const push = (command: string) => gatherEvidence(call(command));
const textOf = (command: string) => push(command).sections.map((s) => s.text).join("\n");

beforeEach(() => {
  f = reviewerRun();
  git("init", "-q", "-b", "main");
  commit("sent.txt", "Already sent");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  // Nothing listens here: a lookup that contacted the remote would fail or hang.
  git("remote", "add", "origin", ["https://someone:", "hunter2hunter2", "@127.0.0.1:9/repo.git"].join(""));
  commit("new.txt", "Add the new part");
});
afterEach(() => f.close());

describe("what a push would send", () => {
  test("the remote, the branch and only the commits not sent yet, without the login in the address", () => {
    const text = textOf("git push origin main");
    expect(text).toContain("https://127.0.0.1:9/repo.git");
    expect(text).not.toContain("hunter2");
    expect(text).toContain("Current branch: main");
    expect(text).toContain("Add the new part");
    expect(text).toContain("new.txt");
    expect(text).not.toContain("Already sent");
    expect(push("git push origin main")).toMatchObject({ publishes: true, sendsOut: true, gaps: [] });
  });

  test("a push hidden behind another command is described too", () => {
    expect(textOf("git status && git push")).toContain("Add the new part");
  });

  test("a new commit changes the fingerprint, so an old yes no longer fits", () => {
    const before = callStateDigest(call("git push origin main"));
    expect(callStateDigest(call("git push origin main"))).toBe(before);
    commit("later.txt", "Slipped in later");
    expect(callStateDigest(call("git push origin main"))).not.toBe(before);
  });

  test("a push of everything changes with any other branch", () => {
    git("branch", "side");
    const before = callStateDigest(call("git push --all origin"));
    git("branch", "-f", "side", "HEAD~1");
    expect(callStateDigest(call("git push --all origin"))).not.toBe(before);
  });

  test("a changed remote address changes the fingerprint", () => {
    const before = callStateDigest(call("git push origin main"));
    git("remote", "set-url", "origin", "https://127.0.0.1:9/other.git");
    expect(callStateDigest(call("git push origin main"))).not.toBe(before);
  });

  test("what cannot be looked up is named as a gap", () => {
    expect(push("git push origin nope").gaps.join()).toContain("nope");
    expect(push("git -c http.proxy=x push").gaps.join()).toContain("changes git settings");
    expect(push("git --git-dir=elsewhere push").gaps.join()).toContain("changes git settings");
    expect(push("git -C .. push").gaps.join()).toContain("outside the folders");
  });

  test("a folder that is not a repository says so", () => {
    mkdirSync(join(f.base, "plain"), { recursive: true });
    const e = gatherEvidence({ ...call("git push"), scope: { projectRoot: join(f.base, "plain"), allowedRoots: [] } });
    expect(e.gaps.join()).toContain("HEAD");
  });
});

describe("the reviewer and a push", () => {
  const permissions = effectivePermissions({ reviewer: { fewerStops: true } }, undefined);
  const pushTurns = [[{ name: "run_cmd", args: { command: "git push origin main" } }]];

  test("an allow without a request for it is held", async () => {
    await f.run("p", pushTurns, [{ verdict: "allow", reason: "fine" }], { permissions });
    const [seen] = f.payloads("p", "approval.reviewed");
    expect(seen).toMatchObject({ verdict: "ask", reason: "not clearly asked for: fine" });
    expect(f.reviews[0]!.input).toContain("Add the new part");
  });
});
