import { COMMAND_TOOLS, allEvents, argPath, extractOutput, proposalArgs, safeParse, sanitizeLine, stableStringify } from "./helpers.ts";
import type { DoctorCheckInput, Finding } from "./checks.ts";

function checkBlankOutput(input: DoctorCheckInput, proposed: Map<number, { tool: string; argsJson: string }>): Finding[] {
  const groups = new Map<string, { tool: string; blank: number[]; crlf: number[]; nonBlank: number; examples: string[] }>();
  for (const { e } of allEvents(input)) {
    if (e.kind !== "tool.result") continue;
    const p = safeParse(e.payload);
    if (p.ok !== true || typeof p.tool !== "string" || !COMMAND_TOOLS.has(p.tool)) continue;
    const { text, exitCode } = extractOutput(p);
    if (exitCode !== 0 && exitCode !== null) continue;
    const propId = typeof p.proposalId === "number" ? proposed.get(p.proposalId) : undefined;
    const key = `${p.tool}::${propId && propId.tool === p.tool ? propId.argsJson : ""}`;
    let g = groups.get(key);
    if (!g) {
      g = { tool: p.tool, blank: [], crlf: [], nonBlank: 0, examples: [] };
      groups.set(key, g);
    }
    if (text.length > 0 && /^[\r\n]+$/.test(text) && (text.match(/\n/g) ?? []).length > 1) {
      g.crlf.push(e.id);
      if (g.examples.length < 3) g.examples.push(`run output only newlines (${text.length} chars)`);
    } else if (text.trim() === "") {
      g.blank.push(e.id);
    } else {
      g.nonBlank++;
    }
  }
  const out: Finding[] = [];
  const quiet = new Map<string, number[]>();
  for (const g of groups.values()) {
    if (g.crlf.length > 0) {
      out.push({
        level: "error",
        code: "blank-output",
        message: `${g.tool} returned newline-only output ${g.crlf.length}x with exit 0 (CRLF symptom)`,
        eventIds: g.crlf,
        examples: g.examples,
      });
    } else if (g.blank.length > 0 && g.nonBlank > 0) {
      out.push({
        level: "error",
        code: "blank-output",
        message: `${g.tool} returned blank output ${g.blank.length}x with exit 0 while succeeding elsewhere`,
        eventIds: g.blank,
      });
    } else if (g.blank.length > 0) {
      const q = quiet.get(g.tool) ?? [];
      q.push(...g.blank);
      quiet.set(g.tool, q);
    }
  }
  for (const [tool, ids] of quiet) {
    out.push({ level: "info", code: "blank-output", message: `${tool} returned empty output ${ids.length}x (quiet commands)`, eventIds: ids });
  }
  return out;
}

function checkRepeatCall(input: DoctorCheckInput): Finding[] {
  const out: Finding[] = [];
  for (const runId of input.runIds) {
    const counts = new Map<string, { tool: string; n: number; ids: number[] }>();
    for (const e of input.eventsByRun.get(runId) ?? []) {
      if (e.kind !== "tool.proposed") continue;
      const p = safeParse(e.payload);
      if (typeof p.tool !== "string") continue;
      const key = `${p.tool}::${stableStringify(p.args ?? null)}`;
      const g = counts.get(key) ?? { tool: p.tool, n: 0, ids: [] };
      g.n++;
      g.ids.push(e.id);
      counts.set(key, g);
    }
    for (const g of counts.values()) {
      if (g.n >= 3) {
        out.push({
          level: "warn",
          code: "repeat-call",
          message: `${g.tool} proposed ${g.n}x with identical args in run ${runId}`,
          eventIds: g.ids,
        });
      }
    }
  }
  return out;
}

