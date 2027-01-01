import { z } from "zod";
import { ClientId, ClientKind, Scope } from "./common.ts";

const ClientName = z.string().min(1).max(64).regex(/^[A-Za-z0-9._-]+$/);

function checkProgramFields(
  value: { kind: string; actsAsUser?: true; maxRuns?: number },
  ctx: { addIssue(issue: { code: "custom"; message: string; path: (string | number)[] }): void },
): void {
  if (value.actsAsUser === true && value.kind !== "agent") {
    ctx.addIssue({ code: "custom", message: "actsAsUser is only valid for agent clients", path: ["actsAsUser"] });
  }
  if (value.maxRuns !== undefined && value.actsAsUser !== true) {
    ctx.addIssue({ code: "custom", message: "maxRuns is only valid with actsAsUser", path: ["maxRuns"] });
  }
}

const ProgramFields = {
  actsAsUser: z.literal(true).optional(),
  maxRuns: z.number().int().min(1).optional(),
};

export const ClientRecordWire = z
  .strictObject({
    clientId: ClientId,
    name: ClientName,
    kind: ClientKind,
    scopes: z.array(Scope).min(1).max(4),
    projects: z.array(z.string().min(1)),
    publicKey: z.string().min(1).max(256),
    createdAt: z.string().min(1).max(256),
    ...ProgramFields,
  })
  .superRefine(checkProgramFields);
export type ClientRecordWire = z.infer<typeof ClientRecordWire>;

export const ClientsListParams = z.strictObject({});
export const ClientsListResult = z.strictObject({ clients: z.array(ClientRecordWire) });

export const ClientsAddParams = z
  .strictObject({
    name: ClientName,
    kind: ClientKind,
    scopes: z.array(Scope).min(1).max(4),
    projects: z.array(z.string().min(1)).optional(),
    publicKey: z.string().min(1).max(256),
    ...ProgramFields,
  })
  .superRefine(checkProgramFields);
export const ClientsAddResult = z.strictObject({ client: ClientRecordWire });

export const ClientsRevokeParams = z.strictObject({ client: z.string().min(1).max(256) });
export const ClientsRevokeResult = z.strictObject({ clientId: ClientId });

export const ClientsRenameParams = z.strictObject({
  client: z.string().min(1).max(256),
  name: ClientName,
});
export const ClientsRenameResult = z.strictObject({ client: ClientRecordWire });
