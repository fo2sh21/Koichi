import { resolve } from "node:path";
import { norm } from "../../tools/contracts.ts";
import type { LspClient } from "./client.ts";
import {
  CHANGE_TYPE_CODE,
  closeDoc,
  relInsideRoot,
  type FileChange,
  type ServerEntry,
} from "./manager-docs.ts";

export function lastChangePerPath(changes: readonly FileChange[]): FileChange[] {
  const byPath = new Map<string, FileChange>();
  for (const change of changes) {
    const key = norm(resolve(change.abs));
    if (byPath.has(key)) byPath.delete(key);
    byPath.set(key, change);
  }
  return [...byPath.values()];
}

export function sendWatchedChanges(entry: ServerEntry, client: LspClient, changes: readonly FileChange[]): void {
  const valid: Array<{ abs: string; type: 1 | 2 | 3 }> = [];
  for (const change of lastChangePerPath(changes)) {
    const loc = relInsideRoot(entry.root, change.abs, entry.floor);
    if (!loc) continue;
    if (change.type === "deleted") closeDoc(entry, client, loc.rel);
    valid.push({ abs: loc.absReal, type: CHANGE_TYPE_CODE[change.type] });
  }
  if (valid.length > 0) client.didChangeWatchedFiles(valid);
}
