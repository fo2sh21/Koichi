import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendEvent, scrubSecrets } from "../../core/event-log.ts";
import { clip, scrubText, toolTitle } from "../project-items.ts";
import { isHeldHookQuestion, readHeld, type HeldCall } from "./held-log.ts";
import { ensureScratchDir } from "./scratch.ts";
import type { SessionRecord } from "./store.ts";
import { readProposalArgs, type SessionDeps } from "./turns.ts";

const OUTPUT_MAX = 200_000;

function saveOutput(session: SessionRecord, call: HeldCall, output: unknown): string {
  if (output === undefined || output === null) return "";
  try {
    const clean = scrubSecrets(output);
    const path = join(ensureScratchDir(session.sessionId), `held-${call.id}.txt`);
    writeFileSync(path, clip(typeof clean === "string" ? clean : JSON.stringify(clean, null, 2), OUTPUT_MAX));
    // The path only: the output is untrusted and must not speak in the harness's name.
    return ` Its output is in ${path.replaceAll("\\", "/")}`;
  } catch {
    return "";
  }
}

function outcomeText(deps: SessionDeps, session: SessionRecord, call: HeldCall): string {
  const who = call.answer?.program !== undefined ? `the program ${call.answer.program}, acting for the user,` : "the person";
  if (call.answer?.decision === "no") {
    return `${who} said NO${call.answer.reason ? `: ${JSON.stringify(call.answer.reason)}` : ""}. It was not run. Do not retry it or work around it.`;
  }
  if (call.startedSeq === undefined) return `${who} said yes. It has not run yet; it runs by itself after this turn.`;
  if (!call.startedIn) return `${who} said yes, but the stored call could no longer be rebuilt exactly, so it was not run. Make the call again if it is still needed.`;
  const last = deps.db
    .query("SELECT kind, payload FROM events WHERE run_id = ? AND kind IN ('tool.result', 'tool.denied', 'action.held') ORDER BY seq DESC LIMIT 1")
    .get(call.startedIn) as { kind: string; payload: string } | null;
  if (!last) return `${who} said yes, but the run was cut off. It may have run partly; check before going on.`;
  const p = JSON.parse(last.payload) as { ok?: unknown; output?: unknown; error?: unknown };
  if (last.kind === "action.held") return `${who} said yes, but what it relies on had changed by then, so it was not run and waits for the person again.`;
  if (last.kind === "tool.denied") return `${who} said yes, but it was refused when it came to run, so it was not run.`;
  return `${who} said yes. It ran and ${p.ok === true ? "succeeded" : "FAILED"}.${saveOutput(session, call, p.output ?? p.error)}`;
}

/** What became of held calls since the last turn the agent saw, so it does not guess or retry them. */
export function heldNote(deps: SessionDeps, session: SessionRecord, runId: string): string | undefined {
  try {
    const since = deps.db
      .query(
        "SELECT MAX(seq) AS seq FROM events WHERE run_id = ? AND kind = 'session.turn_started' AND json_extract(payload, '$.fileOp') IS NULL AND json_extract(payload, '$.runId') <> ?",
      )
      .get(session.sessionId, runId) as { seq: number | null } | null;
    const after = since?.seq ?? -1;
    const news = readHeld(deps.db, session.sessionId).filter(
      (c) => !isHeldHookQuestion(c) && ((c.answer?.seq ?? -1) > after || (c.startedSeq ?? -1) > after),
    );
    if (news.length === 0) return undefined;
    const lines = news.map((c) => {
      const title = toolTitle(c.tool, readProposalArgs(deps.db, c.proposalId)?.args ?? {});
      return `- ${JSON.stringify(clip(scrubText(`${c.tool}: ${title}`), 300))}: ${outcomeText(deps, session, c)}`;
    });
    const text = `Calls that were held for the person in earlier turns:\n${lines.join("\n")}`;
    appendEvent(deps.db, session.sessionId, "held.reported", { runId, heldIds: news.map((c) => c.id), text }, { actor: "kernel" });
    return text;
  } catch (e) {
    console.error(`held-call note failed for ${session.sessionId}: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
}
