import type { SqlDb } from "../core/sqlite.ts";
import type { GuideCheckFn, GuideSet } from "../guides/service.ts";
import type { McpCheckFn, McpSet, McpToolMark } from "../mcp/types.ts";
import type { SkillOpenWho, SkillSet } from "../skills/skill-set.ts";
import type { ToolInputIssue, ToolInputSchema } from "./input-schema.ts";
import type { SeenSpan } from "./seen-reads.ts";

export type ToolTier = "read" | "write" | "spawn" | "network" | "gui" | "opaque" | "config" | "persistent";
export type EffectClass =
  | "read"
  | "file_write"
  | "git_commit"
  | "process_spawn"
  | "gui_action"
  | "network_call"
  | "external_service"
  | "spawn"
  | "opaque"
  | "self_config"
  | "persistent_effect";
export type Reversibility = "reversible" | "compensable" | "irreversible";

export const EFFECT_CLASS_RANK: Readonly<Record<EffectClass, number>> = Object.freeze({
  read: 0,
  file_write: 1,
  git_commit: 1,
  process_spawn: 2,
  gui_action: 3,
  network_call: 4,
  external_service: 4,
  spawn: 4,
  opaque: 5,
  self_config: 5,
  persistent_effect: 5,
});

export const ALWAYS_ASK_EFFECT_CLASSES: ReadonlySet<EffectClass> = new Set([
  "network_call",
  "external_service",
  "opaque",
  "self_config",
  "persistent_effect",
]);

export function isValidDeclaredEffectClass(declared: EffectClass, registryEffective: EffectClass): boolean {
  if (declared === registryEffective) return true;
  if (registryEffective === "self_config" || registryEffective === "persistent_effect") return false;
  return EFFECT_CLASS_RANK[declared] > EFFECT_CLASS_RANK[registryEffective];
}

// Body pieces need 16+ characters so prose after a header stays; the repeat limits bound what StreamScrubber holds back.
const PEM_SEP = String.raw`(?:\s|\\+[rn]){1,64}`;
const PEM_META = String.raw`(?:(?:Proc-Type|DEK-Info):[^\r\n\\]{0,200}${PEM_SEP}){0,4}`;
const PEM_CHUNK = String.raw`[A-Za-z0-9+/]{16,16384}={0,2}`;
const PEM_SHORT = String.raw`[A-Za-z0-9+/]{1,15}={0,2}`;
const PEM_END = String.raw`-----END [A-Z ]*PRIVATE KEY-----`;
const PEM_TAIL = `(?:${PEM_SEP}(?:(?:${PEM_SHORT}${PEM_SEP})?${PEM_END}|${PEM_SHORT}$))?`;
const PEM_BODY = `(?:${PEM_SEP}${PEM_META}${PEM_CHUNK}(?:${PEM_SEP}${PEM_CHUNK}){0,400}${PEM_TAIL})?`;
export const PEM_PRIVATE_KEY = new RegExp(String.raw`-----BEGIN [A-Z ]*PRIVATE KEY-----${PEM_BODY}`, "g");

