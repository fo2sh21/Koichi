import type { ScriptHost } from "../tools/contracts.ts";
import { workerUrl } from "../runtime/compiled.ts";
import { CODE_MODE_CAPS } from "./profile.ts";

let active = 0;
const waiters: (() => void)[] = [];

const SLOT_WAIT_MS = 10_000;

function waitForSlot(signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const wake = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", give);
      resolve(true);
    };
    const give = (): void => {
      clearTimeout(timer);
      const i = waiters.indexOf(wake);
      if (i >= 0) waiters.splice(i, 1);
      resolve(false);
    };
    const timer = setTimeout(give, SLOT_WAIT_MS);
    signal?.addEventListener("abort", give, { once: true });
    waiters.push(wake);
  });
}

async function takeSlot(signal?: AbortSignal): Promise<() => void> {
  while (active >= CODE_MODE_CAPS.workers) {
    if (signal?.aborted || !(await waitForSlot(signal))) {
      throw new Error(`run_script: ${CODE_MODE_CAPS.workers} scripts are already running; try again or call the tools directly`);
    }
  }
  active++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    active--;
    waiters.shift()?.();
  };
}

function render(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

export function foldOutput(text: string, max: number = CODE_MODE_CAPS.outputChars): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n[output folded: ${text.length - max} more characters not shown; print less]`;
}

export async function runScript(code: string, host: ScriptHost, signal?: AbortSignal): Promise<string> {
  const { CodemodeSandbox, loadQuickJSWasm } = await import("@earendil-works/pi-codemode");
  const { QUICKJS_WASM_PATH } = await import("./wasm-embed.ts");
  let calls = 0;
  const budgeted = async (name: string, args: unknown): Promise<unknown> => {
    if (++calls > CODE_MODE_CAPS.maxCalls) throw new Error(`run_script: more than ${CODE_MODE_CAPS.maxCalls} tool calls`);
    return host.call(name, args);
  };
  const tools = [
    ...host.tools.map((name) => ({ name, execute: (args: unknown) => budgeted(name, args) })),
    { name: "help", description: "Arguments of a tool", execute: (name: unknown) => host.help(String(name)) },
  ];
  const release = await takeSlot(signal);
  let workerReleased = false;
  const sandbox = new CodemodeSandbox({
    tools,
    wasm: loadQuickJSWasm(QUICKJS_WASM_PATH),
    workerUrl: workerUrl("src/codemode/worker.ts", new URL("./worker.ts", import.meta.url)),
    timeoutMs: CODE_MODE_CAPS.timeoutMs,
    memoryLimitBytes: CODE_MODE_CAPS.memoryBytes,
    acquireWorker: () => {
      workerReleased = true;
      return release;
    },
  });
  try {
    const result = await sandbox.execute(code, signal ? { signal } : {});
    const printed = result.output.flatMap((o) => (o.type === "text" ? [o.text] : [])).join("\n");
    if (!result.ok) {
      const partial = printed ? `\nprinted before the failure:\n${printed}` : "";
      throw new Error(foldOutput(`run_script ${result.error.kind} error: ${result.error.message}${partial}`));
    }
    const value = render(result.value);
    const text = [printed, value ? `return value:\n${value}` : ""].filter((s) => s.length > 0).join("\n");
    return foldOutput(text.length > 0 ? text : "(the script printed nothing and returned nothing)");
  } finally {
    await sandbox.close().catch(() => undefined);
    if (!workerReleased) release();
  }
}
