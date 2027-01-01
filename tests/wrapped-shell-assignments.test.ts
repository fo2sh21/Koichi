import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { optsOf, scratch, withKeyDir, withPath } from "./keystore-fixture.ts";

const dirs: string[] = [];
const STUBS = ["sh", "bash", "cmd", "npm", "node", "cat", "env", "export", "declare", "typeset", "local", "readonly", "set", "powershell", "dd", "tool"];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("wrapped shell variable assignments are not paths", () => {
  test("ordinary assignments and export/declare/env/set values are not refused", () => {
    const s = scratch(dirs, STUBS, "wrapped-assign-allow-");
    const allowed = [
      `sh -c "export DATABASE_URL=postgres://localhost/app.db && npm start"`,
      `sh -c "export SESSION_SECRET=foo.key && node server.js"`,
      `sh -c "export CERT=cert.pem && npm test"`,
      `cmd /c "set DATABASE_URL=postgres://localhost/app.db&& npm start"`,
      `sh -c "DATABASE_URL=app.db npm start"`,
      `sh -c "export CERT=cert.pem && npm start"`,
      `sh -c "declare CERT=cert.pem && npm start"`,
      `sh -c "typeset CERT=cert.pem && npm start"`,
      `sh -c "local CERT=cert.pem && npm start"`,
      `sh -c "readonly CERT=cert.pem && npm start"`,
      `sh -c "env CERT=cert.pem npm test"`,
      `cmd /c "set "CERT=cert.pem" && npm test"`,
    ];
    for (const command of allowed) {
      const db = openLog(":memory:");
      startRun(db, "r");
      try {
        const v = withKeyDir(s.keyDir, () => withPath(s.bin, () => check("run_cmd", { command }, optsOf(s.root, s.stateDir, db))));
        expect({ command, verdict: v.verdict, reason: v.reason }).not.toMatchObject({ verdict: "deny" });
      } finally {
        db.close();
      }
    }
  });

  test("command operands, option values and redirects reading the key are still refused", () => {
    const s = scratch(dirs, STUBS, "wrapped-assign-deny-");
    const key = join(s.keyDir, "agent.key");
    const refused = [
      `sh -c "dd if=${key}"`,
      `sh -c "tool --config=${key}"`,
      `sh -c "tool x=${key}"`,
      `sh -c "FOO=1 cat ${key}"`,
      `sh -c "env FOO=1 cat ${key}"`,
      `sh -c "export A=b && cat ${key}"`,
      `sh -c "export A=$(cat ${key})"`,
      `sh -c "A=1 < ${key}"`,
      `sh -c "${key}"`,
      `powershell -Command "gc -Path:${key}"`,
    ];
    for (const command of refused) {
      const db = openLog(":memory:");
      startRun(db, "r");
      try {
        const v = withKeyDir(s.keyDir, () => withPath(s.bin, () => check("run_cmd", { command }, optsOf(s.root, s.stateDir, db))));
        expect({ command, verdict: v.verdict }).toMatchObject({ verdict: "deny" });
      } finally {
        db.close();
      }
    }
  });
});
