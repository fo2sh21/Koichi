import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { inlineCodeOf } from "../../tools/run_cmd/inline-code.ts";
import { interpreterScriptFiles } from "../../tools/run_cmd/keystore-deny.ts";
import { POSIX_SHELLS, shellInlineScript, wrappedArgvs } from "../../tools/run_cmd/keystore-unwrap.ts";
import { isGitPushArgv, outwardEffects } from "../../tools/run_cmd/outward-effects.ts";
import { parseCommand } from "../../tools/run_cmd/parse.ts";
import { unparsedPathArgs } from "../../tools/run_cmd/outside-args.ts";
import { classifyStage, exeBaseOf } from "../../tools/run_cmd/table.ts";
import { runCmdWriteTargetDetails } from "../../tools/run_cmd/write-targets.ts";
import { describePath, readForReview, type EvidenceDraft, type EvidenceScope } from "./evidence.ts";
import { pushEvidence } from "./evidence-push.ts";
import { scrubText } from "./input.ts";

const MAX_TARGETS = 12;
const MAX_SCRIPTS = 6;
const OTHER_INTERPRETERS = new Set([...POSIX_SHELLS, "source", ".", "ruby", "perl", "php", "lua", "osascript"]);
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const SCRIPT_WORDS = new Set(["test", "start", "stop", "restart"]);
const UPLOADERS = new Set(["scp", "sftp", "rsync", "ssh", "nc", "ncat", "ftp"]);
const UPLOAD_FLAG = /^(-d|-F|-T|--data(-\w+)?|--json|--form(-string)?|--upload-file|--post-(data|file)|--body-(data|file))(=|$)|^-[dFT]./;

// The command parser refuses redirections, and one `2>&1` should not hide which scripts run.
const REDIRECT = /(?:\d|&)?>{1,2}\s*(&\d|[^\s;|&<>]+)/g;
const RUNS_CODE = /\.(sh|bash|js|mjs|cjs|ts|py|rb|pl|php|ps1)\b|\b(bash|sh|zsh|node|bun|deno|python\S*|ruby|perl|npm|pnpm|yarn|make|source|eval|xargs)\b/;

const absIn = (cwd: string, path: string): string => (isAbsolute(path) ? resolve(path) : resolve(cwd, path));

function sendsData(argv: readonly string[]): boolean {
  const exe = exeBaseOf(argv[0] ?? "");
  if (UPLOADERS.has(exe)) return true;
  if (exe !== "curl" && exe !== "wget") return false;
  return argv.some((a, i) => UPLOAD_FLAG.test(a) || (/^(-X|--request|--method)/.test(a) && /POST|PUT|PATCH|DELETE/i.test(`${a} ${argv[i + 1] ?? ""}`)));
}

