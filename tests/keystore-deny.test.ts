import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { recordAlwaysAllowGrant } from "../src/gateway/grants.ts";
import { optsOf, scratch as makeScratch, withKeyDir, withPath } from "./keystore-fixture.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
  if (savedKeyDir === undefined) delete process.env.KOICHI_KEY_DIR;
  else process.env.KOICHI_KEY_DIR = savedKeyDir;
});

const savedKeyDir = process.env.KOICHI_KEY_DIR;

const STUBS = [
  "git",
  "bun",
  "node",
  "python",
  "python3",
  "py",
  "perl",
  "ruby",
  "deno",
  "cmdkey",
  "security",
  "secret-tool",
  "powershell",
  "pwsh",
  "vaultcmd",
  "rundll32",
  "gdbus",
  "dbus-send",
  "busctl",
  "kwallet-query",
  "kwalletcli",
  "sh",
  "bash",
  "cmd",
  "env",
  "nice",
  "timeout",
  "xargs",
];

function scratch() {
  return makeScratch(dirs, STUBS, "lma-ksdeny-");
}

const DENIED = [
  "vaultcmd /list",
  "vaultcmd /listcreds:Windows Credentials",
  "rundll32 keymgr.dll,KRShowKeyMgr",
  "powershell -c Get-StoredCredential",
  "powershell -c \"[Windows.Security.Credentials.PasswordVault]::new()\"",
  "powershell -c PASSWORDVAULT",
  "pwsh -c CredRead foo",
  "powershell -c CredEnum foo",
  "powershell -EncodedCommand aGVsbG8=",
  "pwsh -enc aGVsbG8=",
  "pwsh -e aGVsbG8=",
  "security find-generic-password -a foo",
  "security find-internet-password -s foo",
  "security find-certificate -p foo",
  "security export -k login.keychain",
  "security dump-keychain",
  "security -i",
  "secret-tool lookup foo bar",
  "secret-tool search foo bar",
  "gdbus call --session --dest org.freedesktop.secrets --object-path /org/freedesktop/secrets foo",
  "dbus-send --session --dest=org.freedesktop.secrets /org/freedesktop/secrets foo",
  "busctl --user get-property org.freedesktop.secrets /foo bar baz",
  "kwallet-query -l kdewallet",
  "kwalletcli -f Passwords -e foo",
  "bun -e Bun.secrets.get('a','b')",
  "node --eval require('keytar').getPassword('a','b')",
  "node -p PasswordVault",
  "deno eval secrets.get('x')",
  "python -c import keyring",
  "python3 -c import keyring",
  "py -c import keyring",
  "ruby -e \"Keyring['x']\"",
  "perl -e CredRead()",
  "cmd /c vaultcmd /list",
  "cmd.exe /c vaultcmd /list",
  'sh -c "secret-tool lookup a b"',
  'bash -c "secret-tool lookup a b"',
  'pwsh -Command "secret-tool lookup a b"',
  "powershell -Command Get-StoredCredential",
  "env FOO=1 secret-tool lookup a b",
  "env -u FOO secret-tool lookup a b",
  "nice secret-tool lookup a b",
  "nice -n 5 secret-tool lookup a b",
  "timeout 10 secret-tool lookup a b",
  "git status | xargs secret-tool lookup a b",
  "env nice secret-tool lookup a b",
  "cmd /c powershell -EncodedCommand aGVs",
];

const BUILD_ALLOWED = [
  "cmdkey",
  "vaultcmd",
  "security list-keychains",
  "security find-certificate",
  "bun test",
  "node scripts/app.js",
  "secret-tool --help",
  "timeout /t 5",
];

const BUILD_ASK_NOT_DENY = [
  "rundll32 foo.dll,Bar",
  'python -c "print(1)"',
  'powershell -c "Get-Process"',
  'sh -c "echo hello"',
];

describe("keystore denies", () => {
  test("every added route is denied with the keystore reason", () => {
    const { root, bin, stateDir, keyDir } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const opts = optsOf(root, stateDir, db);
      withKeyDir(keyDir, () => {
        withPath(bin, () => {
          for (const cmd of DENIED) {
            const v = check("run_cmd", { command: cmd }, opts);
            expect([cmd, v.verdict]).toEqual([cmd, "deny"]);
            if (v.verdict === "deny") expect(v.reason).toContain("keystore");
          }
        });
      });
    } finally {
      db.close();
    }
  });

  test("look-alikes stay out of the kernel deny", () => {
    const { root, bin, stateDir, keyDir } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const opts = optsOf(root, stateDir, db);
      withKeyDir(keyDir, () => {
        withPath(bin, () => {
          for (const cmd of BUILD_ALLOWED) {
            expect([cmd, check("run_cmd", { command: cmd }, opts).verdict]).toEqual([cmd, "allow"]);
          }
          for (const cmd of BUILD_ASK_NOT_DENY) {
            const v = check("run_cmd", { command: cmd }, opts);
            expect([cmd, v.verdict]).toEqual([cmd, "ask"]);
          }
        });
      });
    } finally {
      db.close();
    }
  });

  test("auto tier with an allow-all grant still denies keystore reads and allows look-alikes", () => {
    const { root, bin, stateDir, keyDir } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const base = optsOf(root, stateDir, db);
      const registry = base.registry;
      recordAlwaysAllowGrant(db, "r", registry.version);
      const opts = optsOf(root, stateDir, db, { autoTier: true });
      withKeyDir(keyDir, () => {
        withPath(bin, () => {
          for (const cmd of DENIED) {
            const v = check("run_cmd", { command: cmd }, opts);
            expect([cmd, v.verdict]).toEqual([cmd, "deny"]);
            if (v.verdict === "deny") expect(v.reason).toContain("keystore");
          }
          for (const cmd of [...BUILD_ALLOWED, ...BUILD_ASK_NOT_DENY]) {
            expect([cmd, check("run_cmd", { command: cmd }, opts).verdict]).toEqual([cmd, "allow"]);
          }
        });
      });
    } finally {
      db.close();
    }
  });
});
