import { resolve } from "node:path";
import type { ChildProcess } from "node:child_process";
import type { ClientInfo, DaemonClient } from "../client/types.ts";
import { parseSingleFlag } from "../core/cli-flags.ts";
import { connectDaemon } from "./daemon-connect.ts";
import { readCredentialFile, type Credential } from "../daemon/auth/credential.ts";
import { loadPrefs, savePrefs } from "../../packages/tui/src/prefs.ts";
import { KOICHI_VERSION } from "./version.ts";

export interface TuiCmdOptions {
  readonly projectRoot: string;
  readonly stateDir: string | undefined;
  readonly mode: "plan" | "build" | "smart" | "auto";
  readonly model: string | undefined;
  readonly sessionId: string | undefined;
  readonly title: string | undefined;
  readonly noDaemon: boolean;
  readonly continueLast: boolean;
  readonly credential: string | undefined;
}

const TUI_CLIENT: ClientInfo = { name: "koichi-tui", version: KOICHI_VERSION, kind: "human" };
const MODES: ReadonlySet<string> = new Set(["plan", "build", "smart", "auto"]);
const USAGE =
  'usage: cli.ts tui [--project-root dir] [--state-dir dir] [--mode plan|build|smart|auto] [--model spec] [--session id | --continue] [--title text] [--no-daemon] [--credential file]';

export function parseTuiArgs(raw: string[]): TuiCmdOptions {
  const stateFlag = parseSingleFlag(raw, "--state-dir");
  if (!stateFlag.ok) throw new Error(`tui: ${stateFlag.message}`);
  const rootFlag = parseSingleFlag(raw, "--project-root");
  if (!rootFlag.ok) throw new Error(`tui: ${rootFlag.message}`);
  const projectRoot = rootFlag.value ?? process.cwd();
  const stateDir = stateFlag.value;
  let mode: "plan" | "build" | "smart" | "auto" = "build";
  let model: string | undefined;
  let sessionId: string | undefined;
  let title: string | undefined;
  let noDaemon = false;
  let continueLast = false;
  let credential: string | undefined;
  let i = 0;
  while (i < raw.length) {
    const arg = raw[i]!;
    if (arg === "--no-daemon") {
      noDaemon = true;
      i++;
      continue;
    }
    if (arg === "--continue" || arg === "-c") {
      continueLast = true;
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
      name === "--session" ||
      name === "--title" ||
      name === "--credential"
    ) {
      let value: string;
      if (eq >= 0) {
        value = arg.slice(eq + 1);
      } else {
        const next = raw[i + 1];
        if (next === undefined || next.length === 0 || next.startsWith("--")) {
          throw new Error(`tui: missing value for ${name}`);
        }
        value = next;
        i++;
      }
      if (name === "--project-root" || name === "--state-dir") {
        // Already validated and captured via parseSingleFlag above.
      } else if (name === "--mode") {
        if (!MODES.has(value)) throw new Error(`tui: invalid --mode ${value}, expected plan|build|smart|auto`);
        mode = value as "plan" | "build" | "smart" | "auto";
      } else if (name === "--model") model = value;
      else if (name === "--session") sessionId = value;
      else if (name === "--title") title = value;
      else credential = value;
      i++;
      continue;
    }
    if (arg.startsWith("--")) throw new Error(`tui: unknown flag ${name}`);
    throw new Error(USAGE);
  }
  if (continueLast && sessionId !== undefined) throw new Error("tui: use --session or --continue, not both");
  return { projectRoot: resolve(projectRoot), stateDir, mode, model, sessionId, title, noDaemon, continueLast, credential };
}

function samePath(a: string, b: string): boolean {
  return process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);
}

async function latestSession(client: DaemonClient, projectRoot: string): Promise<string | undefined> {
  const res = await client.request<{ sessions: { sessionId: string; projectRoot: string }[] }>("sessions.list", { limit: 1000 });
  return res.sessions.find((s) => samePath(s.projectRoot, projectRoot))?.sessionId;
}

export async function runTuiCommand(args: string[]): Promise<number> {
  let opts: TuiCmdOptions;
  try {
    opts = parseTuiArgs(args);
  } catch (e) {
    process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  let credential: Credential | undefined;
  if (opts.credential !== undefined) {
    try {
      credential = readCredentialFile(opts.credential);
    } catch (e) {
      process.stderr.write(`error: cannot load credential file ${opts.credential}: ${e instanceof Error ? e.message : String(e)}\n`);
      return 2;
    }
  }
  const childRef: { child: ChildProcess | null } = { child: null };
  let client: DaemonClient;
  try {
    client = await connectDaemon(
      opts.stateDir,
      opts.noDaemon,
      credential,
      (c) => {
        childRef.child = c;
      },
      TUI_CLIENT,
      (message) => {
        process.stderr.write(`${message}\n`);
      },
    );
  } catch (e) {
    process.stderr.write(`koichi: could not start or reach the daemon: ${e instanceof Error ? e.message : String(e)}\n`);
    if (childRef.child) {
      try {
        childRef.child.kill();
      } catch {}
    }
    return 1;
  }
  try {
    const sessionId = opts.continueLast ? await latestSession(client, opts.projectRoot) : opts.sessionId;
    const { runTui } = await import("../../packages/tui/src/app.ts");
    const handle = await runTui(client, {
      sessionId,
      projectRoot: opts.projectRoot,
      title: opts.title,
      mode: opts.mode,
      model: opts.model,
      loadPrefs,
      remember: (p) => savePrefs(p),
    });
    await handle.closed;
    return 0;
  } catch (e) {
    process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  } finally {
    try {
      await client.close();
    } catch {}
    if (childRef.child) {
      try {
        childRef.child.kill();
      } catch {}
    }
  }
}