export function commandEvidence(rec: Record<string, unknown>, scope: EvidenceScope): EvidenceDraft {
  const draft: EvidenceDraft = { sections: [], gaps: [], sendsOut: false };
  const command = String(rec.command ?? "");
  const base = typeof rec.cwd === "string" && rec.cwd.length > 0 ? absIn(scope.projectRoot, rec.cwd) : resolve(scope.projectRoot);

  const targets = [...new Map(runCmdWriteTargetDetails(rec, scope.projectRoot).map((t) => [t.path, t])).values()];
  const place = (path: string): string => (relative(scope.projectRoot, path).startsWith("..") || isAbsolute(relative(scope.projectRoot, path)) ? "outside the project" : "in the project");
  const lines = targets.slice(0, MAX_TARGETS).map((t) => `${t.path}: ${place(t.path)}, ${describePath(t.path)}${t.wholeTree ? ", everything below it" : ""}`);
  if (targets.length > MAX_TARGETS) draft.gaps.push(`${targets.length - MAX_TARGETS} more paths this command writes`);
  lines.push("Undo: Koichi does not back up what a command changes.");
  const pathsAt = draft.sections.length;
  draft.sections.push({ title: "Paths the command is known to write", text: scrubText(lines.join("\n")) });

  const rewritten = new Set(targets.map((t) => t.path.toLowerCase()));
  const unparsed: string[] = [];
  const named = new Set<string>();
  const seen = new Set<string>();
  const showScript = (path: string): void => {
    if (seen.has(path)) return;
    seen.add(path);
    if (seen.size > MAX_SCRIPTS) {
      draft.gaps.push(`the script ${path}: too many scripts in one command`);
      return;
    }
    if (rewritten.has(path.toLowerCase())) draft.gaps.push(`the script ${path}: this command may rewrite it before running it`);
    const file = readForReview(path, scope);
    if ("text" in file) draft.sections.push({ title: `Script it runs, ${path}`, text: file.text });
    else draft.gaps.push(`the script ${path}: ${"hidden" in file ? file.hidden : "it does not exist yet"}`);
  };

  const visit = (text: string, startCwd: string, depth: number): void => {
    let parsed = parseCommand(text);
    if (!parsed.ok) {
      for (const [, path] of text.matchAll(REDIRECT)) if (!path!.startsWith("&")) rewritten.add(absIn(startCwd, path!).toLowerCase());
      parsed = parseCommand(text.replace(REDIRECT, " "));
    }
    if (!parsed.ok) {
      if (RUNS_CODE.test(text)) draft.gaps.push("which scripts it runs: the command could not be split into parts");
      return;
    }
    let cwd = startCwd;
    parsed.chain.stages.forEach(({ argv }, i) => {
      if (exeBaseOf(argv[0] ?? "") === "cd" && argv[1] !== undefined) {
        cwd = absIn(cwd, argv[1]);
        return;
      }
      const effects = outwardEffects(argv);
      if (effects.length > 0) draft.sendsOut = true;
      if (effects.includes("external_service")) draft.publishes = true;
      if (!classifyStage(argv).readOnly) unparsedPathArgs(exeBaseOf(argv[0] ?? ""), argv).forEach((p) => showUnparsed(absIn(cwd, p), argv[0]!));
      for (const one of [argv, ...wrappedArgvs(argv)]) visitArgv(one, cwd, depth, i > 0 && parsed.chain.ops[i - 1] === "|");
    });
  };

  const showUnparsed = (path: string, exe: string): void => {
    if (place(path) === "in the project" || targets.some((t) => t.path === path) || named.has(path)) return;
    named.add(path);
    unparsed.push(`${path}: outside the project, ${describePath(path)}, given to ${exe}`);
  };

  const visitArgv = (argv: readonly string[], cwd: string, depth: number, piped: boolean): void => {
    const exe = exeBaseOf(argv[0] ?? "");
    const rest = argv.slice(1);
    if (sendsData(argv)) draft.sendsOut = true;
    if (isGitPushArgv(argv)) {
      const push = pushEvidence(argv, cwd, scope);
      if (push.text !== "") draft.sections.push({ title: "What the push sends", text: push.text });
      draft.gaps.push(...push.gaps);
      return;
    }
    const direct = argv[0] ?? "";
    if (/[\\/]/.test(direct) && "text" in readForReview(absIn(cwd, direct), scope)) showScript(absIn(cwd, direct));
    const scripts = interpreterScriptFiles(argv, cwd).map((s) => absIn(cwd, s));
    scripts.forEach(showScript);
    if (PACKAGE_MANAGERS.has(exe)) showPackageScript(rest, cwd, depth);
    const inline = shellInlineScript(argv) ?? inlineCodeOf(exe, rest);
    if (inline !== null || scripts.length > 0) return;
    const words = rest.filter((a) => !a.startsWith("-"));
    if (OTHER_INTERPRETERS.has(exe) && words.length > 0) {
      const paths = words.map((w) => absIn(cwd, w));
      showScript(paths.find((p) => !("absent" in readForReview(p, scope))) ?? paths[0]!);
    } else if (piped && words.length === 0 && (OTHER_INTERPRETERS.has(exe) || /^(node|bun|deno|python[\d.]*|py|powershell|pwsh)$/.test(exe))) {
      draft.gaps.push(`the code piped into ${exe}`);
    }
  };

  const showPackageScript = (rest: readonly string[], cwd: string, depth: number): void => {
    const words = rest.filter((a) => !a.startsWith("-"));
    const name = words[0] === "run" || words[0] === "run-script" ? words[1] : SCRIPT_WORDS.has(words[0] ?? "") ? words[0] : undefined;
    if (name === undefined || depth > 2) return;
    let dir = cwd;
    let file = readForReview(join(dir, "package.json"), scope);
    while ("absent" in file && dirname(dir) !== dir && dir !== resolve(scope.projectRoot)) {
      dir = dirname(dir);
      file = readForReview(join(dir, "package.json"), scope);
    }
    let scripts: Record<string, unknown> = {};
    try {
      scripts = "text" in file ? ((JSON.parse(file.text) as { scripts?: Record<string, unknown> }).scripts ?? {}) : {};
    } catch {}
    const found = [`pre${name}`, name, `post${name}`].filter((n) => typeof scripts[n] === "string");
    if (!found.includes(name)) {
      draft.gaps.push(`the package script "${name}": it was not found`);
      return;
    }
    const title = `Package script ${name} in ${join(dir, "package.json")}`;
    if (draft.sections.some((s) => s.title === title)) return;
    draft.sections.push({ title, text: found.map((n) => `${n}: ${String(scripts[n])}`).join("\n") });
    for (const n of found) visit(String(scripts[n]), dir, depth + 1);
  };

  visit(command, base, 0);
  if (unparsed.length > 0) {
    draft.sections.splice(pathsAt + 1, 0, { title: "Outside paths it names", text: scrubText(unparsed.slice(0, MAX_TARGETS).join("\n")) });
    draft.gaps.push("whether the outside paths it names are read or written: Koichi does not know this program");
  }
  draft.gaps = [...new Set(draft.gaps)].map(scrubText);
  return draft;
}
