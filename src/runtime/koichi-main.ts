import { runTuiCommand } from "./tui-cmd.ts";
import { isCompiled } from "./compiled.ts";
import { KOICHI_VERSION } from "./version.ts";

export type KoichiRoute = "tui" | "help" | "version" | "cli";

export function routeKoichi(argv: string[]): KoichiRoute {
  const first = argv[0];
  if (first === "--help" || first === "-h") return "help";
  if (first === "--version" || first === "-v") return "version";
  if (first === undefined || first.startsWith("-")) return "tui";
  return "cli";
}

function printHelp(): void {
  console.log("koichi: open the TUI for this folder");
  console.log("usage: koichi [--continue|-c] [--model spec] [--session id] [--mode plan|build|smart|auto] [--project-root dir] [--state-dir dir]");
  console.log("  --continue, -c   resume the latest session for this folder");
  console.log("  --model spec     use this model for one run");
  console.log("  --session id     open this session");
  console.log("  --mode mode      plan, build, smart, or auto");
  console.log("  --help, -h       print this help");
  console.log("  --version, -v    print the version");
  console.log("  connect <name>   let another program use Koichi as you (asks first)");
  console.log("  mcp-serve        stdio MCP server for a connected program (--program <name>)");
  console.log("  disconnect <name> remove a connected program and its stored key");
  console.log("other subcommands: koichi exec|tui|serve|update|run|resume|audit|replay|doctor|... (see cli.ts)");
}

function printVersion(): void {
  console.log(KOICHI_VERSION);
}

export async function koichiMain(argv: string[]): Promise<number> {
  try {
    if (isCompiled()) {
      const { cleanupOldExecutable } = await import("./update/swap.ts");
      await cleanupOldExecutable(process.execPath);
    }
    const route = routeKoichi(argv);
    if (route === "help") {
      printHelp();
      return 0;
    }
    if (route === "version") {
      printVersion();
      return 0;
    }
    if (route === "tui") {
      return await runTuiCommand(argv.map((a) => (a === "-c" ? "--continue" : a)));
    }
    if (argv[0] === "tui") return await runTuiCommand(argv.slice(1));
    const [{ runCli }, { sanitizeCliText }, { withServeLog }] = await Promise.all([
      import("./cli.ts"),
      import("./cli-sanitize.ts"),
      import("./serve-log.ts"),
    ]);
    const { exitCode, output } = await withServeLog(argv, () => runCli(argv));
    if (output !== undefined) console.log(typeof output === "string" ? sanitizeCliText(output) : JSON.stringify(output, null, 2));
    return exitCode;
  } catch (e) {
    process.stderr.write(`koichi: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}
