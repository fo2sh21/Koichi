import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { optsOf, scratch, withKeyDir, withPath } from "./keystore-fixture.ts";

const dirs: string[] = [];
const STUBS = ["sh", "bash", "cmd", "powershell", "java", "mvn", "tool", "gc"];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function verdict(s: { root: string; stateDir: string; bin: string }, command: string) {
  const db = openLog(":memory:");
  startRun(db, "r");
  try {
    return withPath(s.bin, () => check("run_cmd", { command }, optsOf(s.root, s.stateDir, db)));
  } finally {
    db.close();
  }
}

describe("single-dash options with = values", () => {
  test("normal relative values are not refused, directly or inside a shell", () => {
    const s = scratch(dirs, STUBS, "wrapped-dash-allow-");
    const commands = [
      `java -Dconfig=app.db -jar app.jar`,
      `mvn -Ddb=test.db test`,
      `tool -x=app.db`,
      `sh -c "java -Dconfig=app.db -jar app.jar"`,
      `sh -c "mvn -Ddb=test.db test"`,
      `cmd /c "java -Dconfig=app.db -jar app.jar"`,
      `powershell -Command "java -Dconfig=app.db -jar app.jar"`,
    ];
    withKeyDir(s.keyDir, () => {
      for (const command of commands) {
        const v = verdict(s, command);
        expect({ command, verdict: v.verdict }).not.toMatchObject({ verdict: "deny" });
      }
    });
  });

  test("relative secret names and key folder paths are refused, directly and inside a shell", () => {
    const s = scratch(dirs, [...STUBS, "age"], "wrapped-dash-relative-");
    const key = relative(s.root, join(s.keyDir, "program-abc")).replace(/\\/g, "/");
    const plain = [`age -i=id_rsa`, `tool -k=.env`, `tool -k=certs/server.pem`, `tool -k=.ssh/app.db`, `tool -k=${key}`, `tool -k=${key}.db`];
    withKeyDir(s.keyDir, () => {
      for (const command of [...plain, ...plain.map((c) => `bash -c "${c}"`), `bash -c "tool -x=app.db"`]) {
        const v = verdict(s, command);
        expect({ command, verdict: v.verdict, reason: v.reason }).toEqual({
          command,
          verdict: "deny",
          reason: "secret path refused",
        });
      }
    });
  });

  test("no-dash, double-dash and colon values are still refused", () => {
    const s = scratch(dirs, STUBS, "wrapped-dash-keep-");
    const key = join(s.keyDir, "program-abc").replace(/\\/g, "/");
    const commands = [
      `sh -c "tool if=${key}"`,
      `sh -c "tool x=${key}"`,
      `sh -c "tool --config=${key}"`,
      `powershell -Command "gc -Path:${key}"`,
    ];
    withKeyDir(s.keyDir, () => {
      for (const command of commands) {
        const v = verdict(s, command);
        expect({ command, verdict: v.verdict, reason: v.reason }).toEqual({
          command,
          verdict: "deny",
          reason: "secret path refused",
        });
      }
    });
  });

  test("single-dash options with an absolute key path are still refused, directly and in a shell", () => {
    const s = scratch(dirs, STUBS, "wrapped-dash-deny-");
    const key = join(s.keyDir, "program-abc");
    const k = key.replace(/\\/g, "/");
    const commands = [
      `java -Dx=${k} -jar app.jar`,
      `tool -x=${k}`,
      `sh -c "java -Dx=${k} -jar app.jar"`,
      `bash -c "tool -x=${k}"`,
      `powershell -Command "java -Dx=${k} -jar app.jar"`,
      `cmd /c "java -Dx=${k} -jar app.jar"`,
    ];
    withKeyDir(s.keyDir, () => {
      for (const command of commands) {
        const v = verdict(s, command);
        expect({ command, verdict: v.verdict, reason: v.reason }).toEqual({
          command,
          verdict: "deny",
          reason: "secret path refused",
        });
      }
    });
  });

  test("single-dash options with a home path in the key folder are refused", () => {
    const s = scratch(dirs, STUBS, "wrapped-dash-home-");
    const rel = `.koichi-m77-dash-${process.pid}-${Date.now()}`;
    const keyDir = join(homedir(), rel, "keys");
    const commands = [
      `java -Dx=~/${rel}/keys/program-abc -jar app.jar`,
      `tool -x=~/${rel}/keys/program-abc`,
      `bash -c 'java -Dx=~/${rel}/keys/program-abc -jar app.jar'`,
      `sh -c 'tool -x=\${HOME}/${rel}/keys/program-abc'`,
      `bash -c 'tool -x=$USERPROFILE/${rel}/keys/program-abc'`,
      `bash -c 'a=("\${USERPROFILE}/${rel}/keys/program-abc"); cat "\${a[0]}"'`,
      `powershell -Command '$a="$env:HOME/${rel}/keys/program-abc"; gc $a'`,
      `powershell -Command '$a="\${env:USERPROFILE}/${rel}/keys/program-abc"; gc $a'`,
      `powershell -Command '$a="x"; tool -x=$env:USERPROFILE/${rel}/keys/program-abc'`,
    ];
    withKeyDir(keyDir, () => {
      for (const command of commands) {
        const v = verdict(s, command);
        expect({ command, verdict: v.verdict, reason: v.reason }).toEqual({
          command,
          verdict: "deny",
          reason: "secret path refused",
        });
      }
    });
  });
});
