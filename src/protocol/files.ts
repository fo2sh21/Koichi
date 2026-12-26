import { z } from "zod";
import { Effort, Mode, Scope, SessionId, TurnId } from "./common.ts";

export const CommandsListParams = z.strictObject({
  projectRoot: z.string().min(1).max(4096).optional(),
  sessionId: z.string().min(1).max(256).optional(),
});
export const Command = z.strictObject({
  name: z.string().min(1).max(128),
  description: z.string().min(1).max(1024),
  args: z.unknown().optional(),
  source: z.enum(["builtin", "custom", "skill"]),
});
export const CommandsListResult = z.strictObject({ commands: z.array(Command) });

export const ContextGetParams = z.strictObject({ sessionId: SessionId });
export const ContextSection = z.strictObject({
  name: z.string().min(1).max(256),
  tokens: z.number().int().min(0),
});
export const ContextGetResult = z.strictObject({
  sessionId: SessionId,
  sections: z.array(ContextSection),
  total: z.number().int().min(0),
});

export const StatusGetParams = z.strictObject({ sessionId: SessionId });
export const StatusGetResult = z.strictObject({
  sessionId: SessionId,
  model: z.string().min(1).max(256),
  effort: Effort.optional(),
  mode: Mode,
  folders: z.array(z.string().min(1)),
  tokens: z.strictObject({
    input: z.number().int().min(0),
    output: z.number().int().min(0),
  }),
  limits: z.strictObject({
    contextTokens: z.number().int().min(0),
    maxCost: z.number().min(0).optional(),
  }),
  daemonVersion: z.string().min(1).max(64),
});

export const UsageGetParams = z.strictObject({ sessionId: SessionId });
export const UsageGetResult = z.strictObject({
  sessionId: SessionId,
  tokens: z.strictObject({
    input: z.number().int().min(0),
    output: z.number().int().min(0),
    total: z.number().int().min(0),
  }),
  cost: z.strictObject({
    amount: z.number().min(0),
    currency: z.string().min(1).max(16),
  }),
});

export const FilesListParams = z.strictObject({
  sessionId: SessionId,
  path: z.string().min(1).max(4096).optional(),
  glob: z.string().min(1).max(1024).optional(),
});
export const FileEntry = z.strictObject({
  path: z.string().min(1).max(4096),
  kind: z.enum(["file", "dir"]),
});
export const FilesListResult = z.strictObject({
  sessionId: SessionId,
  files: z.array(FileEntry),
});

export const FilesReadParams = z.strictObject({
  sessionId: SessionId,
  path: z.string().min(1).max(4096),
  range: z.strictObject({ start: z.number().int().min(0), end: z.number().int().min(0) }).optional(),
});
export const FilesReadResult = z.strictObject({
  sessionId: SessionId,
  path: z.string().min(1),
  content: z.string(),
  truncated: z.boolean().optional(),
});

export const FilesWriteParams = z.strictObject({
  sessionId: SessionId,
  path: z.string().min(1).max(4096),
  content: z.string().max(4 * 1024 * 1024),
});
export const FilesWriteResult = z.strictObject({ sessionId: SessionId, path: z.string().min(1) });

export const FilesCompleteParams = z.strictObject({
  sessionId: SessionId,
  prefix: z.string().max(4096),
  limit: z.number().int().min(1).max(1000).optional(),
});
export const FilesCompleteResult = z.strictObject({
  sessionId: SessionId,
  prefix: z.string(),
  completions: z.array(z.string().min(1)).max(1000),
});

export const DiffLine = z.strictObject({
  op: z.enum(["+", "-", " "]),
  text: z.string(),
});
export const DiffHunk = z.strictObject({
  header: z.string().min(1).max(1024),
  lines: z.array(DiffLine),
});
export const DiffFile = z.strictObject({
  path: z.string().min(1).max(4096),
  status: z.enum(["added", "modified", "deleted", "renamed"]),
  oldPath: z.string().min(1).max(4096).optional(),
  added: z.number().int().min(0),
  removed: z.number().int().min(0),
  hunks: z.array(DiffHunk),
  /** The file changed but its lines are not sent, so the counts are 0. */
  tooLarge: z.literal(true).optional(),
});
export const DiffGetParams = z.strictObject({
  sessionId: SessionId,
  source: z.enum(["all", "staged", "unstaged", "untracked", "turn"]),
  turnId: TurnId.optional(),
});
export const DiffGetResult = z.strictObject({
  sessionId: SessionId,
  files: z.array(DiffFile),
});

