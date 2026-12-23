const SCHTASKS_READS = new Set(["query", "showsid", "?"]);
const SC_READS = new Set(["query", "queryex", "qc", "qdescription", "qfailure", "qtriggerinfo", "enumdepend", "getdisplayname", "getkeyname", "sdshow"]);
const REG_WRITES = new Set(["add", "delete", "import", "copy", "restore", "load", "unload"]);
const SYSTEMCTL_READS = new Set(["status", "show", "cat", "is-active", "is-enabled", "is-failed", "help"]);
const LAUNCHCTL_READS = new Set(["list", "print", "help", "version"]);
const NET_SERVICE = new Set(["start", "stop", "pause", "continue"]);
const PACKAGE_WRITES = new Set(["install", "i", "add", "update", "upgrade", "up", "uninstall", "remove", "rm", "un", "link", "ln"]);

function slashCommand(rest: readonly string[]): string | null {
  const first = rest.find((a) => /^[/-]/.test(a));
  return first === undefined ? null : first.slice(1).toLowerCase();
}

function scChanges(rest: readonly string[]): boolean {
  const args = rest[0]?.startsWith("\\\\") ? rest.slice(1) : rest;
  return args.length > 0 && !SC_READS.has(args[0]!.toLowerCase());
}

function netChanges(rest: readonly string[]): boolean {
  const sub = rest[0]?.toLowerCase() ?? "";
  const args = rest.slice(1);
  if (args.some((a) => /^\/(add|delete|del|active)(:|$)/i.test(a))) return true;
  const named = args.filter((a) => !a.startsWith("/"));
  if (NET_SERVICE.has(sub)) return named.length > 0;
  if (sub === "user") return named.length > 1;
  if (sub === "share") return named.some((a) => a.includes("="));
  if (sub === "use" || sub === "accounts" || sub === "config") return args.some((a) => !/^\/(domain|\?)$/i.test(a) && a.toLowerCase() !== "server" && a.toLowerCase() !== "workstation");
  return false;
}

function globalPackageChange(exe: string, rest: readonly string[]): boolean {
  if (exe === "yarn") return rest[0] === "global" && PACKAGE_WRITES.has(rest[1] ?? "");
  if (!rest.some((a) => PACKAGE_WRITES.has(a))) return false;
  return rest.some((a, i) => a === "-g" || a === "--global" || a === "--global=true" || a === "--location=global" || (a === "--location" && rest[i + 1] === "global"));
}

export function changesSystem(exe: string, rest: readonly string[]): boolean {
  switch (exe) {
    case "schtasks": {
      const sub = slashCommand(rest);
      return sub !== null && !SCHTASKS_READS.has(sub);
    }
    case "sc":
      return scChanges(rest);
    case "reg":
      return REG_WRITES.has(rest[0]?.toLowerCase() ?? "");
    case "net":
    case "net1":
      return netChanges(rest);
    case "setx":
    case "taskkill":
      return rest.length > 0 && !rest.includes("/?");
    case "pkill":
    case "killall":
      return rest.some((a) => !a.startsWith("-"));
    case "systemctl": {
      const sub = rest.find((a) => !a.startsWith("-"));
      return sub !== undefined && !SYSTEMCTL_READS.has(sub) && !sub.startsWith("list-");
    }
    case "launchctl":
      return rest.length > 0 && !LAUNCHCTL_READS.has(rest[0]!);
    case "crontab":
      return rest.length > 0 && !rest.includes("-l");
    case "npm":
    case "pnpm":
    case "bun":
    case "yarn":
      return globalPackageChange(exe, rest);
    default:
      return false;
  }
}