export const SECRET_VALUE_PATTERNS: readonly RegExp[] = Object.freeze([
  // Dashed and underscored keys (sk-ant-, sk-proj-). \b keeps "task-12345678" and "ask-then-write" out;
  // the old unanchored sk- pattern refused writes containing them.
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /hf_[A-Za-z0-9]{8,}/g,
  /gh[pousr]_[A-Za-z0-9]{8,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  PEM_PRIVATE_KEY,
  /\bxapp-\d-[A-Za-z0-9-]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  // Fixed length: npm_package_version and friends are ordinary env names.
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{12,}/g,
  /\bAIza[0-9A-Za-z_-]{35,}/g,
  /\baws_secret_access_key\s*[=:]\s*[A-Za-z0-9/+]{40}/gi,
  /\bxox[a-z]-[A-Za-z0-9_/-]{8,}/g,
]);

export interface ToolContext {
  projectRoot: string;
  abs?: string;
  stateDir?: string;
  harnessRoot?: string;
  allowedRoots?: readonly string[];
  approvedBy?: string | null;
  scratchDir?: string;
  extraProjectRoots?: readonly string[];
  autoTier?: boolean;
  runId?: string;
  sessionId?: string;
  editPolicy?: "exact" | "cascade";
  allowedTools?: readonly string[];
  knownTools?: readonly string[];
  signal?: AbortSignal;
  seen?: ReadonlyMap<string, readonly SeenSpan[]>;
  script?: ScriptHost;
  inScript?: boolean;
  taintLookup?: (tool: string, args: unknown) => boolean;
  skills?: SkillSet;
  guides?: GuideSet;
  guideCheck?: GuideCheckFn;
  mcp?: McpSet;
  /** False or absent: no server may start (plan mode). */
  mcpMayStart?: boolean;
  mcpCheck?: McpCheckFn;
  touchedPaths?: readonly string[];
  skillOpens?: ReadonlyMap<string, number>;
  onSkillOpened?: (info: { name: string; hash: string; who: SkillOpenWho }) => void;
  refusedSkillFile?: (abs: string) => string | null;
  allowedSkillRoots?: readonly string[];
  log?: SqlDb;
}

export interface ScriptHost {
  readonly tools: readonly string[];
  call(tool: string, args: unknown): Promise<unknown>;
  help(tool: string): string;
}

export interface ResolvedTarget {
  abs: string;
  size: number;
  mtimeMs?: number;
  exists?: boolean;
  effectiveEffectClass?: EffectClass;
  reversibility?: Reversibility;
}

export interface CompensateSpec {
  description: string;
  run: (effectPayload: unknown, ctx: ToolContext) => void | Promise<void>;
}

export interface Classification {
  effectClass: EffectClass;
  readOnly: boolean;
  grantKey: string;
  outsideWrite: boolean;
  outsideReadOnly?: true;
  /** A path outside the project is named, but whether it is written is unknown. */
  outsideUnclear?: true;
  alsoEffects?: readonly EffectClass[];
  runsProjectCode: boolean;
}

export interface MovedFileRecord {
  fromAbs: string;
  toAbs: string;
  sha256: string;
  size: number;
  blobRef: string | null;
  blobExcludedReason?: string;
  toExistedBefore: boolean;
  toPreSha256: string | null;
  toBackupBlobRef: string | null;
}

export interface DeletedFileRecord {
  abs: string;
  preSha256: string | null;
  backupBlobRef: string | null;
  blobExcludedReason?: string;
}

export interface ToolDef {
  name: string;
  /** Set by defineTool() for every tool that is not built in. */
  readonly added?: true;
  /** Set only for a tool of a connected server. */
  readonly mcp?: McpToolMark;
  version?: string;
  // No volatile content: it is hashed into the registry version.
  description: string;
  inputSchema: ToolInputSchema;
  schemaVersion: number;
  tier: ToolTier;
  effectClass?: EffectClass;
  reversibility?: Reversibility;
  compensate?: CompensateSpec;
  paths?: string[];
  autoGrant?: boolean;
  concurrency?: "parallel" | "serial";
  checkpointWorkspace?: boolean;
  classify?: (args: unknown, ctx: ToolContext) => Classification;
  classifyRange?: readonly EffectClass[];
  fold?: (result: unknown, maxChars: number) => unknown;
  taintsOutput?: boolean | ((args: unknown) => boolean);
  outputSource?: "project_file";
  validate: (args: unknown, projectRoot: string) => string | null;
  resolve?: (args: unknown, projectRoot: string, opts?: { allowedRoots?: readonly string[]; stateDir?: string; harnessRoot?: string; autoTier?: boolean; refusedSkillFile?: (abs: string) => string | null; allowedSkillRoots?: readonly string[] }) => ResolvedTarget | { reason: string };
  run: (args: unknown, ctx: ToolContext) => unknown | Promise<unknown>;
  maxRunMs?: (args: unknown) => number | undefined;
}

export function effectClassOf(def: Pick<ToolDef, "effectClass" | "tier">): EffectClass {
  return def.effectClass ?? (def.tier === "read" ? "read" : "file_write");
}

export function concurrencyOf(def: Pick<ToolDef, "concurrency" | "effectClass" | "tier">): "parallel" | "serial" {
  if (def.concurrency) return def.concurrency;
  return effectClassOf(def) === "read" ? "parallel" : "serial";
}

export function toolOutputSource(def: Pick<ToolDef, "taintsOutput" | "outputSource">, args: unknown): "external" | "project_file" | "tool" {
  const tainted = typeof def.taintsOutput === "function" ? def.taintsOutput(args) : def.taintsOutput === true;
  if (tainted) return "external";
  return def.outputSource ?? "tool";
}

// The semantic reason must win: tests and logs pin the existing deny strings.
export function schemaDenyReason(issues: readonly ToolInputIssue[], semanticReason: string | null): string {
  if (semanticReason) return semanticReason;
  const unknown = issues.flatMap((i) => (i.code === "unrecognized_keys" ? (i.keys ?? []) : []));
  if (unknown.length > 0) return `unknown argument${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}`;
  const first = issues[0];
  const at = first && first.path.length > 0 ? first.path.join(".") : "args";
  return `invalid argument ${at}`;
}

export function schemaIssueDetail(issues: readonly ToolInputIssue[]): string {
  return issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ");
}

export function schemaCheck(
  def: Pick<ToolDef, "inputSchema">,
  args: unknown,
  semantic: () => string | null,
): string | null {
  const parsed = def.inputSchema.safeParse(args);
  if (parsed.success) return null;
  return schemaDenyReason(parsed.error.issues, semantic());
}

export function deriveValidate(
  inputSchema: ToolInputSchema,
  semantic: (args: unknown, projectRoot: string) => string | null,
): ToolDef["validate"] {
  return (args, projectRoot) => {
    let memo: string | null | undefined;
    const sem = () => (memo === undefined ? (memo = semantic(args, projectRoot)) : memo);
    return schemaCheck({ inputSchema }, args, sem) ?? sem();
  };
}

export {
  containedIn,
  hashCanonicalPath,
  isFilesystemRootReal,
  norm,
  resolveInAllowedRoots,
  resolveInRoot,
  rootRealOf,
  sanitizePathInput,
  statRegular,
  verifyCanonicalExistingChain,
} from "./paths.ts";
export type { ResolveInRoot } from "./paths.ts";
export { isCriticalDeniedPath, isDotGitWritePath, isPolicyWritePath, isSelfConfigPath, isSelfConfigWritePath, isSecretPath } from "./path-policy.ts";