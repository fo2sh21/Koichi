import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "../core/sqlite.ts";
import { indexPath, removeIndexFiles } from "./schema.ts";
import { closeIndexService } from "./services.ts";

export async function removeProjectIndex(stateDir: string, projectRoot: string): Promise<boolean> {
  await closeIndexService(projectRoot, stateDir);
  const path = indexPath(stateDir, projectRoot);
  const existed = existsSync(path);
  removeIndexFiles(path);
  return existed;
}

function rootOf(path: string): string | null {
  let db;
  try {
    db = openDatabase(path, { readonly: true });
    const row = db.query("SELECT value FROM index_meta WHERE key = 'root'").get() as { value: string } | null;
    return row?.value ?? null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

export async function pruneIndexes(stateDir: string): Promise<string[]> {
  const dir = join(stateDir, "index");
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".db"));
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    const root = rootOf(join(dir, name));
    if (root === null || existsSync(root)) continue;
    await closeIndexService(root, stateDir);
    removeIndexFiles(join(dir, name));
    removed.push(root);
  }
  return removed;
}
