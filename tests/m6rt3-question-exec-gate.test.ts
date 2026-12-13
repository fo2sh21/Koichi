import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTask, type GraphSpawn } from "../evals/graph/run-task.ts";

const FRAG = ["MAGIC", "TOKEN", "xyz"].join("-");

function execLine(text: string): string {
  return JSON.stringify({ method: "event", params: { sessionId: "s1", item: { type: "assistant_message", text } } });
}

test("killed question exec with matching answer fragment is not success", async () => {
  const root = mkdtempSync(join(tmpdir(), "m6rt3-qexec-"));
  try {
    const wsDir = join(root, "ws");
    const stateDir = join(root, "state");
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const source = join(root, "user.json");
    writeFileSync(source, JSON.stringify({ providers: {} }));
    const spawn: GraphSpawn = async (argv) => {
      if (argv.includes("exec")) return { exitCode: 1, stdout: `${execLine(`the answer is ${FRAG}`)}\n`, stderr: "killed", timedOut: true };
      if (argv.includes("doctor")) return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
      if (argv[0] === "git") return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    };
    const r = await runTask({
      task: {
        id: "t", repo: "r", kind: "question", prompt: "p", refQuestion: false,
        gold: { files: ["a.ts"] }, timeoutSec: 60, answer: { mustInclude: [FRAG] },
      },
      arm: { id: "fold", label: "f", config: {}, env: {} },
      runIndex: 0, baseDir: root, commit: "abc", taskDir: join(root, "task"),
      stateDir, harnessRoot: root, shared: [], wsSetup: [], harnessCommit: "test",
      spawn, sourceConfigPath: source,
      makeWorkspace: async () => ({ dir: wsDir, junctions: [], notes: [] }),
    });
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBe(1);
    expect(r.success).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
