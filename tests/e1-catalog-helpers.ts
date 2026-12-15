import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { appendEvent, type openLog } from "../src/core/event-log.ts";
import { sha256Hex, writeManifest } from "../src/core/state-dir.ts";
import { hashCanonicalPath, type ToolDef, type ToolTier } from "../src/tools/contracts.ts";
import type { RpcClient } from "./daemon-rpc.ts";

const scratchRoots: string[] = [];

export function makeScratch(prefix: string): { base: string; root: string; ext: string; stateDir: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  scratchRoots.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(ext, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, ext, stateDir };
}

export function cleanupScratch(): void {
  for (const dir of scratchRoots.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

export const fileToolSchema = z.strictObject({ path: z.string().min(1), content: z.string().optional() });

export function makeCustomTool(opts: {
  name: string;
  tier: ToolTier;
  effectClass: ToolDef["effectClass"];
  readOnly?: boolean;
  outsideWrite?: boolean;
  resolveTarget?: (args: { path: string }, projectRoot: string) => string;
  onRun?: (args: { path: string; content?: string }, abs: string) => unknown;
}): ToolDef {
  return {
    name: opts.name,
    description: `Custom ${opts.name} tool for E1 catalog proof`,
    inputSchema: fileToolSchema,
    schemaVersion: 1,
    tier: opts.tier,
    effectClass: opts.effectClass,
    reversibility: "reversible",
    classifyRange: [opts.effectClass!],
    classify: () => ({
      effectClass: opts.effectClass!,
      readOnly: opts.readOnly ?? opts.tier === "read",
      grantKey: opts.name,
      outsideWrite: opts.outsideWrite ?? false,
      runsProjectCode: false,
    }),
    validate: (raw) => (fileToolSchema.safeParse(raw).success ? null : "invalid args"),
    resolve: (raw, projectRoot) => {
      const parsed = fileToolSchema.safeParse(raw);
      if (!parsed.success) return { reason: "invalid args" };
      const abs = opts.resolveTarget ? opts.resolveTarget(parsed.data, projectRoot) : join(projectRoot, parsed.data.path);
      return { abs, size: 0, exists: existsSync(abs) };
    },
    run: (raw, ctx) => {
      const parsed = fileToolSchema.parse(raw);
      const abs = ctx.abs ?? join(ctx.projectRoot, parsed.path);
      return opts.onRun ? opts.onRun(parsed, abs) : { ok: true, abs };
    },
  };
}

export function logCustomToolResult(
  db: ReturnType<typeof openLog>,
  runId: string,
  stateDir: string,
  tool: string,
  abs: string,
  extraOutput: Record<string, unknown> = {},
): void {
  const bytes = readFileSync(abs);
  appendEvent(
    db,
    runId,
    "tool.result",
    {
      tool,
      ok: true,
      reversibility: "reversible",
      targetHash: hashCanonicalPath(abs),
      targetManifestRef: writeManifest(stateDir, { abs }),
      output: { abs, postSha256: sha256Hex(bytes), ...extraOutput },
    },
    { actor: "tool" },
  );
}

export async function collectTurnUntilEnd(
  client: RpcClient,
  turnId: string,
  onAsk?: (ask: { askId: string; argHash: string; item: Record<string, unknown> }, n: number) => Promise<void> | void,
): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let askCount = 0;
  for (;;) {
    const n = await client.notif();
    if (n.method !== "event") continue;
    const item = n.params["item"] as Record<string, unknown>;
    if (item["turnId"] !== turnId && (item["type"] !== "ask.resolved" || "turnId" in item)) continue;
    items.push(item);
    if (item["type"] === "ask.opened" && onAsk) {
      askCount += 1;
      await onAsk(
        {
          askId: item["askId"] as string,
          argHash: (item["argHash"] as string) ?? "",
          item,
        },
        askCount,
      );
    }
    if (item["type"] === "turn.ended") return items;
  }
}
