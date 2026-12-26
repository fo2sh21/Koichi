import { z } from "zod";

const Hash = z.string().regex(/^[0-9a-f]{64}$/);
const ProjectRoot = z.string().min(1);
const Name = z.string().min(1).max(128);
const Layer = z.enum(["user", "project"]);
const Use = z.enum(["automatic", "manual", "off"]);

export const SkillStateWire = z.enum([
  "on",
  "unchecked",
  "off",
  "held",
  "flagged",
  "needs-approval",
  "missing-tool",
  "pair-conflict",
  "pair-loser",
]);
export type SkillStateWire = z.infer<typeof SkillStateWire>;

export const SkillFindingWire = z.strictObject({ kind: z.string(), quote: z.string() });
export type SkillFindingWire = z.infer<typeof SkillFindingWire>;

export const SkillCheckWire = z.strictObject({
  outcome: z.enum(["clean", "flagged", "unchecked"]),
  findings: z.array(SkillFindingWire),
  model: z.string(),
  at: z.string(),
});
export type SkillCheckWire = z.infer<typeof SkillCheckWire>;

export const SkillPairWire = z.strictObject({
  other: z.string(),
  contradict: z.boolean(),
  why: z.string(),
  model: z.string(),
  at: z.string(),
});
export type SkillPairWire = z.infer<typeof SkillPairWire>;

export const SkillSummaryPairWire = z.strictObject({
  a: z.string(),
  b: z.string(),
  contradict: z.boolean(),
  why: z.string(),
  model: z.string(),
  at: z.string(),
});
export type SkillSummaryPairWire = z.infer<typeof SkillSummaryPairWire>;

export const SkillTokensWire = z.strictObject({
  list: z.number().int().nonnegative(),
  body: z.number().int().nonnegative(),
});
export type SkillTokensWire = z.infer<typeof SkillTokensWire>;

export const SkillEntryWire = z.strictObject({
  name: z.string(),
  layer: Layer,
  dir: z.string(),
  description: z.string(),
  hash: Hash,
  status: SkillStateWire,
  reason: z.string().optional(),
  setting: Use,
  pinned: z.boolean(),
  accepted: z.boolean(),
  manual: z.boolean(),
  usable: z.boolean(),
  opens: z.number().int().nonnegative(),
  lastOpened: z.string().nullable(),
  tokens: SkillTokensWire,
  allowedTools: z.array(z.string()),
  allowedToolsNote: z.string(),
  check: SkillCheckWire.nullable(),
  pairs: z.array(SkillPairWire),
  warnings: z.array(z.string()),
  omitted: z.literal(true).optional(),
});
export type SkillEntryWire = z.infer<typeof SkillEntryWire>;

export const SkillsListParams = z.strictObject({
  projectRoot: ProjectRoot,
  sessionId: z.string().min(1).max(256).optional(),
});
export type SkillsListParams = z.infer<typeof SkillsListParams>;

export const SkillsListResult = z.strictObject({
  skills: z.array(SkillEntryWire),
  pairs: z.array(SkillSummaryPairWire),
  warnings: z.array(z.string()),
});
export type SkillsListResult = z.infer<typeof SkillsListResult>;

export const SkillsSetParams = z
  .strictObject({
    projectRoot: ProjectRoot,
    name: Name,
    layer: Layer,
    use: Use.optional(),
    pinned: z.boolean().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.use === undefined && value.pinned === undefined) {
      ctx.addIssue({ code: "custom", path: ["use"], message: "set needs use or pinned" });
    }
  });
export type SkillsSetParams = z.infer<typeof SkillsSetParams>;

export const SkillsSetResult = z.strictObject({
  name: z.string(),
  layer: Layer,
  hash: Hash,
  setting: Use,
  pinned: z.boolean(),
});
export type SkillsSetResult = z.infer<typeof SkillsSetResult>;

export const SkillsAcceptParams = z.strictObject({
  projectRoot: ProjectRoot,
  name: Name,
  hash: Hash,
});
export type SkillsAcceptParams = z.infer<typeof SkillsAcceptParams>;

export const SkillsAcceptResult = z.strictObject({
  name: z.string(),
  hash: Hash,
  accepted: z.literal(true),
});
export type SkillsAcceptResult = z.infer<typeof SkillsAcceptResult>;

const SkillRef = z.strictObject({
  name: Name,
  hash: Hash,
  layer: Layer.optional(),
});
export type SkillRef = z.infer<typeof SkillRef>;

export const SkillsPickParams = z.strictObject({
  projectRoot: ProjectRoot,
  winner: SkillRef,
  loser: SkillRef,
});
export type SkillsPickParams = z.infer<typeof SkillsPickParams>;

export const SkillsPickResult = z.strictObject({
  winner: z.string(),
  loser: z.string(),
  winnerHash: Hash,
  loserHash: Hash,
});
export type SkillsPickResult = z.infer<typeof SkillsPickResult>;
