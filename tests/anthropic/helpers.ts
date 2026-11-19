import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUMMARY_SECTIONS } from "../../src/context/summary.ts";
import type { GraphManifestSpec } from "../../src/graph/nodes.ts";
import { createAnthropicProvider } from "../../src/providers/anthropic.ts";
import { ANTHROPIC, type DialectProfile } from "../../src/providers/profiles.ts";
import type { AnthropicMockServer } from "./mock-server.ts";

export const FAKE_KEY = ["anth", "mock", "cred", "01"].join("-");
export const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
export const SUMMARY_TEXT = SUMMARY_SECTIONS.map((s) => `## ${s}\n${s} notes`).join("\n");

export function makeScratch(dirs: string[], prefix = "lma-anth-mock-"): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

export function cleanDirs(dirs: string[]): void {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
}

export function loopManifest(opts: {
  id?: string;
  tier?: "direct" | "plan";
  maxIterations?: number;
  prompt?: string;
  planEnvelope?: GraphManifestSpec["planEnvelope"];
} = {}): GraphManifestSpec {
  return {
    id: opts.id ?? "anth-loop",
    version: "1.0.0",
    tier: opts.tier ?? "direct",
    entryNodeId: "loop-1",
    ...(opts.planEnvelope ? { planEnvelope: opts.planEnvelope } : {}),
    nodes: [
      {
        id: "loop-1",
        kind: "loop",
        declaredEffectClass: opts.planEnvelope?.maxEffectClass ?? "read",
        maxIterations: opts.maxIterations ?? 20,
        prompt: opts.prompt ?? "inspect the workspace",
        terminationCondition: { op: "eq", path: "done", value: true },
      },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

export function makeAnthropicProvider(mock: AnthropicMockServer, profile: DialectProfile = ANTHROPIC) {
  return createAnthropicProvider(profile, {
    apiKey: FAKE_KEY,
    fetchImpl: mock.fetchImpl,
    random: () => 0.5,
    nowMs: () => 0,
    sleep: async () => {},
  });
}
