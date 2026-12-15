import { defaultRegistry } from "../../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openLog } from "../../src/core/event-log.ts";
import { SNAPSHOT_MAX_BYTES } from "../../src/core/store/packs.ts";
import { restoreSessionToCheckpoint } from "../../src/core/store/user-restore.ts";
import { cleanup, scratch, seedSession, tree, write, type Scratch, type Session } from "./fixtures.ts";

afterAll(cleanup);

const WIN = process.platform === "win32";

async function rewind(s: Scratch, sess: Session) {
  const db = openLog(s.dbPath);
  try {
    const res = await restoreSessionToCheckpoint(db, sess.sessionId, sess.target, { registry: defaultRegistry(), projectRoot: s.root, stateDir: s.stateDir });
    if (res === null) throw new Error("checkpoint has no tree");
    return res;
  } finally {
    db.close();
  }
}

async function expectRestored(s: Scratch, sess: Session) {
  const res = await rewind(s, sess);
  expect({ ok: res.ok, reason: res.reason }).toEqual({ ok: true, reason: undefined });
  expect(tree(s)).toBe(sess.targetTree);
  return res;
}

describe("torture: file system cases through a session rewind", () => {
  test("read-only files are restored", async () => {
    const s = scratch("ro");
    const sess = seedSession(
      s,
      (r) => {
        write(r, "a.txt", "target");
        write(r, "keep.txt", "keep");
        chmodSync(join(r, "keep.txt"), 0o444);
      },
      (r) => {
        write(r, "a.txt", "changed");
        chmodSync(join(r, "a.txt"), 0o444);
        chmodSync(join(r, "keep.txt"), 0o644);
        rmSync(join(r, "keep.txt"));
      },
    );
    await expectRestored(s, sess);
    expect(readFileSync(join(s.root, "a.txt"), "utf8")).toBe("target");
    expect(readFileSync(join(s.root, "keep.txt"), "utf8")).toBe("keep");
  });

  test.skipIf(!WIN)("a file held open without sharing blocks cleanly, then restores once released", async () => {
    const s = scratch("held");
    const sess = seedSession(
      s,
      (r) => write(r, "a.txt", "target"),
      (r) => write(r, "a.txt", "changed"),
    );
    const abs = join(s.root, "a.txt").replace(/'/g, "''");
    const holder = spawn("powershell", ["-NoProfile", "-Command", `$f=[System.IO.File]::Open('${abs}','Open','ReadWrite','None'); [Console]::Out.WriteLine('locked'); [Console]::Out.Flush(); Start-Sleep 60`], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      await new Promise<void>((res, rej) => {
        holder.stdout.on("data", (d) => String(d).includes("locked") && res());
        holder.on("exit", () => rej(new Error("holder exited early")));
      });
      const blocked = await rewind(s, sess);
      expect(blocked.ok).toBe(false);
      expect(blocked.reason).toMatch(/^cannot read a\.txt: open in another program/);
    } finally {
      holder.kill();
      await new Promise((res) => holder.on("close", res));
    }
    expect(readFileSync(join(s.root, "a.txt"), "utf8")).toBe("changed");
    await expectRestored(s, sess);
  }, 60_000);

  test("paths over 260 characters are restored", async () => {
    const s = scratch("long");
    const rel = [..."abcde"].map((c) => c.repeat(60)).join("/") + "/deep.txt";
    expect(join(s.root, rel).length).toBeGreaterThan(260);
    const sess = seedSession(
      s,
      (r) => write(r, rel, "deep target"),
      (r) => {
        write(r, rel, "deep changed");
        write(r, `${rel}.new`, "added");
      },
    );
    await expectRestored(s, sess);
    expect(readFileSync(join(s.root, ...rel.split("/")), "utf8")).toBe("deep target");
  });

  test("a case-only rename ends with exactly the old name", async () => {
    const s = scratch("case");
    const sess = seedSession(
      s,
      (r) => write(r, "Readme.md", "hi"),
      (r) => renameSync(join(r, "Readme.md"), join(r, "README.md")),
    );
    await expectRestored(s, sess);
    expect(readdirSync(s.root)).toEqual(["Readme.md"]);
  });

  test("a directory replaced by a file, and a file replaced by a directory", async () => {
    const s = scratch("swap");
    const sess = seedSession(
      s,
      (r) => {
        write(r, "x/inner.txt", "inner");
        write(r, "y", "plain file");
      },
      (r) => {
        rmSync(join(r, "x"), { recursive: true });
        write(r, "x", "now a file");
        rmSync(join(r, "y"));
        write(r, "y/nested/z.txt", "now a dir");
      },
    );
    await expectRestored(s, sess);
    expect(readFileSync(join(s.root, "x", "inner.txt"), "utf8")).toBe("inner");
    expect(statSync(join(s.root, "y")).isFile()).toBe(true);
  });

  test("junctions and symlinks inside the root are kept and never written through", async () => {
    const s = scratch("links");
    const outside = join(s.base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "o.txt"), "outside");
    let fileLink = true;
    const sess = seedSession(
      s,
      (r) => {
        write(r, "a.txt", "target");
        symlinkSync(outside, join(r, "jn"), "junction");
        try {
          symlinkSync(join(r, "a.txt"), join(r, "a-link.txt"), "file");
        } catch {
          fileLink = false;
        }
      },
      (r) => {
        write(r, "a.txt", "changed");
        writeFileSync(join(outside, "o.txt"), "outside edited");
        writeFileSync(join(outside, "new.txt"), "new outside");
      },
    );
    await expectRestored(s, sess);
    expect(readFileSync(join(s.root, "a.txt"), "utf8")).toBe("target");
    expect(lstatSync(join(s.root, "jn")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(outside, "o.txt"), "utf8")).toBe("outside edited");
    expect(existsSync(join(outside, "new.txt"))).toBe(true);
    if (fileLink) expect(lstatSync(join(s.root, "a-link.txt")).isSymbolicLink()).toBe(true);
  });

  test("CRLF content and a missing final newline come back byte for byte", async () => {
    const s = scratch("crlf");
    const bytes = Buffer.from("one\r\ntwo\r\nmixed\nend", "utf8");
    const sess = seedSession(
      s,
      (r) => write(r, "w.txt", bytes),
      (r) => write(r, "w.txt", "one\ntwo\nmixed\nend\n"),
    );
    await expectRestored(s, sess);
    expect(readFileSync(join(s.root, "w.txt")).equals(bytes)).toBe(true);
  });

  test("a file exactly at the size cap is restored; one byte over is left alone", async () => {
    const s = scratch("cap");
    const at = Buffer.alloc(SNAPSHOT_MAX_BYTES, 7);
    at[0] = 1;
    const over = Buffer.alloc(SNAPSHOT_MAX_BYTES + 1, 9);
    const sess = seedSession(
      s,
      (r) => {
        write(r, "at.bin", at);
        write(r, "over.bin", over);
      },
      (r) => {
        write(r, "at.bin", Buffer.alloc(SNAPSHOT_MAX_BYTES, 8));
        write(r, "over.bin", Buffer.alloc(SNAPSHOT_MAX_BYTES + 1, 5));
      },
    );
    const res = await rewind(s, sess);
    expect(res.ok).toBe(true);
    expect(readFileSync(join(s.root, "at.bin")).equals(at)).toBe(true);
    expect(readFileSync(join(s.root, "over.bin"))[0]).toBe(5);
  }, 60_000);
});
