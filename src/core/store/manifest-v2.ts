import { join } from "node:path";
import { readManifest } from "../state-dir.ts";
import { hashCanonicalPath } from "../../tools/paths.ts";
import type { CheckpointFileEntry, CheckpointManifest } from "../checkpoints.ts";
import { listTreeFiles } from "./diff.ts";

export function isTreeManifest(m: unknown): m is CheckpointManifest & { treeRef: string } {
  if (typeof m !== "object" || m === null) return false;
  const treeRef = (m as { treeRef?: unknown }).treeRef;
  return typeof treeRef === "string" && treeRef.length > 0;
}

export function loadCheckpointManifest(stateDir: string | undefined, manifestRef: string): CheckpointManifest {
  const manifest = readManifest<CheckpointManifest>(stateDir, manifestRef);
  if (!isTreeManifest(manifest)) return manifest;
  const entries: CheckpointFileEntry[] = listTreeFiles(stateDir, manifest.treeRef).map((f) => {
    const abs = join(manifest.projectRootReal, ...f.rel.split("/"));
    return {
      abs,
      absHash: hashCanonicalPath(abs),
      existed: true,
      sha256: f.hash,
      size: f.size,
      mtimeMs: null,
      blobRef: f.hash,
    };
  });
  return { ...manifest, entries };
}
