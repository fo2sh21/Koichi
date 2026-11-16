export interface DirectProposal {
  tool: string;
  args: Record<string, unknown>;
}

export const allowProposal: DirectProposal = { tool: "read_file", args: { path: "package.json" } };
export const denyProposal: DirectProposal = { tool: "shell", args: {} };
