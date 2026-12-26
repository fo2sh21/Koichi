import { parseSingleFlag, withoutFlags } from "../core/cli-flags.ts";
import type { DaemonClient } from "../client/types.ts";
import { plainLine } from "../outside/card.ts";
import type { OutsideListResult } from "../protocol/outside.ts";
import { connectDaemon } from "./daemon-connect.ts";
import { EXIT_CODES } from "./exec/exec.ts";
import { ttyConfirm } from "./land.ts";
import { KOICHI_VERSION } from "./version.ts";

export interface OutsideIO {
  stdout(data: string): void;
  stderr(data: string): void;
  /** Must be answered by a person at a terminal; false when there is none. */
  confirm(question: string): Promise<boolean>;
}

const USAGE = "usage: cli.ts outside <list [--json] | approve <kind> <name> | remove <kind> <name>> [--project-root dir] [--state-dir dir]";

const PROCESS_IO: OutsideIO = {
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
  confirm: ttyConfirm,
};

function printedList(res: OutsideListResult): OutsideListResult {
  return {
    items: res.items.map((item) => ({ ...item, name: plainLine(item.name), card: item.card.map(plainLine) })),
    approvals: res.approvals.map((a) => ({ ...a, name: plainLine(a.name), by: plainLine(a.by), at: plainLine(a.at) })),
    errors: res.errors.map(plainLine),
  };
}

async function list(client: DaemonClient, projectRoot: string, json: boolean, io: OutsideIO): Promise<void> {
  const raw = await client.request<OutsideListResult>("outside.list", { projectRoot });
  const res = printedList(raw);
  if (json) {
    io.stdout(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }
  const blocks = res.items.map((item) => [`[${item.state}]`, ...item.card.map((line) => `  ${plainLine(line)}`)].join("\n"));
  const defined = new Set(res.items.map((i) => `${i.kind} ${i.name}`));
  for (const a of res.approvals) {
    if (!defined.has(`${a.kind} ${a.name}`)) blocks.push(`[approved, not set up here]\n  ${a.kind} ${plainLine(a.name)}, by ${plainLine(a.by)} at ${plainLine(a.at)}`);
  }
  io.stdout(`${blocks.length > 0 ? blocks.join("\n\n") : "no outside programs are set up here"}\n`);
  for (const error of res.errors) io.stderr(`error: ${plainLine(error)}\n`);
}

async function approve(client: DaemonClient, projectRoot: string, kind: string, name: string, io: OutsideIO): Promise<void> {
  const res = printedList(await client.request<OutsideListResult>("outside.list", { projectRoot }));
  const item = res.items.find((i) => i.kind === kind && i.name === name);
  if (!item) throw new Error(`no ${kind} named ${name} is set up here`);
  io.stdout(`${item.card.map(plainLine).join("\n")}\n`);
  if (item.state === "approved") {
    io.stdout("already approved\n");
    return;
  }
  const shownKind = plainLine(kind);
  const shownName = plainLine(name);
  if (item.hash === undefined) throw new Error("it cannot be approved until it can start");
  if (!(await io.confirm(`Approve ${shownKind} ${shownName}?`))) throw new Error("not approved; a person must answer y at a terminal");
  await client.request("outside.approve", { projectRoot, kind, name, hash: item.hash });
  io.stdout(`approved ${shownKind} ${shownName}\n`);
}

export async function runOutsideCommand(
  argv: string[],
  opts: { stateDir?: string; projectRoot: string; io?: OutsideIO },
): Promise<{ exitCode: number; output: unknown }> {
  const io = opts.io ?? PROCESS_IO;
  const failed = { exitCode: EXIT_CODES.ERROR, output: undefined };
  const stateFlag = parseSingleFlag(argv, "--state-dir");
  if (!stateFlag.ok) {
    io.stderr(`error: ${stateFlag.message}\n`);
    return failed;
  }
  const rootFlag = parseSingleFlag(argv, "--project-root");
  if (!rootFlag.ok) {
    io.stderr(`error: ${rootFlag.message}\n`);
    return failed;
  }
  const words = withoutFlags(argv, ["--state-dir", "--project-root"]).filter((a) => !a.startsWith("--"));
  const [sub, kind, name] = words;
  if (!(sub === "list" || ((sub === "approve" || sub === "remove") && kind && name))) {
    io.stderr(`error: ${USAGE}\n`);
    return failed;
  }
  let client: DaemonClient | null = null;
  try {
    client = await connectDaemon(opts.stateDir, false, undefined, () => {}, { name: "koichi-outside", version: KOICHI_VERSION, kind: "human" });
    if (sub === "list") await list(client, opts.projectRoot, argv.includes("--json"), io);
    else if (sub === "approve") await approve(client, opts.projectRoot, kind!, name!, io);
    else {
      const { removed } = await client.request<{ removed: number }>("outside.remove", { kind, name });
      const shownKind = plainLine(kind);
      const shownName = plainLine(name);
      io.stdout(removed > 0 ? `removed the approval of ${shownKind} ${shownName}\n` : `${shownKind} ${shownName} was not approved\n`);
    }
    return { exitCode: EXIT_CODES.SUCCESS, output: undefined };
  } catch (e) {
    io.stderr(`error: ${plainLine(e instanceof Error ? e.message : String(e))}\n`);
    return failed;
  } finally {
    await client?.close().catch(() => undefined);
  }
}
