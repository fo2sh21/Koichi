import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { lockReplayPath } from "../evals/context/replay-lock.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "rt5-lock-"));
}

test("unlock does not remove a lock that holds another owner's record", async () => {
  const root = tempDir();
  const lock = `${join(root, "ws")}.replay-lock`;
  const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 30000)"], {
    stdout: "ignore",
    stderr: "ignore",
  });
  try {
    const unlock = await lockReplayPath(join(root, "ws"), 20);
    const other = `${child.pid} other-owner`;
    writeFileSync(lock, other);
    unlock();
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(lock, "utf8")).toBe(other);
  } finally {
    child.kill();
    await child.exited.catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

test("empty lock content is treated as held, not stale", async () => {
  const root = tempDir();
  const dir = join(root, "ws");
  const lock = `${dir}.replay-lock`;
  writeFileSync(lock, "");
  let acquired: (() => void) | null = null;
  const pending = lockReplayPath(dir, 20).then((unlock) => {
    acquired = unlock;
    return unlock;
  });
  try {
    await Bun.sleep(150);
    expect(acquired).toBeNull();
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(lock, "utf8")).toBe("");
  } finally {
    rmSync(lock, { force: true });
    const unlock = await pending.catch(() => null);
    unlock?.();
    rmSync(root, { recursive: true, force: true });
  }
});

test("stale lock with a dead pid is broken and acquired", async () => {
  const root = tempDir();
  const dir = join(root, "ws");
  const lock = `${dir}.replay-lock`;
  const child = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore" });
  try {
    const deadPid = child.pid;
    await child.exited;
    writeFileSync(lock, `${deadPid} deadbeef`);
    const unlock = await lockReplayPath(dir, 10);
    expect(readFileSync(lock, "utf8").startsWith(`${process.pid} `)).toBe(true);
    unlock();
    expect(existsSync(lock)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unlock retries a transient Windows EBUSY", async () => {
  const root = tempDir();
  const dir = join(root, "ws");
  const lock = `${dir}.replay-lock`;
  let holder: { kill: () => void; exited: Promise<number> } | null = null;
  try {
    const unlock = await lockReplayPath(dir, 20);
    const fwd = lock.replaceAll("\\", "/");
    const ps =
      '$ErrorActionPreference="Stop";' +
      `$fs=[System.IO.File]::Open("${fwd}","Open","Read","Read");` +
      '[Console]::Out.WriteLine("OPENED");[Console]::Out.Flush();' +
      "Start-Sleep -Milliseconds 1000;$fs.Close()";
    const proc = Bun.spawn(["powershell", "-NoProfile", "-Command", ps], { stdout: "pipe", stderr: "pipe" });
    holder = proc;
    const reader = proc.stdout.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("OPENED");
    let err: unknown = null;
    try {
      unlock();
    } catch (e) {
      err = e;
    }
    expect(err).toBeNull();
    expect(existsSync(lock)).toBe(false);
  } finally {
    holder?.kill();
    await holder?.exited.catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

test("four processes never hold the same lock at once", async () => {
  const root = tempDir();
  const dir = join(root, "ws");
  const log = join(root, "events.log");
  const moduleUrl = new URL("../evals/context/replay-lock.ts", import.meta.url).href;
  const script = `
    import { appendFileSync } from "node:fs";
    const { lockReplayPath } = await import(${JSON.stringify(moduleUrl)});
    const dir = process.env.LOCK_DIR;
    const log = process.env.LOCK_LOG;
    for (let i = 0; i < 3; i++) {
      const unlock = await lockReplayPath(dir, 20);
      appendFileSync(log, "start " + process.pid + " " + Date.now() + "\\n");
      await Bun.sleep(300);
      appendFileSync(log, "end " + process.pid + " " + Date.now() + "\\n");
      unlock();
    }
  `;
  try {
    const children = Array.from({ length: 4 }, () =>
      Bun.spawn([process.execPath, "-e", script], {
        env: { ...process.env, LOCK_DIR: dir, LOCK_LOG: log },
        stdout: "ignore",
        stderr: "pipe",
      }),
    );
    const settled = Promise.all(children.map(async (child) => {
      const code = await child.exited;
      const stderr = await new Response(child.stderr).text();
      return { code, stderr };
    }));
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timedOut = await Promise.race([
      settled.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), 15_000);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (timedOut) {
      for (const child of children) child.kill();
      await Promise.all(children.map((child) => child.exited.catch(() => undefined)));
      throw new Error("lock contenders did not finish within 15s");
    }
    const results = await settled;
    for (const result of results) {
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
    }
    const lines = readFileSync(log, "utf8").trim().split(/\r?\n/);
    expect(lines.length).toBe(24);
    const active = new Set<number>();
    const overlaps: string[] = [];
    for (const line of lines) {
      const [kind, pidText] = line.trim().split(/\s+/);
      const pid = Number(pidText);
      if (kind === "start") {
        if (active.size > 0) overlaps.push(`${line} while ${[...active].join(",")} active`);
        active.add(pid);
      } else if (kind === "end") {
        if (!active.delete(pid)) overlaps.push(`${line} without matching start`);
      }
    }
    expect(overlaps).toEqual([]);
    expect(active.size).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
