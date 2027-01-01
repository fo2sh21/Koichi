import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { parseSingleFlag, withoutFlags } from "../../core/cli-flags.ts";
import { insideReason } from "../../core/inside.ts";
import { defaultStateDir } from "../../core/state-dir.ts";
import { loadProgramCredential } from "../../daemon/auth/program-credential.ts";
import { EXIT_CODES } from "../exec/exec.ts";
import { KOICHI_VERSION } from "../version.ts";
import { DaemonConnection } from "./daemon.ts";
import { createKoichiMcpServer } from "./tools.ts";

export interface McpServeIO {
  stderr(data: string): void;
}

export interface McpServeOptions {
  stateDir?: string;
  io?: McpServeIO;
}

const USAGE = "usage: koichi mcp-serve --program <name> [--state-dir DIR]";
const PROCESS_IO: McpServeIO = {
  stderr: (s) => process.stderr.write(s),
};

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export async function runMcpServeCommand(
  argv: string[],
  opts: McpServeOptions = {},
): Promise<{ exitCode: number; output: unknown }> {
  const io = opts.io ?? PROCESS_IO;
  const fail = (message: string): { exitCode: number; output: unknown } => {
    io.stderr(`error: ${message}\n`);
    return { exitCode: EXIT_CODES.ERROR, output: undefined };
  };
  const programFlag = parseSingleFlag(argv, "--program");
  if (!programFlag.ok) return fail(`${programFlag.message}\n${USAGE}`);
  const stateFlag = parseSingleFlag(argv, "--state-dir");
  if (!stateFlag.ok) return fail(`${stateFlag.message}\n${USAGE}`);
  const rest = withoutFlags(argv, ["--program", "--state-dir"]);
  if (rest.length > 0 || programFlag.value === undefined) return fail(USAGE);
  const program = programFlag.value;
  const stateDir = stateFlag.value ?? opts.stateDir ?? defaultStateDir();
  const inside = insideReason(stateDir);
  if (inside !== null) return fail(inside);
  const loaded = await loadProgramCredential(stateDir, program);
  if (!loaded.ok) return fail(loaded.error);
  const connection = new DaemonConnection({
    stateDir,
    credential: loaded.credential,
    info: { name: "koichi-mcp-serve", version: KOICHI_VERSION, kind: "agent" },
  });
  let handle: ReturnType<typeof serveStdio>;
  try {
    handle = serveStdio(() => createKoichiMcpServer(connection), {
      onerror: (e) => io.stderr(`error: ${errorMessage(e)}\n`),
    });
  } catch (e) {
    await connection.close().catch(() => undefined);
    return fail(errorMessage(e));
  }
  await new Promise<void>((resolve) => {
    let finishing = false;
    const finish = (): void => {
      if (finishing) return;
      finishing = true;
      process.stdin.off("end", onEnd);
      process.stdin.off("close", onEnd);
      void (async () => {
        await handle.close().catch(() => undefined);
        await connection.close().catch(() => undefined);
        resolve();
      })();
    };
    const onEnd = (): void => finish();
    process.stdin.once("end", onEnd);
    process.stdin.once("close", onEnd);
    if (process.stdin.readableEnded || process.stdin.destroyed) setImmediate(finish);
  });
  return { exitCode: EXIT_CODES.SUCCESS, output: undefined };
}
