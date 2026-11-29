import { z } from "zod";
import type { GraphManifestSpec } from "./nodes.ts";

const ManifestTopLevel = z.strictObject({
  id: z.string(),
  version: z.string(),
  manifestVersion: z.number().int().min(1).optional(),
  tier: z.enum(["direct", "plan", "auto"]).optional(),
  profile: z.enum(["coding", "file-research", "desktop", "tester"]).optional(),
  entryNodeId: z.string(),
  nodes: z.array(z.record(z.string(), z.unknown())),
  edges: z.array(z.record(z.string(), z.unknown())),
  planEnvelope: z.unknown().optional(),
  constraints: z.unknown().optional(),
  caps: z.unknown().optional(),
  sourceSpan: z.unknown().optional(),
});

export function parseManifest(raw: unknown): GraphManifestSpec {
  const parsed = ManifestTopLevel.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `invalid manifest: ${parsed.error.issues.map((i) => `${i.path.join(".") || "manifest"}: ${i.message}`).join("; ")}`,
    );
  }
  if (parsed.data.manifestVersion !== undefined && parsed.data.manifestVersion > 1) {
    throw new Error(`manifest version ${parsed.data.manifestVersion} is newer than this daemon supports (1)`);
  }
  return parsed.data as unknown as GraphManifestSpec;
}
