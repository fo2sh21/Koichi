import { z } from "zod";
import { ERROR_CODES } from "./errors.ts";
import { ClientAttachedParams, ClientDetachedParams, DeltaParams, EventParams, ExportChunkParams, ExportDoneParams } from "./events.ts";
import { HeldListParams, HeldListResult, HeldRespondParams, HeldRespondResult } from "./held.ts";
import { LedgerConfirmParams, LedgerConfirmResult, LedgerListParams, LedgerListResult, LedgerRemoveParams, LedgerRemoveResult } from "./ledger.ts";
import { ModelsListParams, ModelsListResult } from "./models.ts";
import {
  AskUserRespondParams,
  AskUserRespondResult,
  ApprovalsRespondParams,
  ApprovalsRespondResult,
  PromptParams,
  PromptResult,
  TurnBtwParams,
  TurnBtwResult,
  TurnEditLastParams,
  TurnEditLastResult,
  TurnInterruptParams,
  TurnInterruptResult,
  TurnRedoParams,
  TurnRedoResult,
  TurnSteerParams,
  TurnSteerResult,
  TurnUndoParams,
  TurnUndoResult,
} from "./turns.ts";
import {
  ClientsAddParams,
  ClientsAddResult,
  ClientsListParams,
  ClientsListResult,
  ClientsRenameParams,
  ClientsRenameResult,
  ClientsRevokeParams,
  ClientsRevokeResult,
} from "./clients.ts";
import {
  HooksWaitNotifyParams,
  HooksWaitNotifyResult,
  OutsideApproveParams,
  OutsideApproveResult,
  OutsideListParams,
  OutsideListResult,
  OutsideRemoveParams,
  OutsideRemoveResult,
} from "./outside.ts";
import {
  SkillsAcceptParams,
  SkillsAcceptResult,
  SkillsListParams,
  SkillsListResult,
  SkillsPickParams,
  SkillsPickResult,
  SkillsSetParams,
  SkillsSetResult,
} from "./skills.ts";
import {
  AuthenticateParams,
  AuthenticateResult,
  InitializeParams,
  InitializeResult,
  SessionsArchiveParams,
  SessionsArchiveResult,
  SessionsCreateParams,
  SessionsCreateResult,
  SessionsDeleteParams,
  SessionsDeleteResult,
  SessionsExportParams,
  SessionsExportResult,
  SessionsGetParams,
  SessionsGetResult,
  SessionsListParams,
  SessionsListResult,
  SessionsRenameParams,
  SessionsRenameResult,
  SessionsSearchParams,
  SessionsSearchResult,
  SessionReadParams,
  SessionReadResult,
  SessionsSetModeParams,
  SessionsSetModeResult,
  SessionsSetModelParams,
  SessionsSetModelResult,
  SessionsForkParams,
  SessionsForkResult,
  SessionsSubscribeParams,
  SessionsSubscribeResult,
  SessionsUnarchiveParams,
  SessionsUnarchiveResult,
  SessionsUnsubscribeParams,
  SessionsUnsubscribeResult,
} from "./sessions.ts";
import {
  CommandsListParams,
  CommandsListResult,
  ContextGetParams,
  ContextGetResult,
  DiffGetParams,
  DiffGetResult,
  FilesCompleteParams,
  FilesCompleteResult,
  FilesListParams,
  FilesListResult,
  FilesReadParams,
  FilesReadResult,
  FilesWriteParams,
  FilesWriteResult,
  FoldersAddParams,
  FoldersAddResult,
  PermissionsListParams,
  PermissionsListResult,
  PermissionsRevokeParams,
  PermissionsRevokeResult,
  ProjectInitParams,
  ProjectInitResult,
  RewindApplyParams,
  RewindApplyResult,
  CheckpointsDiffParams,
  CheckpointsDiffResult,
  CheckpointsPinParams,
  CheckpointsPinResult,
  RewindListParams,
  RewindListResult,
  RunsCancelParams,
  RunsCancelResult,
  RunsListParams,
  RunsListResult,
  RunsStartParams,
  RunsStartResult,
  StatusGetParams,
  StatusGetResult,
  UsageGetParams,
  UsageGetResult,
} from "./files.ts";

