import { expect, test } from "bun:test";
import { commandTaintsOutput } from "../src/tools/run_cmd/git-write-unwrap.ts";
import { keystoreDenyReason } from "../src/tools/run_cmd/keystore-deny.ts";

test("inner script stages are found past &, assignments and groups (#379)", () => {
  const hit = [
    "bash -c 'echo x & agent-browser snapshot'",
    'cmd /c "echo x & agent-browser snapshot"',
    "bash -c 'FOO=1 agent-browser snapshot'",
    "bash -c '(agent-browser snapshot)'",
    "bash -c '{ agent-browser snapshot; }'",
  ];
  const miss = [
    "bash -c 'grep agent-browser f 2>&1'",
    "bash -c 'ls &> agent-browser'",
    "bash -c 'echo \"x & agent-browser snapshot\"'",
    'git commit -m "x & agent-browser snapshot"',
  ];
  expect(hit.filter((c) => !commandTaintsOutput(c))).toEqual([]);
  expect(miss.filter(commandTaintsOutput)).toEqual([]);
});

test("the keystore check reads every stage of an inner script (#379)", () => {
  const read = "security find-generic-password -s x";
  expect(keystoreDenyReason(["bash", "-c", read])).not.toBeNull();
  expect(keystoreDenyReason(["bash", "-c", `echo a; ${read}`])).not.toBeNull();
  expect(keystoreDenyReason(["cmd", "/c", `echo a & ${read}`])).not.toBeNull();
  expect(keystoreDenyReason(["bash", "-c", "echo a; echo security"])).toBeNull();
});
