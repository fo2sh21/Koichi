import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GoldSet } from "./types.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");
const FIXTURE = join(ROOT, "evals/graph/fixtures/ts-small");

test(
  "ts-gold matches hand gold",
  { timeout: 60000 },
  async () => {
    if (!existsSync(join(ROOT, "node_modules/typescript/bin/tsc"))) {
      console.log("skip: node_modules/typescript/bin/tsc missing");
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), "tsgold-"));
    try {
      const out = join(dir, "gold.json");
      const proc = Bun.spawn(
        [
          "bun",
          join(ROOT, "evals/graph/gold/ts-gold.ts"),
          "--root",
          FIXTURE,
          "--repo",
          "ts-small",
          "--commit",
          "hand",
          "--files",
          "50",
          "--symbols",
          "100",
          "--seed",
          "1",
          "--out",
          out,
        ],
        { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
      );
      const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      expect(code).toBe(0);
      expect(stderr).not.toContain("timed out");
      const got = JSON.parse(readFileSync(out, "utf8")) as GoldSet;
      const hand = JSON.parse(readFileSync(join(FIXTURE, "gold.json"), "utf8")) as GoldSet;
      expect(new Set(got.files)).toEqual(new Set(hand.files));
      const key = (d: { file: string; name: string; kind: string; line: number }): string => `${d.file}\n${d.name}\n${d.kind}\n${d.line}`;
      expect(new Set(got.defs.map(key))).toEqual(new Set(hand.defs.map(key)));
      for (const s of hand.sampled) {
        const match = got.sampled.find((g) => key(g.def) === key(s.def));
        expect(match).toBeDefined();
        const rkey = (r: { file: string; line: number }): string => `${r.file}\n${r.line}`;
        expect(new Set((match?.refs ?? []).map(rkey))).toEqual(new Set(s.refs.map(rkey)));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
