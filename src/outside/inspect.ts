import { sha256Hex } from "../core/state-dir.ts";
import { resolveNodeBin } from "../tools/run_cmd/node-bin.ts";
import { resolveExecutable } from "../tools/run_cmd/resolve-exe.ts";
import { hashFile, hashFolder, namedPath, type NamedPath } from "./files.ts";
import { OutsideItemError, type OutsideItem } from "./item.ts";
import { packagesOf, programName } from "./packages.ts";

export interface ItemStart {
  readonly file: string;
  readonly args: readonly string[];
}

export interface Inspected {
  /** Changes with any part of the definition and with any byte of a file it names. */
  readonly hash: string;
  /** One hash per part, never the value itself, so that a later card can name what changed. */
  readonly parts: Readonly<Record<string, string>>;
  readonly pins: readonly string[];
  readonly warnings: readonly string[];
  /** The exact program and arguments that were hashed; set for programs only. */
  readonly start?: ItemStart;
}

export interface InspectOptions {
  /** The folder of the running session, whose programs a bare name must never find. */
  readonly projectRoot: string;
  readonly env?: NodeJS.ProcessEnv;
}

const INTERPRETER = /^(?:node|bun|deno|ruby|perl|php|java|python[\d.]*|py)$/;
const NODE_SCRIPT = /\.[cm]?js$/i;
const isRunner = (command: string, args: readonly string[]): boolean => packagesOf(command, args).type === "packages";

function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v: unknown) =>
    typeof v === "object" && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
  );
}

function checkPackages(item: OutsideItem, command: string, args: readonly string[]): { pins: string[]; warnings: string[] } {
  const use = packagesOf(command, args);
  if (use.type === "none") return { pins: [], warnings: [] };
  const problem = use.type === "unclear" ? use.reason : use.loose.length > 0 ? `${use.loose.join(", ")} has no exact version` : null;
  if (problem && item.layer !== "user") throw new OutsideItemError(`${problem}; a project item must name one`);
  return {
    pins: use.type === "packages" ? use.specs.map((s) => `package ${s}`) : [],
    warnings: problem ? [`${problem}, so what runs can change without a new question`] : [],
  };
}

function resolveProgram(command: string, item: OutsideItem, opts: InspectOptions): { file: string; before: string[]; named: NamedPath | null; hashed: string } {
  const env = opts.env ?? process.env;
  if (!/[\\/]/.test(command)) {
    const found = resolveExecutable(command, { projectRoot: opts.projectRoot, env });
    if (found.kind === "refused") throw new OutsideItemError(found.reason);
    if (found.kind === "file") return { file: found.path, before: [], named: null, hashed: found.path };
    return { ...nodeScript(found.script, opts), named: null, hashed: found.script };
  }
  const named = namedPath(command, item.projectRoot);
  if (!named || named.state !== "file") throw new OutsideItemError(`the program ${command} was not found`);
  if (/\.(?:cmd|bat|ps1)$/i.test(named.abs)) throw new OutsideItemError(`${command} is a shell script; name the program it starts`);
  return { ...(NODE_SCRIPT.test(named.abs) ? nodeScript(named.abs, opts) : { file: named.abs, before: [] }), named, hashed: named.abs };
}

function nodeScript(script: string, opts: InspectOptions): { file: string; before: string[] } {
  const node = resolveNodeBin(opts.projectRoot, opts.env ?? process.env);
  if (!node.ok) throw new OutsideItemError("node was not found");
  return { file: node.file, before: [script] };
}

function inspectProgram(item: OutsideItem, command: string, args: readonly string[], opts: InspectOptions, parts: Record<string, string>) {
  const { pins, warnings } = checkPackages(item, command, args);
  const program = resolveProgram(command, item, opts);
  const interpreter = INTERPRETER.test(programName(command));
  const addFile = (label: string, abs: string): void => {
    parts[`file ${label}`] = hashFile(abs);
    pins.push(`file ${label} ${parts[`file ${label}`]!.slice(0, 12)}`);
  };
  parts["command"] = sha256Hex(command);
  // A well-known runner or interpreter found on the PATH is updated often; the package version or script it runs is the pin.
  if (program.named || !(interpreter || isRunner(command, args))) addFile(program.named?.label ?? `program ${command}`, program.hashed);

  const use = packagesOf(command, args);
  const specs = new Set(use.type === "packages" ? use.specs : []);
  let scriptSeen = !interpreter;
  const finalArgs = args.map((arg, i) => {
    parts[`argument ${i + 1}`] = sha256Hex(arg);
    if (specs.has(arg)) return arg;
    const flag = /^(--?[^=\\/]+=)(.+)$/.exec(arg);
    const path = namedPath(flag ? flag[2]! : arg, item.projectRoot);
    if (!path) return arg;
    if (path.state === "file") addFile(path.label, path.abs);
    // An interpreter would look for `x.js` or `x/index.js` itself, and that file would be outside the hash.
    else if (!scriptSeen) throw new OutsideItemError(`${arg} must name an existing file`);
    else parts[`path ${path.label}`] = path.state;
    if (path.state === "file" && !flag && !args[i - 1]?.startsWith("-")) scriptSeen = true;
    return `${flag?.[1] ?? ""}${path.abs}`;
  });
  return { pins, warnings, start: Object.freeze({ file: program.file, args: Object.freeze([...program.before, ...finalArgs]) }) };
}

/** Reads the item as it is on disk now. The approval, the start and the card all use this one answer. */
export function inspectItem(item: OutsideItem, opts: InspectOptions): Inspected {
  const parts: Record<string, string> = {};
  let pins: string[] = [];
  let warnings: string[] = [];
  let start: ItemStart | undefined;
  for (const [name, value] of Object.entries(item.env)) parts[`variable ${name}`] = sha256Hex(value);
  for (const [name, value] of Object.entries(item.headers)) parts[`header ${name}`] = sha256Hex(value);
  for (const [name, value] of Object.entries(item.settings)) parts[`setting ${name}`] = sha256Hex(canonical(value));
  if (item.run.type === "http") parts["address"] = sha256Hex(item.run.url);
  if (item.run.type === "folder") {
    const folder = namedPath(item.run.path, item.projectRoot);
    if (!folder || folder.state !== "folder") throw new OutsideItemError(`the folder ${item.run.path} was not found`);
    for (const [name, hash] of Object.entries(hashFolder(folder.abs))) parts[`file ${name}`] = hash;
  }
  if (item.run.type === "program") ({ pins, warnings, start } = inspectProgram(item, item.run.command, item.run.args, opts, parts));
  const hash = sha256Hex(canonical({ kind: item.kind, name: item.name, owner: item.layer === "user" ? "user" : "project", parts }));
  return { hash, parts, pins, warnings, ...(start ? { start } : {}) };
}
