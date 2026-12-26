import { resolve } from "node:path";
import { parseSingleFlag } from "../../core/cli-flags.ts";

export type ExecMode = "plan" | "build" | "smart" | "auto";
export type ExecApprove = "none" | "deny" | "tools";

export interface ExecOptions {
  readonly prompt: string;
  readonly projectRoot: string;
  readonly stateDir: string | undefined;
  readonly mode: ExecMode;
  readonly model: string | undefined;
  readonly json: boolean;
  readonly approve: ExecApprove;
  readonly noDaemon: boolean;
  readonly outputSchema: string | undefined;
  readonly credential: string | undefined;
}

const MODES: ReadonlySet<string> = new Set(["plan", "build", "smart", "auto"]);
const APPROVES: ReadonlySet<string> = new Set(["none", "deny", "tools"]);
const USAGE =
  'usage: cli.ts exec "<prompt>" [--project-root dir] [--state-dir dir] [--mode plan|build|smart|auto] [--model spec] [--json] [--approve none|deny|tools] [--output-schema file] [--credential file] [--no-daemon]';

export function parseExecArgs(raw: string[]): ExecOptions {
  const stateFlag = parseSingleFlag(raw, "--state-dir");
  if (!stateFlag.ok) throw new Error(`exec: ${stateFlag.message}`);
  const rootFlag = parseSingleFlag(raw, "--project-root");
  if (!rootFlag.ok) throw new Error(`exec: ${rootFlag.message}`);
  const projectRoot = rootFlag.value ?? process.cwd();
  const stateDir = stateFlag.value;
  let mode: ExecMode = "build";
  let model: string | undefined;
  let json = false;
  let approve: ExecApprove = "none";
  let noDaemon = false;
  let outputSchema: string | undefined;
  let credential: string | undefined;
  const positionals: string[] = [];
  let i = 0;
  while (i < raw.length) {
    const arg = raw[i]!;
    if (arg === "--") {
      positionals.push(...raw.slice(i + 1));
      break;
    }
    if (arg === "--json") {
      json = true;
      i++;
      continue;
    }
    if (arg === "--no-daemon") {
      noDaemon = true;
      i++;
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq >= 0 ? arg.slice(0, eq) : arg;
    if (
      name === "--project-root" ||
      name === "--state-dir" ||
      name === "--mode" ||
      name === "--model" ||
      name === "--approve" ||
      name === "--output-schema" ||
      name === "--credential"
    ) {
      let value: string;
      if (eq >= 0) {
        value = arg.slice(eq + 1);
      } else {
        const next = raw[i + 1];
        if (next === undefined || next.length === 0 || next.startsWith("--")) {
          throw new Error(`exec: missing value for ${name}`);
        }
        value = next;
        i++;
      }
      if (name === "--project-root" || name === "--state-dir") {
        // Already validated and captured via parseSingleFlag above.
      } else if (name === "--mode") {
        if (!MODES.has(value)) throw new Error(`exec: invalid --mode ${value}, expected plan|build|smart|auto`);
        mode = value as ExecMode;
      } else if (name === "--model") model = value;
      else if (name === "--output-schema") outputSchema = value;
      else if (name === "--credential") credential = value;
      else {
        if (!APPROVES.has(value)) throw new Error(`exec: invalid --approve ${value}, expected none|deny|tools`);
        approve = value as ExecApprove;
      }
      i++;
      continue;
    }
    if (arg.startsWith("--")) throw new Error(`exec: unknown flag ${name}`);
    positionals.push(arg);
    i++;
  }
  if (positionals.length !== 1) throw new Error(USAGE);
  return { prompt: positionals[0]!, projectRoot: resolve(projectRoot), stateDir, mode, model, json, approve, noDaemon, outputSchema, credential };
}
