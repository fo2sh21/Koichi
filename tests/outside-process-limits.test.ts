import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OutsideProcess } from "../src/outside/process.ts";

let base: string;
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "outside-process-limits-")));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

function start(script: string, name: string, onOutput: (chunk: Buffer) => void = () => {}) {
  const file = join(base, name);
  writeFileSync(file, script);
  return new OutsideProcess({
    file: process.execPath,
    args: [file],
    cwd: base,
    env: process.env as Record<string, string>,
    startLimitMs: 5000,
    onOutput,
  });
}

async function failure(call: Promise<unknown>): Promise<string> {
  return call.then(() => "no failure", (e: Error) => e.message);
}

test("stderr output does not reset a call's silence timer", async () => {
  const p = start(
    `const t = setInterval(() => process.stderr.write("log line\\n"), 40); setTimeout(() => { clearInterval(t); process.exit(0); }, 800);`,
    "stderr-silent.js",
  );
  const err = await failure(p.call(p.exited, { limitMs: 2000, stallMs: 150, maxOutputBytes: 100_000 }));
  await p.stop("done");
  expect(err).toContain("silent for 150 ms");
});

test("stderr has its own byte limit during a call", async () => {
  const p = start(
    `process.stdin.on("data", () => { process.stderr.write("E".repeat(5000)); setTimeout(() => {}, 2000); });`,
    "stderr-cap.js",
  );
  p.write("go\n");
  const err = await failure(p.call(new Promise(() => {}), { limitMs: 2000, stallMs: 1000, maxOutputBytes: 100 }));
  await p.stop("done");
  expect(err).toContain("more than 100 bytes");
});

test("a program that logs to stderr while it answers still works", async () => {
  let text = "";
  let wake = (): void => {};
  const p = start(
    `require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      for (let i = 0; i < 3; i++) process.stderr.write("handling " + line + " " + i + "\\n");
      setTimeout(() => process.stdout.write(JSON.stringify({ ok: line }) + "\\n"), 30);
    });`,
    "stderr-logs.js",
    (chunk) => {
      text += chunk.toString("utf8");
      wake();
    },
  );
  const answer = new Promise<string>((resolve) => {
    const check = () => {
      if (text.includes("\n")) resolve(text.trim());
    };
    wake = check;
    p.write("ping\n");
    check();
  });
  const got = await p.call(answer, { limitMs: 2000, stallMs: 200, maxOutputBytes: 500 });
  await p.stop("done");
  expect(JSON.parse(got)).toEqual({ ok: "ping" });
});

test("a flood outside any call is stopped after more than 8 MB in a minute", async () => {
  let gotBytes = 0;
  const p = start(
    `for (let i = 0; i < 90; i++) process.stdout.write("A".repeat(100000)); process.exit(0);`,
    "flood-idle-stdout.js",
    (chunk) => {
      gotBytes += chunk.length;
    },
  );
  await p.exited;
  expect(gotBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
  expect(p.endReason).toContain("8 MB");
});

test("stderr counts toward the outside-call limit too", async () => {
  const p = start(
    `for (let i = 0; i < 90; i++) process.stderr.write("E".repeat(100000)); process.exit(0);`,
    "flood-idle-stderr.js",
  );
  await p.exited;
  expect(p.endReason).toContain("8 MB");
});

test("an optional idle output limit raises the cap and names it in the stop reason", async () => {
  let gotBytes = 0;
  const file = join(base, "flood-custom-limit.js");
  writeFileSync(file, `for (let i = 0; i < 6; i++) process.stdout.write("A".repeat(100000)); setTimeout(() => {}, 1000);`);
  const p = new OutsideProcess({
    file: process.execPath,
    args: [file],
    cwd: base,
    env: process.env as Record<string, string>,
    startLimitMs: 5000,
    idleOutputLimitBytes: 200_000,
    onOutput: (chunk) => {
      gotBytes += chunk.length;
    },
  });
  await p.exited;
  expect(gotBytes).toBeLessThanOrEqual(200_000);
  expect(p.endReason).toContain("200000 bytes");
});
