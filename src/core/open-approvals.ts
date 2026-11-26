export interface OpenApprovalScanRow {
  id: number;
  parent_id: number | null;
  kind: string;
  payload: string;
}

export interface OpenApproval {
  id: number;
  proposalId: number | null;
  tool: string;
  effectClass: string;
}

export function findOpenEffectApprovals(rows: OpenApprovalScanRow[]): OpenApproval[] {
  const closedApprovedIds = new Set<number>();
  const closedProposalIds = new Set<number>();
  const candidates: OpenApproval[] = [];
  for (const ev of rows) {
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(ev.payload) as Record<string, unknown>;
    } catch {}
    if (ev.kind === "tool.approved") {
      const toolName = typeof parsed.tool === "string" ? parsed.tool : "unknown";
      const tier = typeof parsed.tier === "string" ? parsed.tier : toolName === "read_file" ? "read" : "write";
      const effectClass =
        typeof parsed.effectClass === "string" ? parsed.effectClass : tier === "read" ? "read" : "file_write";
      if (effectClass !== "read") {
        const propId =
          typeof parsed.proposalId === "number"
            ? parsed.proposalId
            : typeof ev.parent_id === "number"
              ? ev.parent_id
              : null;
        candidates.push({ id: ev.id, proposalId: propId, tool: toolName, effectClass });
      }
    } else {
      if (typeof ev.parent_id === "number") {
        closedApprovedIds.add(ev.parent_id);
        closedProposalIds.add(ev.parent_id);
      }
      if (typeof parsed.approvedEventId === "number") closedApprovedIds.add(parsed.approvedEventId);
      if (typeof parsed.proposalId === "number") closedProposalIds.add(parsed.proposalId);
    }
  }
  return candidates.filter(
    (cand) =>
      !closedApprovedIds.has(cand.id) && (cand.proposalId === null || !closedProposalIds.has(cand.proposalId)),
  );
}
