import type { z } from "zod";
import { readHookConfig } from "../config/hooks.ts";
import { countsAsPerson } from "../core/person.ts";
import { scrubSecretValuesOnlyWithFlag } from "../core/scrub.ts";
import { NotAPersonError, type OutsideApproval, type OutsideApprovals } from "../outside/approvals.ts";
import { itemCard, listTooLongCard, plainLine } from "../outside/card.ts";
import { inspectItem } from "../outside/inspect.ts";
import { withoutNameClashes, type OutsideItem } from "../outside/item.ts";
import { ERROR_CODES } from "../protocol/errors.ts";
import { OutsideApproveParams, OutsideListParams, OutsideRemoveParams, type OutsideApprovalWire, type OutsideItemWire } from "../protocol/outside.ts";
import { stopServersByName } from "../index/lsp/manager.ts";
import { METHOD_NOT_FOUND, type ConnectionContext } from "./connection.ts";
import { canonicalProjectDir } from "./project-access.ts";
import { jsonRpcError } from "./sessions/errors.ts";

/** Everything defined for this folder, the user's own items and the project's. */
export type OutsideItemSource = (projectRoot: string) => readonly OutsideItem[];

export interface OutsideMethodsOptions {
  approvals: OutsideApprovals;
  outsideItems?: OutsideItemSource;
  stateDir?: string;
}

/** Fixed ceiling for one whole outside.list answer, well under the protocol line limit. */
export const MAX_LIST_BYTES = 1024 * 1024;
/** Room kept for each later item's short refusal card, so truncating never pushes the answer past the ceiling. */
const SHORT_CARD_RESERVE_BYTES = 512;

