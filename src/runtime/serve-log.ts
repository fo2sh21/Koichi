import { format, inspect } from "node:util";
import { requireSingleFlag } from "../core/cli-flags.ts";
import { writeDaemonLog } from "../daemon/daemon-log.ts";
import { DaemonAlreadyRunningError } from "../daemon/lock.ts";
import { KOICHI_VERSION } from "./version.ts";

/** Process-wide hooks, so only the real entry points may call this, never `runServeCommand` or a test process. */
export async function withServeLog<T>(argv: readonly string[], run: () => Promise<T>): Promise<T> {
  if (argv[0] !== "serve") return await run();
  const stateDir = requireSingleFlag(argv, "--state-dir");
  const { error: printError, warn: printWarn } = console;
  console.error = (...args: unknown[]): void => {
    writeDaemonLog(stateDir, "error", format(...args));
    printError(...args);
  };
  console.warn = (...args: unknown[]): void => {
    writeDaemonLog(stateDir, "warn", format(...args));
    printWarn(...args);
  };
  const crash = (kind: string) => (cause: unknown): void => {
    writeDaemonLog(stateDir, "error", `daemon crashed (${kind}): ${inspect(cause)}`);
    try {
      printError(cause);
    } finally {
      process.exit(1);
    }
  };
  const onException = crash("uncaught exception");
  const onRejection = crash("unhandled rejection");
  process.on("uncaughtException", onException);
  process.on("unhandledRejection", onRejection);
  writeDaemonLog(stateDir, "info", `daemon starting (version ${KOICHI_VERSION})`);
  try {
    const result = await run();
    writeDaemonLog(stateDir, "info", "daemon stopped");
    return result;
  } catch (e) {
    // Two clients can start a daemon at once; the one that loses is not a fault.
    if (e instanceof DaemonAlreadyRunningError) writeDaemonLog(stateDir, "warn", e.message);
    else writeDaemonLog(stateDir, "error", `daemon failed: ${inspect(e)}`);
    throw e;
  } finally {
    process.off("uncaughtException", onException);
    process.off("unhandledRejection", onRejection);
    console.error = printError;
    console.warn = printWarn;
  }
}
