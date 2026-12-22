import { wrappedArgvs } from "./keystore-unwrap.ts";
import { parseCommand } from "./parse.ts";
import { exeBaseOf } from "./table.ts";
import { isVercelExe } from "./vercel.ts";

export { wrappedArgvs };

export function commandTaintsOutput(command: string): boolean {
  if (command.length === 0) return false;
  const parsed = parseCommand(command);
  if (!parsed.ok) return false;
  return parsed.chain.stages.some((s) =>
    [s.argv, ...wrappedArgvs(s.argv)].some((argv) => isVercelExe(exeBaseOf(argv[0] ?? ""))),
  );
}