function checkToolError(input: DoctorCheckInput): Finding[] {
  const groups = new Map<string, { tool: string; err: string; ids: number[] }>();
  for (const { e } of allEvents(input)) {
    if (e.kind !== "tool.result") continue;
    const p = safeParse(e.payload);
    if (p.ok !== false || typeof p.tool !== "string") continue;
    const raw = p.error !== undefined ? p.error : p.output;
    const err = sanitizeLine(typeof raw === "string" ? raw : stableStringify(raw ?? null));
    const key = `${p.tool}::${err}`;
    const g = groups.get(key) ?? { tool: p.tool, err, ids: [] };
    g.ids.push(e.id);
    groups.set(key, g);
  }
  return [...groups.values()].map((g) => ({
    level: "warn" as const,
    code: "tool-error",
    message: `${g.tool} failed ${g.ids.length}x: ${g.err}`,
    eventIds: g.ids,
  }));
}

function checkRefused(input: DoctorCheckInput): Finding[] {
  const groups = new Map<string, { msg: string; ids: number[] }>();
  const add = (msg: string, id: number): void => {
    const g = groups.get(msg) ?? { msg, ids: [] };
    g.ids.push(id);
    groups.set(msg, g);
  };
  for (const { e } of allEvents(input)) {
    if (e.kind === "tool.denied") {
      const p = safeParse(e.payload);
      add(`${String(p.tool ?? "tool")} refused: ${sanitizeLine(String(p.reason ?? "denied"))}`, e.id);
    } else if (e.kind === "action.held") {
      const p = safeParse(e.payload);
      add(`${String(p.tool ?? "tool")} held for the person: ${sanitizeLine(String(p.reason ?? "needs a yes"))}`, e.id);
    } else if (e.kind === "approval.answered") {
      const p = safeParse(e.payload);
      if (p.decision === "deny") add(`user denied ask ${sanitizeLine(String(p.askId ?? "?"))}`, e.id);
    } else if (e.kind === "ask.resolved") {
      const p = safeParse(e.payload);
      if (p.denied === true) add("ask resolved as denied", e.id);
    }
  }
  return [...groups.values()].map((g) => ({ level: "info" as const, code: "refused", message: g.msg, eventIds: g.ids }));
}

function checkProbeFiles(input: DoctorCheckInput, proposed: Map<number, { tool: string; argsJson: string }>): Finding[] {
  const created = new Map<string, number[]>();
  const runCmdArgs: string[] = [];
  for (const [, v] of proposed) {
    if (v.tool === "write_file" || v.tool === "edit_file") {
      const path = argPath(v.argsJson);
      if (path && !created.has(path)) created.set(path, []);
    } else if (v.tool === "run_cmd") {
      runCmdArgs.push(v.argsJson);
    }
  }
  for (const { e } of allEvents(input)) {
    if (e.kind !== "tool.proposed") continue;
    const p = safeParse(e.payload);
    if (p.tool === "write_file" || p.tool === "edit_file") {
      const a = p.args as Record<string, unknown> | undefined;
      const path = a !== null && typeof a === "object" ? (a as Record<string, unknown>).path : undefined;
      if (typeof path === "string") {
        const ids = created.get(path) ?? [];
        ids.push(e.id);
        created.set(path, ids);
      }
    }
  }
  const paths: string[] = [];
  const ids: number[] = [];
  for (const { e } of allEvents(input)) {
    if (e.kind !== "tool.proposed") continue;
    const p = safeParse(e.payload);
    if (p.tool !== "delete_path") continue;
    const a = p.args as Record<string, unknown> | undefined;
    const path = a !== null && typeof a === "object" ? (a as Record<string, unknown>).path : undefined;
    if (typeof path !== "string") continue;
    const creators = created.get(path) ?? [];
    if (creators.length > 0 || runCmdArgs.some((r) => r.includes(path))) {
      paths.push(sanitizeLine(path));
      ids.push(...creators, e.id);
    }
  }
  if (paths.length === 0) return [];
  return [
    {
      level: "warn",
      code: "probe-files",
      message: `${paths.length} files created then deleted in session`,
      eventIds: ids,
      examples: [paths.join(", ")].map((l) => sanitizeLine(l)),
    },
  ];
}

export function checkToolFindings(input: DoctorCheckInput): Finding[] {
  const proposed = proposalArgs(input);
  return [
    ...checkBlankOutput(input, proposed),
    ...checkRepeatCall(input),
    ...checkToolError(input),
    ...checkRefused(input),
    ...checkProbeFiles(input, proposed),
  ];
}
