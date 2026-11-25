import { z } from "zod";
import { ClientId, ClientKind, Scope } from "./common.ts";

const ClientName = z.string().min(1).max(64).regex(/^[A-Za-z0-9._-]+$/);

export const ClientRecordWire = z.strictObject({
  clientId: ClientId,
  name: ClientName,
  kind: ClientKind,
  scopes: z.array(Scope).min(1).max(4),
  projects: z.array(z.string().min(1)),
  publicKey: z.string().min(1).max(256),
  createdAt: z.string().min(1).max(256),
});
export type ClientRecordWire = z.infer<typeof ClientRecordWire>;

export const ClientsListParams = z.strictObject({});
export const ClientsListResult = z.strictObject({ clients: z.array(ClientRecordWire) });

export const ClientsAddParams = z.strictObject({
  name: ClientName,
  kind: ClientKind,
  scopes: z.array(Scope).min(1).max(4),
  projects: z.array(z.string().min(1)).optional(),
  publicKey: z.string().min(1).max(256),
});
export const ClientsAddResult = z.strictObject({ client: ClientRecordWire });

export const ClientsRevokeParams = z.strictObject({ client: z.string().min(1).max(256) });
export const ClientsRevokeResult = z.strictObject({ clientId: ClientId });

export const ClientsRenameParams = z.strictObject({
  client: z.string().min(1).max(256),
  name: ClientName,
});
export const ClientsRenameResult = z.strictObject({ client: ClientRecordWire });
