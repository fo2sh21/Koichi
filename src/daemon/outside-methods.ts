import type { z } from "zod";
import { NotAPersonError, type OutsideApproval, type OutsideApprovals } from "../outside/approvals.ts";
import { itemCard, plainLine } from "../outside/card.ts";
import { inspectItem } from "../outside/inspect.ts";
import { withoutNameClashes, type OutsideItem } from "../outside/item.ts";
import { ERROR_CODES } from "../protocol/errors.ts";
import { OutsideApproveParams, OutsideListParams, OutsideRemoveParams, type OutsideApprovalWire } from "../protocol/outside.ts";
import { METHOD_NOT_FOUND, type ConnectionContext } from "./connection.ts";
import { canonicalProjectDir } from "./project-access.ts";
import { jsonRpcError } from "./sessions/errors.ts";

/** Everything defined for this folder, the user's own items and the project's. */
export type OutsideItemSource = (projectRoot: string) => readonly OutsideItem[];

export interface OutsideMethodsOptions {
  approvals: OutsideApprovals;
  outsideItems?: OutsideItemSource;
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

function wire(a: OutsideApproval): OutsideApprovalWire {
  return { kind: a.kind, name: a.name, hash: a.hash, by: a.by.name, at: a.at };
}

function answer(method: string, params: unknown, ctx: ConnectionContext, opts: OutsideMethodsOptions): unknown {
  const { approvals } = opts;
  const limited = (ctx.client?.projects?.length ?? 0) > 0;
  const itemsFor = (projectRoot: string) => withoutNameClashes(opts.outsideItems?.(projectRoot) ?? []);
  if (method === "outside.list") {
    const projectRoot = projectDir(parsed(OutsideListParams, params, method).projectRoot);
    const { items, errors } = itemsFor(projectRoot);
    return {
      items: items.map((item) => {
        const { state, hash, lines } = itemCard(item, approvals, { projectRoot });
        return { kind: item.kind, name: item.name, state, ...(hash ? { hash } : {}), card: [...lines] };
      }),
      approvals: approvals
        .list()
        .filter((a) => !limited || items.some((i) => i.kind === a.kind && i.name === a.name))
        .map(wire),
      errors: errors.map(plainLine),
    };
  }
  if (method === "outside.approve") {
    const p = parsed(OutsideApproveParams, params, method);
    if (!ctx.client) throw new NotAPersonError("only a signed-in person's client can approve an outside program");
    if (limited) throw jsonRpcError(ERROR_CODES.forbidden_scope, "an approval counts in every folder, and this client is kept to some of them");
    const projectRoot = projectDir(p.projectRoot);
    const item = itemsFor(projectRoot).items.find((i) => i.kind === p.kind && i.name === p.name);
    if (!item) throw jsonRpcError(ERROR_CODES.not_found, `no ${p.kind} named ${p.name} is set up here`);
    const shown = itemCard(item, approvals, { projectRoot });
    if (shown.tooLarge) throw jsonRpcError(ERROR_CODES.invalid_state, `${p.kind} ${p.name} has a card too large to show in full, so it cannot be approved`);
    const seen = inspectItem(item, { projectRoot });
    if (seen.hash !== p.hash) throw jsonRpcError(ERROR_CODES.invalid_state, `${p.kind} ${p.name} changed since it was shown; look at it again`);
    return { approval: wire(approvals.approve(item, seen, ctx.client)) };
  }
  if (method === "outside.remove") {
    const p = parsed(OutsideRemoveParams, params, method);
    if (limited) throw jsonRpcError(ERROR_CODES.forbidden_scope, "an approval counts in every folder, and this client is kept to some of them");
    return { removed: approvals.remove(p.kind, p.name) };
  }
  throw Object.assign(new Error(`method not implemented: ${method}`), { code: METHOD_NOT_FOUND });
}

export function handleOutsideMethod(method: string, params: unknown, ctx: ConnectionContext, opts: OutsideMethodsOptions): unknown {
  try {
    return answer(method, params, ctx, opts);
  } catch (e) {
    if (e instanceof NotAPersonError) throw jsonRpcError(ERROR_CODES.forbidden_scope, plainLine(e.message));
    if (e instanceof Error) {
      e.message = plainLine(e.message);
      if ("code" in e && typeof e.code === "number") throw e;
      throw jsonRpcError(ERROR_CODES.invalid_state, e.message);
    }
    throw e;
  }
}
