import type { SliceProposal } from "./executor.ts";

export const allowProposal: SliceProposal = { tool: "read_file", args: { path: "package.json" } };
export const denyProposal: SliceProposal = { tool: "shell", args: {} };
