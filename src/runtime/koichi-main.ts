import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import { runTuiCommand } from "./tui-cmd.ts";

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
  console.log("other subcommands: koichi exec|tui|serve|run|resume|audit|replay|doctor|... (see cli.ts)");
}

function printVersion(): void {
  const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf8")) as {
    version: string;
  };
  console.log(pkg.version);
}

export async function koichiMain(argv: string[]): Promise<number> {
  try {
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
    const { exitCode, output } = await runCli(argv);
    if (output !== undefined) console.log(typeof output === "string" ? output : JSON.stringify(output, null, 2));
    return exitCode;
  } catch (e) {
    process.stderr.write(`koichi: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}
