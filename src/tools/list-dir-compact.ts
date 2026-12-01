import type { ToolDef } from "./contracts.ts";
import { listDirTool, type ListDirEntry, type ListDirOutput } from "./list_dir.ts";

export function compactListing(entries: readonly ListDirEntry[]): string {
  const byDir = new Map<string, string[]>();
  for (const e of entries) {
    const i = e.path.lastIndexOf("/");
    const dir = i < 0 ? "." : e.path.slice(0, i);
    const name = e.path.slice(i + 1) + (e.type === "dir" ? "/" : e.type === "symlink" ? "@" : "");
    const list = byDir.get(dir) ?? [];
    list.push(name);
    byDir.set(dir, list);
  }
  return [...byDir].map(([dir, names]) => `${dir}/: ${names.join("  ")}`).join("\n");
}

export const listDirCompactTool: ToolDef = {
  ...listDirTool,
  version: "1.1.0",
  description: "List directory entries under the project workspace, with depth, glob, and cap. One line per directory; a trailing / marks a subdirectory.",
  fold: undefined,
  run: async (args, ctx) => {
    const out = (await listDirTool.run(args, ctx)) as ListDirOutput;
    return { listing: compactListing(out.entries), truncated: out.truncated };
  },
};