export interface MethodEntry {
  params: z.ZodType;
  result?: z.ZodType;
  direction: "request" | "notification";
}

export const REGISTRY: Record<string, MethodEntry> = {
  "initialize": { params: InitializeParams, result: InitializeResult, direction: "request" },
  "authenticate": { params: AuthenticateParams, result: AuthenticateResult, direction: "request" },
  "sessions.create": { params: SessionsCreateParams, result: SessionsCreateResult, direction: "request" },
  "sessions.list": { params: SessionsListParams, result: SessionsListResult, direction: "request" },
  "sessions.get": { params: SessionsGetParams, result: SessionsGetResult, direction: "request" },
  "sessions.rename": { params: SessionsRenameParams, result: SessionsRenameResult, direction: "request" },
  "sessions.archive": { params: SessionsArchiveParams, result: SessionsArchiveResult, direction: "request" },
  "sessions.unarchive": { params: SessionsUnarchiveParams, result: SessionsUnarchiveResult, direction: "request" },
  "sessions.delete": { params: SessionsDeleteParams, result: SessionsDeleteResult, direction: "request" },
  "sessions.search": { params: SessionsSearchParams, result: SessionsSearchResult, direction: "request" },
  "sessions.export": { params: SessionsExportParams, result: SessionsExportResult, direction: "request" },
  "sessions.subscribe": { params: SessionsSubscribeParams, result: SessionsSubscribeResult, direction: "request" },
  "sessions.unsubscribe": { params: SessionsUnsubscribeParams, result: SessionsUnsubscribeResult, direction: "request" },
  "sessions.setMode": { params: SessionsSetModeParams, result: SessionsSetModeResult, direction: "request" },
  "sessions.setModel": { params: SessionsSetModelParams, result: SessionsSetModelResult, direction: "request" },
  "sessions.fork": { params: SessionsForkParams, result: SessionsForkResult, direction: "request" },
  "session.read": { params: SessionReadParams, result: SessionReadResult, direction: "request" },
  "prompt": { params: PromptParams, result: PromptResult, direction: "request" },
  "turn.interrupt": { params: TurnInterruptParams, result: TurnInterruptResult, direction: "request" },
  "turn.steer": { params: TurnSteerParams, result: TurnSteerResult, direction: "request" },
  "turn.btw": { params: TurnBtwParams, result: TurnBtwResult, direction: "request" },
  "turn.undo": { params: TurnUndoParams, result: TurnUndoResult, direction: "request" },
  "turn.redo": { params: TurnRedoParams, result: TurnRedoResult, direction: "request" },
  "turn.editLast": { params: TurnEditLastParams, result: TurnEditLastResult, direction: "request" },
  "approvals.respond": { params: ApprovalsRespondParams, result: ApprovalsRespondResult, direction: "request" },
  "held.list": { params: HeldListParams, result: HeldListResult, direction: "request" },
  "held.respond": { params: HeldRespondParams, result: HeldRespondResult, direction: "request" },
  "askUser.respond": { params: AskUserRespondParams, result: AskUserRespondResult, direction: "request" },
  "commands.list": { params: CommandsListParams, result: CommandsListResult, direction: "request" },
  "models.list": { params: ModelsListParams, result: ModelsListResult, direction: "request" },
  "context.get": { params: ContextGetParams, result: ContextGetResult, direction: "request" },
  "status.get": { params: StatusGetParams, result: StatusGetResult, direction: "request" },
  "usage.get": { params: UsageGetParams, result: UsageGetResult, direction: "request" },
  "files.list": { params: FilesListParams, result: FilesListResult, direction: "request" },
  "files.read": { params: FilesReadParams, result: FilesReadResult, direction: "request" },
  "files.write": { params: FilesWriteParams, result: FilesWriteResult, direction: "request" },
  "files.complete": { params: FilesCompleteParams, result: FilesCompleteResult, direction: "request" },
  "diff.get": { params: DiffGetParams, result: DiffGetResult, direction: "request" },
  "rewind.list": { params: RewindListParams, result: RewindListResult, direction: "request" },
  "rewind.apply": { params: RewindApplyParams, result: RewindApplyResult, direction: "request" },
  "checkpoints.diff": { params: CheckpointsDiffParams, result: CheckpointsDiffResult, direction: "request" },
  "checkpoints.pin": { params: CheckpointsPinParams, result: CheckpointsPinResult, direction: "request" },
  "ledger.list": { params: LedgerListParams, result: LedgerListResult, direction: "request" },
  "ledger.remove": { params: LedgerRemoveParams, result: LedgerRemoveResult, direction: "request" },
  "ledger.confirm": { params: LedgerConfirmParams, result: LedgerConfirmResult, direction: "request" },
  "runs.start": { params: RunsStartParams, result: RunsStartResult, direction: "request" },
  "runs.list": { params: RunsListParams, result: RunsListResult, direction: "request" },
  "runs.cancel": { params: RunsCancelParams, result: RunsCancelResult, direction: "request" },
  "project.init": { params: ProjectInitParams, result: ProjectInitResult, direction: "request" },
  "permissions.list": { params: PermissionsListParams, result: PermissionsListResult, direction: "request" },
  "permissions.revoke": { params: PermissionsRevokeParams, result: PermissionsRevokeResult, direction: "request" },
  "folders.add": { params: FoldersAddParams, result: FoldersAddResult, direction: "request" },
  "clients.list": { params: ClientsListParams, result: ClientsListResult, direction: "request" },
  "clients.add": { params: ClientsAddParams, result: ClientsAddResult, direction: "request" },
  "clients.revoke": { params: ClientsRevokeParams, result: ClientsRevokeResult, direction: "request" },
  "clients.rename": { params: ClientsRenameParams, result: ClientsRenameResult, direction: "request" },
  "outside.list": { params: OutsideListParams, result: OutsideListResult, direction: "request" },
  "outside.approve": { params: OutsideApproveParams, result: OutsideApproveResult, direction: "request" },
  "outside.remove": { params: OutsideRemoveParams, result: OutsideRemoveResult, direction: "request" },
  "hooks.waitNotify": { params: HooksWaitNotifyParams, result: HooksWaitNotifyResult, direction: "request" },
  "skills.list": { params: SkillsListParams, result: SkillsListResult, direction: "request" },
  "skills.set": { params: SkillsSetParams, result: SkillsSetResult, direction: "request" },
  "skills.accept": { params: SkillsAcceptParams, result: SkillsAcceptResult, direction: "request" },
  "skills.pick": { params: SkillsPickParams, result: SkillsPickResult, direction: "request" },
  "event": { params: EventParams, direction: "notification" },
  "delta": { params: DeltaParams, direction: "notification" },
  "export.chunk": { params: ExportChunkParams, direction: "notification" },
  "export.done": { params: ExportDoneParams, direction: "notification" },
  "client.attached": { params: ClientAttachedParams, direction: "notification" },
  "client.detached": { params: ClientDetachedParams, direction: "notification" },
};

export type ValidateResult = { ok: true; params: unknown } | { ok: false; code: number; message: string };

export function validateRequest(method: string, params: unknown): ValidateResult {
  const entry = REGISTRY[method];
  if (entry === undefined || entry.direction !== "request") {
    return { ok: false, code: ERROR_CODES.method_not_found, message: "unknown method" };
  }
  const parsed = entry.params.safeParse(params);
  if (!parsed.success) {
    return { ok: false, code: ERROR_CODES.invalid_params, message: "invalid params" };
  }
  if (method === "sessions.setMode") {
    const value = parsed.data as { mode?: string; confirm?: boolean };
    if (value.mode === "auto" && value.confirm !== true) {
      return { ok: false, code: ERROR_CODES.invalid_state, message: "switching to auto requires confirm" };
    }
  }
  return { ok: true, params: parsed.data };
}
