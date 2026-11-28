import { basename } from "node:path";
import { APP_DIR, USER_CONFIG_ENV } from "../../core/app-name.ts";
import type { ParsedChain } from "../../tools/run_cmd/parse.ts";
import { classifyStage } from "../../tools/run_cmd/table.ts";

const norm = (s: string) => s.replace(/\\/g, "/").toLowerCase();

function markers(): string[] {
  const out = [norm(APP_DIR)];
  const userPath = process.env[USER_CONFIG_ENV];
  if (userPath !== undefined && userPath.length > 0) {
    out.push(norm(userPath));
    const base = norm(basename(userPath));
    if (base !== "config.json") out.push(base);
  }
  return out;
}

export function commandTextNamesPolicy(command: string, chain: ParsedChain | undefined): boolean {
  const text = norm(command);
  if (!markers().some((m) => text.includes(m))) return false;
  if (chain === undefined) return true;
  return chain.stages.some((st) => st.argv.length > 0 && !classifyStage(st.argv).readOnly);
}
