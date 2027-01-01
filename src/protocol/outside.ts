import { z } from "zod";
import { OUTSIDE_ITEM_NAME, OUTSIDE_KINDS, OUTSIDE_NAME_MAX } from "../outside/item.ts";

const Kind = z.enum(OUTSIDE_KINDS);
const Name = z.string().min(1).max(64);
const ApproveName = z.string().regex(OUTSIDE_ITEM_NAME).max(64);
const Hash = z.string().regex(/^[0-9a-f]{64}$/);
const ProjectRoot = z.string().min(1);

export const OutsideItemWire = z.strictObject({
  kind: Kind,
  name: Name,
  state: z.enum(["new", "changed", "approved", "broken"]),
  hash: Hash.optional(),
  card: z.array(z.string()),
});
export type OutsideItemWire = z.infer<typeof OutsideItemWire>;

export const OutsideApprovalWire = z.strictObject({ kind: Kind, name: Name, hash: Hash, by: z.string(), at: z.string() });
export type OutsideApprovalWire = z.infer<typeof OutsideApprovalWire>;

export const OutsideListParams = z.strictObject({ projectRoot: ProjectRoot });
export const OutsideListResult = z.strictObject({
  items: z.array(OutsideItemWire),
  approvals: z.array(OutsideApprovalWire),
  errors: z.array(z.string()),
});
export type OutsideListResult = z.infer<typeof OutsideListResult>;

export const OutsideApproveParams = z
  .strictObject({ projectRoot: ProjectRoot, kind: Kind, name: ApproveName, hash: Hash })
  .superRefine((value, ctx) => {
    const max = OUTSIDE_NAME_MAX[value.kind];
    if (value.name.length > max) ctx.addIssue({ code: "custom", path: ["name"], message: `name is longer than ${max} characters` });
  });
export const OutsideApproveResult = z.strictObject({ approval: OutsideApprovalWire });

export const OutsideRemoveParams = z.strictObject({ kind: Kind, name: Name });
export const OutsideRemoveResult = z.strictObject({ removed: z.number().int().nonnegative() });

export const HooksWaitNotifyParams = z.strictObject({
  sessionId: z.string().min(1),
  timeoutMs: z.number().int().positive().optional(),
});
export const HooksWaitNotifyResult = z.strictObject({ waited: z.boolean() });
