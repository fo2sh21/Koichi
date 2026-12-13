import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withTempConfig } from "../evals/graph/arms.ts";

test("baseline arm does not inherit operator codeGraph flags", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lane-d-d2-"));
  try {
    const source = join(dir, "user.json");
    const cred = ["sk", "ant", "x".repeat(20)].join("-");
    writeFileSync(source, JSON.stringify({ providers: { anthropic: cred }, codeGraph: { carryReads: true } }));
    let seen: Record<string, unknown> = {};
    await withTempConfig({}, async (tmp) => {
      seen = JSON.parse(readFileSync(tmp, "utf8") as string) as Record<string, unknown>;
    }, source);
    expect(seen["providers"]).toEqual({ anthropic: cred });
    expect(seen["codeGraph"]).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("baseline arm does not inherit operator codeMode flags", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lane-d-d2m-"));
  try {
    const source = join(dir, "user.json");
    writeFileSync(source, JSON.stringify({ keep: 1, codeMode: { enabled: true } }));
    let seen: Record<string, unknown> = {};
    await withTempConfig({}, async (tmp) => {
      seen = JSON.parse(readFileSync(tmp, "utf8") as string) as Record<string, unknown>;
    }, source);
    expect(seen["keep"]).toBe(1);
    expect(seen["codeMode"]).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an arm's codeGraph replaces the operator's codeGraph instead of merging", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lane-d-d2r-"));
  try {
    const source = join(dir, "user.json");
    writeFileSync(source, JSON.stringify({ codeGraph: { carryReads: true, staleReads: true } }));
    let seen: Record<string, unknown> = {};
    await withTempConfig({ codeGraph: { historyTools: true } }, async (tmp) => {
      seen = JSON.parse(readFileSync(tmp, "utf8") as string) as Record<string, unknown>;
    }, source);
    expect(seen["codeGraph"]).toEqual({ historyTools: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
