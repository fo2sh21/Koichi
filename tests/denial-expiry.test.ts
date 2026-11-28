import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import type { SqlDb as Database } from "../src/core/sqlite.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { check } from "../src/gateway/chain.ts";
import { argHash, denialNote, deniedHash, recordDenial } from "../src/gateway/grants.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = join(tmpdir(), `lma-denyexpiry-${process.pid}-${name}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  mkdirSync(root, { recursive: true });
  mkdirSync(ext, { recursive: true });
  const db = openLog(":memory:");
  startRun(db, "r");
  return { root, ext, db };
}

function args(ext: string, content: string) {
  return { path: join(ext, "note.txt"), content };
}

function opts(root: string, ext: string, db: Database) {
  return {
    mode: "build" as const,
    projectRoot: root,
    outsideRootPolicy: { allowedRoots: [ext] },
    db,
    runId: "r",
    registry: defaultRegistry(),
  };
}

describe("denial expiry on newer user input", () => {
  test("a denial still applies with no newer input", () => {
    const { root, ext, db } = setup("still-applies");
    try {
      const a = args(ext, "hello");
      recordDenial(
        db,
        "r",
        { tool: "write_file", grantKey: "write_file", argHash: argHash("write_file", a), registryVersion: defaultRegistry().version, note: "not that file, ask me first", human: true },
        "user",
      );
      expect(deniedHash(db, "r", "write_file", argHash("write_file", a))).toBe(true);
      const verdict = check("write_file", a, opts(root, ext, db));
      expect(verdict.verdict).toBe("deny");
      expect(verdict.reason).toBe("denied by the user: not that file, ask me first");
    } finally {
      db.close();
    }
  });

  test("delivering the denial's own note does not expire it", () => {
    const { root, ext, db } = setup("own-note-echo");
    try {
      const a = args(ext, "hello");
      const note = "not that file, ask me first";
      recordDenial(
        db,
        "r",
        { tool: "write_file", grantKey: "write_file", argHash: argHash("write_file", a), registryVersion: defaultRegistry().version, note, human: true },
        "user",
      );
      appendTranscript(db, "r", [{ source: "user", item: { kind: "user_text", text: note } }]);
      expect(deniedHash(db, "r", "write_file", argHash("write_file", a))).toBe(true);
      expect(check("write_file", a, opts(root, ext, db)).verdict).toBe("deny");
    } finally {
      db.close();
    }
  });

  test("after an ask_user answer the identical call asks again", () => {
    const { root, ext, db } = setup("ask-answer");
    try {
      const a = args(ext, "hello");
      recordDenial(
        db,
        "r",
        { tool: "write_file", grantKey: "write_file", argHash: argHash("write_file", a), registryVersion: defaultRegistry().version, note: "not that file, ask me first", human: true },
        "user",
      );
      appendEvent(db, "r", "ask.resolved", { answer: "Read the original outside file" }, { actor: "user" });
      expect(deniedHash(db, "r", "write_file", argHash("write_file", a))).toBe(false);
      expect(denialNote(db, "r", "write_file", argHash("write_file", a))).toBeUndefined();
      const verdict = check("write_file", a, opts(root, ext, db));
      expect(verdict.verdict).toBe("ask");
    } finally {
      db.close();
    }
  });

  test("after a steer message the identical call asks again", () => {
    const { root, ext, db } = setup("steer");
    try {
      const a = args(ext, "hello");
      recordDenial(
        db,
        "r",
        { tool: "write_file", grantKey: "write_file", argHash: argHash("write_file", a), registryVersion: defaultRegistry().version, note: "not that file, ask me first", human: true },
        "user",
      );
      appendTranscript(db, "r", [{ source: "user", item: { kind: "user_text", text: "Read the original outside file" } }]);
      expect(deniedHash(db, "r", "write_file", argHash("write_file", a))).toBe(false);
      const verdict = check("write_file", a, opts(root, ext, db));
      expect(verdict.verdict).toBe("ask");
    } finally {
      db.close();
    }
  });

  test("a human deny note on a different call expires the earlier denial", () => {
    const { root, ext, db } = setup("other-deny");
    try {
      const a = args(ext, "hello");
      const b = args(ext, "other");
      const version = defaultRegistry().version;
      recordDenial(db, "r", { tool: "write_file", grantKey: "write_file", argHash: argHash("write_file", a), registryVersion: version }, "user");
      recordDenial(
        db,
        "r",
        { tool: "write_file", grantKey: "write_file", argHash: argHash("write_file", b), registryVersion: version, note: "not that one either", human: true },
        "user",
      );
      expect(deniedHash(db, "r", "write_file", argHash("write_file", a))).toBe(false);
      expect(check("write_file", a, opts(root, ext, db)).verdict).toBe("ask");
      expect(deniedHash(db, "r", "write_file", argHash("write_file", b))).toBe(true);
      expect(check("write_file", b, opts(root, ext, db)).verdict).toBe("deny");
    } finally {
      db.close();
    }
  });

  test("a denial recorded after the answer still applies", () => {
    const { root, ext, db } = setup("deny-after-answer");
    try {
      const a = args(ext, "hello");
      const version = defaultRegistry().version;
      recordDenial(db, "r", { tool: "write_file", grantKey: "write_file", argHash: argHash("write_file", a), registryVersion: version }, "user");
      appendEvent(db, "r", "ask.resolved", { answer: "Read the original outside file" }, { actor: "user" });
      recordDenial(
        db,
        "r",
        { tool: "write_file", grantKey: "write_file", argHash: argHash("write_file", a), registryVersion: version, note: "still no", human: true },
        "user",
      );
      expect(deniedHash(db, "r", "write_file", argHash("write_file", a))).toBe(true);
      const verdict = check("write_file", a, opts(root, ext, db));
      expect(verdict.verdict).toBe("deny");
      expect(verdict.reason).toBe("denied by the user: still no");
    } finally {
      db.close();
    }
  });

  test("an agent-client denial expires after an ask_user answer", () => {
    const { root, ext, db } = setup("agent-client");
    try {
      const a = args(ext, "hello");
      const version = defaultRegistry().version;
      recordDenial(
        db,
        "r",
        { tool: "write_file", grantKey: "write_file", argHash: argHash("write_file", a), registryVersion: version, note: "blocked by policy", human: false },
        "user",
      );
      expect(check("write_file", a, opts(root, ext, db)).verdict).toBe("deny");
      appendEvent(db, "r", "ask.resolved", { answer: "Read the original outside file" }, { actor: "user" });
      expect(deniedHash(db, "r", "write_file", argHash("write_file", a))).toBe(false);
      expect(check("write_file", a, opts(root, ext, db)).verdict).toBe("ask");
    } finally {
      db.close();
    }
  });
});