interface ListedEntry {
  readonly wire: OutsideItemWire;
  readonly rawName: string;
  readonly refusal?: "tooLarge" | "tooLongToList";
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

const REDACTED_VALUE = "[REDACTED:VALUE]";

function shownText(text: string): string {
  const scrubbed = scrubSecretValuesOnlyWithFlag(text);
  const hidden = scrubbed.matchedSecretValue ? scrubbed.out.split(REDACTED_VALUE).join("value hidden") : text;
  return plainLine(hidden);
}

function cardName(kind: string, lines: readonly string[]): string {
  const prefix = `${kind} `;
  const first = lines[0] ?? "";
  return first.startsWith(prefix) ? first.slice(prefix.length) : shownText(kind);
}

function visibleApprovals(approvals: OutsideApprovals, items: readonly OutsideItem[], limited: boolean, projectRoot: string): OutsideApprovalWire[] {
  return approvals
    .list()
    .filter((a) => !limited || items.some((i) => i.kind === a.kind && i.name === a.name))
    .map((a) => {
      const item = items.find((i) => i.kind === a.kind && i.name === a.name);
      const name = item ? cardName(item.kind, itemCard(item, approvals, { projectRoot }).lines) : undefined;
      return wire(a, name);
    });
}

/** Lay out items in order, showing full cards until the whole-answer budget is used up. */
function listEntries(items: readonly OutsideItem[], approvals: OutsideApprovals, projectRoot: string, baseBytes: number): ListedEntry[] {
  const entries: ListedEntry[] = [];
  let used = baseBytes;
  let exhausted = false;
  for (let index = 0; index < items.length; index++) {
    const item = items[index]!;
    if (!exhausted) {
      const card = itemCard(item, approvals, { projectRoot });
      const wire: OutsideItemWire = {
        kind: item.kind,
        name: cardName(item.kind, card.lines),
        state: card.state,
        ...(card.hash ? { hash: card.hash } : {}),
        card: [...card.lines],
      };
      const added = jsonBytes(wire) + (entries.length > 0 ? 1 : 0);
      const laterShort = (items.length - index - 1) * SHORT_CARD_RESERVE_BYTES;
      if (used + added + laterShort <= MAX_LIST_BYTES) {
        entries.push({ wire, rawName: item.name, ...(card.tooLarge ? { refusal: "tooLarge" } : {}) });
        used += added;
        continue;
      }
      exhausted = true;
    }
    const card = listTooLongCard(item);
    const wire: OutsideItemWire = {
      kind: item.kind,
      name: cardName(item.kind, card.lines),
      state: card.state,
      card: [...card.lines],
    };
    entries.push({ wire, rawName: item.name, refusal: "tooLongToList" });
    used += jsonBytes(wire) + (entries.length > 1 ? 1 : 0);
  }
  return entries;
}

function parsed<T extends z.ZodType>(schema: T, params: unknown, method: string): z.infer<T> {
  const result = schema.safeParse(params);
  if (!result.success) throw jsonRpcError(ERROR_CODES.invalid_params, `invalid params for ${method}`);
  return result.data;
}

function projectDir(path: string): string {
  const root = canonicalProjectDir(path);
  if (root === null) throw jsonRpcError(ERROR_CODES.invalid_params, `not a folder: ${path}`);
  return root;
}

function wire(a: OutsideApproval, name?: string): OutsideApprovalWire {
  return { kind: a.kind, name: name ?? shownText(a.name), hash: a.hash, by: shownText(a.by.name), at: a.at };
}

function answer(method: string, params: unknown, ctx: ConnectionContext, opts: OutsideMethodsOptions): unknown {
  const { approvals } = opts;
  const limited = (ctx.client?.projects?.length ?? 0) > 0;
  const itemsFor = (projectRoot: string) => withoutNameClashes(opts.outsideItems?.(projectRoot) ?? []);
  if (method === "outside.list") {
    const projectRoot = projectDir(parsed(OutsideListParams, params, method).projectRoot);
    const { items, errors } = itemsFor(projectRoot);
    const approvalsWire = visibleApprovals(approvals, items, limited, projectRoot);
    const hookCfg = opts.stateDir ? readHookConfig({ stateDir: opts.stateDir, projectRoot }) : null;
    const errorWires = [...errors, ...(hookCfg?.warnings ?? [])].map(shownText);
    const baseBytes = jsonBytes({ items: [], approvals: approvalsWire, errors: errorWires });
    const entries = listEntries(items, approvals, projectRoot, baseBytes);
    const existingHooks = new Set(entries.filter((e) => e.wire.kind === "hook").map((e) => e.rawName));
    let used = baseBytes + entries.reduce((sum, e, idx) => sum + jsonBytes(e.wire) + (idx > 0 ? 1 : 0), 0);
    for (const broken of hookCfg?.broken ?? []) {
      if (existingHooks.has(broken.name)) {
        const shownErr = shownText(broken.error);
        if (!errorWires.includes(shownErr)) {
          errorWires.push(shownErr);
          used += jsonBytes(shownErr) + (errorWires.length > 1 ? 1 : 0);
        }
        continue;
      }
      existingHooks.add(broken.name);
      const shownName = shownText(broken.name).slice(0, 64) || "invalid-hook";
      const owner = broken.layer === "user" ? "your own settings" : "this project";
      const wireItem: OutsideItemWire = {
        kind: "hook",
        name: shownName,
        state: "broken",
        card: [
          `hook ${shownName}`,
          `Defined in: ${shownText(broken.definedIn)} (${owner})`,
          `Cannot start: ${shownText(broken.error)}`,
        ],
      };
      const added = jsonBytes(wireItem) + (entries.length > 0 ? 1 : 0);
      if (used + added > MAX_LIST_BYTES) {
        errorWires.push(shownText(`hook ${shownName}: too many items to list in full`));
        continue;
      }
      entries.push({ wire: wireItem, rawName: broken.name });
      used += added;
    }
    return {
      items: entries.map((entry) => entry.wire),
      approvals: approvalsWire,
      errors: errorWires,
    };
  }
  if (method === "outside.approve") {
    const p = parsed(OutsideApproveParams, params, method);
    if (!ctx.client) throw new NotAPersonError("only a signed-in person's client can approve an outside program");
    if (limited) throw jsonRpcError(ERROR_CODES.forbidden_scope, "an approval counts in every folder, and this client is kept to some of them");
    const projectRoot = projectDir(p.projectRoot);
    const { items, errors } = itemsFor(projectRoot);
    const item = items.find((i) => i.kind === p.kind && i.name === p.name);
    if (!item) throw jsonRpcError(ERROR_CODES.not_found, `no ${p.kind} named ${p.name} is set up here`);
    const approvalsWire = visibleApprovals(approvals, items, limited, projectRoot);
    const errorWires = errors.map(shownText);
    const baseBytes = jsonBytes({ items: [], approvals: approvalsWire, errors: errorWires });
    const listed = listEntries(items, approvals, projectRoot, baseBytes).find((entry) => entry.wire.kind === p.kind && entry.rawName === p.name)!;
    if (listed.refusal === "tooLarge") throw jsonRpcError(ERROR_CODES.invalid_state, `${p.kind} ${p.name} has a card too large to show in full, so it cannot be approved`);
    if (listed.refusal === "tooLongToList") throw jsonRpcError(ERROR_CODES.invalid_state, `${p.kind} ${p.name} has a card too long to list in full, so it cannot be approved`);
    const seen = inspectItem(item, { projectRoot });
    if (seen.hash !== p.hash) throw jsonRpcError(ERROR_CODES.invalid_state, `${p.kind} ${p.name} changed since it was shown; look at it again`);
    const shownApproved = cardName(item.kind, itemCard(item, approvals, { projectRoot }).lines);
    return { approval: wire(approvals.approve(item, seen, ctx.client), shownApproved) };
  }
  if (method === "outside.remove") {
    const p = parsed(OutsideRemoveParams, params, method);
    if (!ctx.client || !countsAsPerson(ctx.client)) throw new NotAPersonError("only a person's client can remove an outside approval");
    if (limited) throw jsonRpcError(ERROR_CODES.forbidden_scope, "an approval counts in every folder, and this client is kept to some of them");
    const removed = approvals.remove(p.kind, p.name);
    if (p.kind === "language-server") void stopServersByName(p.name, "revoked").catch(() => undefined);
    return { removed };
  }
  throw Object.assign(new Error(`method not implemented: ${method}`), { code: METHOD_NOT_FOUND });
}

export function handleOutsideMethod(method: string, params: unknown, ctx: ConnectionContext, opts: OutsideMethodsOptions): unknown {
  try {
    return answer(method, params, ctx, opts);
  } catch (e) {
    if (e instanceof NotAPersonError) throw jsonRpcError(ERROR_CODES.forbidden_scope, shownText(e.message));
    if (e instanceof Error) {
      e.message = shownText(e.message);
      if ("code" in e && typeof e.code === "number") throw e;
      throw jsonRpcError(ERROR_CODES.invalid_state, e.message);
    }
    throw e;
  }
}
