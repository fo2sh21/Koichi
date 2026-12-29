import { workerUrl } from "../runtime/compiled.ts";
import type { HookSet, HookUse } from "./set.ts";

export const AUTO_APPROVE_TIMEOUT_MS = 2_000;
export const AUTO_APPROVE_MEMORY_BYTES = 64 * 1024 * 1024;

const ENTRY_KEY = "__koichi_auto_approve_entry__";
const ANSWER_KEY = "__koichi_auto_approve_answer__";
const EVENT_VAR = "__koichi_auto_approve_event__";
const ANSWER_VAR = "__koichi_auto_approve_value__";

type ApprovedAuto = Extract<HookUse, { state: "approved" }>;

function filterFor(event: unknown): { tool?: string } {
  if (typeof event === "object" && event !== null && !Array.isArray(event)) {
    const tool = (event as Record<string, unknown>)["tool"];
    if (typeof tool === "string") return { tool };
  }
  return {};
}

function stripExports(script: string): string {
  return script.replace(/^([ \t]*)export\s+(?:default\s+)?((?:async\s+)?function\b|const\s+decide\b)/gm, "$1$2");
}

function jsString(text: string): string {
  return JSON.stringify(text).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

function buildCode(scriptText: string, eventJson: string): string {
  return [
    stripExports(scriptText),
    `;const ${EVENT_VAR} = JSON.parse(${jsString(eventJson)});`,
    `const ${ANSWER_VAR} = typeof decide === "function" ? decide(${EVENT_VAR}) : undefined;`,
    `return { "${ENTRY_KEY}": true, "${ANSWER_KEY}": ${ANSWER_VAR} === true };`,
    "",
  ].join("\n");
}

function isYes(result: { ok: boolean; value?: unknown }): boolean {
  if (!result.ok) return false;
  const value = result.value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return rec[ENTRY_KEY] === true && rec[ANSWER_KEY] === true;
}

function isStillApproved(set: HookSet, filter: { tool?: string }, name: string, hash: string): boolean {
  try {
    return set
      .look("auto-approve", filter)
      .some((use) => use.state === "approved" && use.hook.item.name === name && use.hash === hash);
  } catch {
    return false;
  }
}

export async function askAutoApprove(
  set: HookSet,
  event: unknown,
  signal?: AbortSignal,
): Promise<{ name: string; hash: string } | null> {
  if (signal?.aborted) return null;
  let eventJson: string | undefined;
  try {
    eventJson = JSON.stringify(event);
  } catch {
    return null;
  }
  if (eventJson === undefined) return null;
  const filter = filterFor(event);
  let approved: ApprovedAuto[];
  try {
    approved = set
      .look("auto-approve", filter)
      .filter((use): use is ApprovedAuto => use.state === "approved");
  } catch {
    return null;
  }
  if (approved.length === 0) return null;
  try {
    const { CodemodeSandbox, loadQuickJSWasm } = await import("@earendil-works/pi-codemode");
    const { QUICKJS_WASM_PATH } = await import("../codemode/wasm-embed.ts");
    const sandbox = new CodemodeSandbox({
      tools: [],
      wasm: loadQuickJSWasm(QUICKJS_WASM_PATH),
      workerUrl: workerUrl("src/codemode/worker.ts", new URL("../codemode/worker.ts", import.meta.url)),
      timeoutMs: AUTO_APPROVE_TIMEOUT_MS,
      memoryLimitBytes: AUTO_APPROVE_MEMORY_BYTES,
    });
    try {
      for (const use of approved) {
        if (signal?.aborted) return null;
        const scriptText = use.seen.scriptText;
        if (typeof scriptText !== "string") continue;
        const code = buildCode(scriptText, eventJson);
        let result;
        try {
          result = await sandbox.execute(code, signal ? { signal } : {});
        } catch {
          continue;
        }
        if (signal?.aborted) return null;
        if (!isYes(result)) continue;
        if (!isStillApproved(set, filter, use.hook.item.name, use.hash)) return null;
        return { name: use.hook.item.name, hash: use.hash };
      }
      return null;
    } finally {
      await sandbox.close().catch(() => undefined);
    }
  } catch {
    return null;
  }
}