export const RewindFlag = z.strictObject({
  kind: z.enum([
    "network_call",
    "external_service",
    "opaque",
    "persistent_effect",
    "process_running",
    "package_install",
    "git_push",
    "irreversible",
  ]),
  tool: z.string().min(1).max(256),
  seq: z.number().int(),
  runId: z.string().min(1).max(256),
});
export const RewindCheckpoint = z.strictObject({
  checkpointId: z.string().min(1).max(256),
  turnId: TurnId.optional(),
  at: z.string().min(1).max(128),
  label: z.string().max(512).optional(),
  flags: z.array(RewindFlag).optional(),
  verifier: z
    .strictObject({ ok: z.boolean(), label: z.string().max(64), kind: z.string().max(64) })
    .nullable()
    .optional(),
  trigger: z.string().max(64).optional(),
  card: z.string().max(1024).optional(),
  branchId: z.number().int().nonnegative().optional(),
  expired: z.literal(true).optional(),
});
export const RewindBranch = z.strictObject({
  branchId: z.number().int().nonnegative(),
  active: z.boolean(),
  forkCheckpointId: z.string().min(1).max(256).optional(),
  tokensIn: z.number().int().nonnegative(),
  tokensOut: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
  prompt: z.string().max(4000).optional(),
  verdict: z.strictObject({ ok: z.boolean(), label: z.string().max(64) }).optional(),
});
export const RewindRestore = z.strictObject({
  at: z.string().min(1).max(128),
  checkpointId: z.string().min(1).max(256),
  mode: z.enum(["both", "conversation", "files"]),
  fileCount: z.number().int().nonnegative(),
  undoCheckpointId: z.string().min(1).max(256).optional(),
});
export const RewindListParams = z.strictObject({ sessionId: SessionId });
export const RewindListResult = z.strictObject({
  sessionId: SessionId,
  checkpoints: z.array(RewindCheckpoint),
  branches: z.array(RewindBranch).optional(),
  restores: z.array(RewindRestore).optional(),
});
export const CheckpointsDiffParams = z.strictObject({
  sessionId: SessionId,
  checkpointId: z.string().min(1).max(256),
});
export const CheckpointsDiffResult = z.strictObject({
  sessionId: SessionId,
  checkpointId: z.string().min(1).max(256),
  files: z.array(z.strictObject({ path: z.string().min(1).max(4096), change: z.enum(["restore", "recreate", "delete"]) })).max(500),
  truncated: z.boolean(),
});
export const CheckpointsPinParams = z.strictObject({
  sessionId: SessionId,
  checkpointId: z.string().min(1).max(256),
  pinned: z.boolean(),
});
export const CheckpointsPinResult = z.strictObject({
  sessionId: SessionId,
  checkpointId: z.string().min(1).max(256),
  pinned: z.boolean(),
});
export const RewindApplyParams = z.strictObject({
  sessionId: SessionId,
  checkpointId: z.string().min(1).max(256),
  force: z.boolean().optional(),
  humanApprovalId: z.string().min(1).max(256).optional(),
  mode: z.enum(["both", "conversation", "files"]).optional(),
  keepExternal: z.boolean().optional(),
});
export const RewindApplyResult = z.strictObject({
  sessionId: SessionId,
  checkpointId: z.string().min(1),
  flags: z.array(RewindFlag).optional(),
  honesty: z.string().max(512).optional(),
  prompt: z.string().optional(),
});

export const PlanEnvelope = z.strictObject({
  allowedTools: z.array(z.string().min(1).max(256)).max(256),
  maxEffectClass: z.enum([
    "read",
    "file_write",
    "git_commit",
    "process_spawn",
    "gui_action",
    "network_call",
    "external_service",
    "spawn",
    "opaque",
    "self_config",
    "persistent_effect",
  ]),
  allowOutsideRoot: z.boolean().optional(),
});
export type PlanEnvelope = z.infer<typeof PlanEnvelope>;

export const RunsStartParams = z.strictObject({
  manifest: z.unknown(),
  mode: Mode,
  projectRoot: z.string().min(1).max(4096),
  envelope: PlanEnvelope.optional(),
  limits: z.unknown().optional(),
});
export const RunsStartResult = z.strictObject({ runId: z.string().min(1).max(256) });

export const RunSummary = z.strictObject({
  runId: z.string().min(1).max(256),
  status: z.string().min(1).max(64).optional(),
  mode: Mode.optional(),
});
export const RunsListParams = z.strictObject({
  limit: z.number().int().min(1).max(1000).optional(),
});
export const RunsListResult = z.strictObject({ runs: z.array(RunSummary) });

export const RunsCancelParams = z.strictObject({ runId: z.string().min(1).max(256) });
export const RunsCancelResult = z.strictObject({ runId: z.string().min(1) });

export const ProjectInitParams = z.strictObject({ sessionId: SessionId });
export const ProjectInitResult = z.strictObject({
  sessionId: SessionId,
  path: z.string().min(1).max(4096),
});

export const Grant = z.strictObject({
  grantEventId: z.string().min(1).max(256),
  kind: z.string().min(1).max(128),
  scope: Scope.optional(),
});
export const PermissionsListParams = z.strictObject({ sessionId: SessionId });
export const PermissionsListResult = z.strictObject({
  sessionId: SessionId,
  grants: z.array(Grant),
});
export const PermissionsRevokeParams = z.strictObject({
  sessionId: SessionId,
  grantEventId: z.string().min(1).max(256),
});
export const PermissionsRevokeResult = z.strictObject({
  sessionId: SessionId,
  grantEventId: z.string().min(1),
});

export const FoldersAddParams = z.strictObject({
  sessionId: SessionId,
  path: z.string().min(1).max(4096),
});
export const FoldersAddResult = z.strictObject({
  sessionId: SessionId,
  folders: z.array(z.string().min(1)),
});
