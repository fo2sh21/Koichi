const READ_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  pr: new Set(["list", "view", "status", "diff", "checks"]),
  issue: new Set(["list", "view", "status"]),
  repo: new Set(["list", "view"]),
  run: new Set(["list", "view"]),
  workflow: new Set(["list", "view"]),
  release: new Set(["list", "view"]),
  search: new Set(["code", "commits", "issues", "prs", "repos"]),
  auth: new Set(["status"]),
};

const VALUE_FLAGS = new Set([
  "-X",
  "--method",
  "-R",
  "--repo",
  "-f",
  "-F",
  "--field",
  "--raw-field",
  "--input",
  "-H",
  "--header",
  "--hostname",
  "-q",
  "--jq",
  "-t",
  "--template",
]);

export function extractNonFlags(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      out.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("-")) {
      if (VALUE_FLAGS.has(a)) i += 1;
      continue;
    }
    out.push(a);
  }
  return out;
}

function isReadOnlyApi(args: readonly string[]): boolean {
  let hasEndpoint = false;
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      if (i + 1 < args.length) hasEndpoint = true;
      break;
    }
    if (a === "--help" || a === "-h" || a === "--version") return false;
    if (
      a === "-f" ||
      a.startsWith("-f") ||
      a === "-F" ||
      a.startsWith("-F") ||
      a === "--raw-field" ||
      a.startsWith("--raw-field=") ||
      a === "--field" ||
      a.startsWith("--field=") ||
      a === "--input" ||
      a.startsWith("--input=")
    ) {
      return false;
    }
    // pflag lets the boolean -i carry other short flags: -iXDELETE, -if a=b.
    if (/^-i+[^-i]/.test(a)) return false;
    if (a === "-X" || a === "--method") {
      const method = args[i + 1];
      if (method === undefined) return false;
      const upper = method.toUpperCase();
      if (upper !== "GET" && upper !== "HEAD") return false;
      i += 1;
      continue;
    }
    if (a.startsWith("-X") && a.length > 2) {
      const raw = a.slice(2);
      const method = (raw.startsWith("=") ? raw.slice(1) : raw).toUpperCase();
      if (method !== "GET" && method !== "HEAD") return false;
      continue;
    }
    if (a.startsWith("--method=")) {
      const method = a.slice("--method=".length).toUpperCase();
      if (method !== "GET" && method !== "HEAD") return false;
      continue;
    }
    if (a.startsWith("-")) {
      if (VALUE_FLAGS.has(a)) i += 1;
      continue;
    }
    hasEndpoint = true;
  }
  return hasEndpoint;
}

export function isGhRead(args: readonly string[]): boolean {
  const nonFlags = extractNonFlags(args);
  const hasHelpOrVersion = args.some((a) => a === "--help" || a === "-h" || a === "--version");
  const sub1 = args.length > 0 && !args[0]!.startsWith("-") ? args[0]! : undefined;
  const sub2 = nonFlags.length >= 2 && nonFlags[0] === sub1 ? nonFlags[1] : undefined;

  let isRead = false;
  if (!hasHelpOrVersion && sub1 !== undefined) {
    if (sub1 === "auth" && args.some((a) => a.startsWith("--show-token") || /^-[a-zA-Z]*t/.test(a))) return false;
    if (sub1 === "status") {
      isRead = true;
    } else if (sub1 === "api") {
      isRead = isReadOnlyApi(args);
    } else if (sub2 !== undefined && READ_SUBCOMMANDS[sub1]?.has(sub2)) {
      isRead = true;
    }
  }
  return isRead;
}
