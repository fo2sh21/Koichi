import { z } from "zod";
import { ClientId, ClientKind, Cursor, Effort, Mode, Scope, Session, SessionId } from "./common.ts";
import { RewindFlag } from "./files.ts";

export const ProtocolVersionRange = z.strictObject({
  min: z.number().int().min(0),
  max: z.number().int().min(0),
});

export const InitializeParams = z.strictObject({
  protocolVersion: ProtocolVersionRange,
  client: z.strictObject({
    name: z.string().min(1).max(256),
    version: z.string().min(1).max(64),
    kind: ClientKind,
  }),
  capabilities: z.array(z.string().min(1).max(128)).max(64),
  nonce: z.string().min(16).max(128).regex(/^[A-Za-z0-9_-]+$/).optional(),
});
export const InitializeResult = z.strictObject({
  protocolVersion: z.number().int().min(0),
  daemon: z.strictObject({ version: z.string().min(1).max(64) }),
  capabilities: z.array(z.string().min(1)),
  challenge: z.string().min(1).max(4096),
  host: z.strictObject({
    daemonId: z.string().min(1).max(256),
    publicKey: z.string().min(1).max(1024),
    signature: z.string().min(1).max(8192),
  }).optional(),
});

export const AuthenticateParams = z.strictObject({
  clientId: ClientId,
  signature: z.string().min(1).max(8192),
});
export const AuthenticateResult = z.strictObject({
  clientId: ClientId,
  scopes: z.array(Scope),
  projects: z.array(z.string().min(1)),
});

export const SessionsCreateParams = z.strictObject({
  projectRoot: z.string().min(1).max(4096),
  title: z.string().min(1).max(256).optional(),
  mode: Mode,
  model: z.string().min(1).max(256).optional(),
  effort: Effort.optional(),
  attended: z.boolean().optional(),
});
export const SessionsCreateResult = z.strictObject({ session: Session });

export const SessionsForkParams = z.strictObject({
  sessionId: SessionId,
  checkpointId: z.string().min(1).max(256),
  mode: z.enum(["both", "conversation"]).optional(),
});
export const SessionsForkResult = z.strictObject({
  session: Session,
  carriedTokens: z.number().int().nonnegative(),
  flags: z.array(RewindFlag).optional(),
  honesty: z.string().max(512).optional(),
});

export const SessionsListParams = z.strictObject({
  archived: z.boolean().optional(),
  query: z.string().max(1024).optional(),
  projectRoot: z.string().min(1).max(4096).optional(),
  limit: z.number().int().min(1).max(1000).optional(),
  before: z.string().min(1).optional(),
});
export const SessionsListResult = z.strictObject({
  sessions: z.array(Session),
  next: z.string().min(1).optional(),
});

export const SessionsGetParams = z.strictObject({ sessionId: SessionId });
export const SessionsGetResult = z.strictObject({ session: Session });

export const SessionsRenameParams = z.strictObject({
  sessionId: SessionId,
  title: z.string().min(1).max(256),
});
export const SessionsRenameResult = z.strictObject({ session: Session });

export const SessionsArchiveParams = z.strictObject({ sessionId: SessionId });
export const SessionsArchiveResult = z.strictObject({ session: Session });

export const SessionsUnarchiveParams = z.strictObject({ sessionId: SessionId });
export const SessionsUnarchiveResult = z.strictObject({ session: Session });

export const SessionsDeleteParams = z.strictObject({ sessionId: SessionId });
export const SessionsDeleteResult = z.strictObject({ sessionId: SessionId });

export const SessionSearchHit = z.strictObject({
  sessionId: SessionId,
  cursor: Cursor,
  snippet: z.string().max(4096),
});
export const SessionsSearchParams = z.strictObject({
  query: z.string().min(1).max(1024),
  limit: z.number().int().min(1).max(1000).optional(),
});
export const SessionsSearchResult = z.strictObject({ hits: z.array(SessionSearchHit) });

export const SessionsExportParams = z.strictObject({
  sessionId: SessionId,
  format: z.enum(["markdown", "jsonl"]),
  chunkSize: z.number().int().min(8).max(50 * 1024 * 1024).optional(),
});
export const SessionsExportResult = z.strictObject({ sessionId: SessionId, exportId: z.string().min(1).max(256) });

export const SessionsSubscribeParams = z.strictObject({
  sessionId: SessionId,
  fromCursor: Cursor.optional(),
});
export const SessionsSubscribeResult = z.strictObject({ cursor: Cursor });

export const SessionsUnsubscribeParams = z.strictObject({ sessionId: SessionId });
export const SessionsUnsubscribeResult = z.strictObject({ sessionId: SessionId });

export const SessionsSetModeParams = z.strictObject({
  sessionId: SessionId,
  mode: Mode,
  confirm: z.boolean().optional(),
});
export const SessionsSetModeResult = z.strictObject({ sessionId: SessionId, mode: Mode });

export const SessionsSetModelParams = z.strictObject({
  sessionId: SessionId,
  model: z.string().min(1).max(256),
  effort: Effort.optional(),
});
export const SessionsSetModelResult = z.strictObject({
  sessionId: SessionId,
  model: z.string().min(1),
  effort: Effort.optional(),
});

export const SessionReadParams = z.strictObject({ sessionId: SessionId });
export const SessionReadResult = z.strictObject({ sessionId: SessionId, unread: z.boolean() });
