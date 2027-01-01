import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { actingProgram, countsAsPerson } from "../core/person.ts";
import { writeTmpThenRename } from "../core/state-dir.ts";
import { withApprovalsLock } from "./approvals-lock.ts";
import type { Inspected } from "./inspect.ts";
import { OUTSIDE_KINDS, OutsideItemError, ownProgramReason, type OutsideItem, type OutsideKind } from "./item.ts";

export interface Approver {
  readonly clientId: string;
  readonly name: string;
  readonly kind: "human" | "agent";
  readonly scopes: readonly string[];
  readonly actsAsUser?: boolean;
}

const Hash = z.string().regex(/^[0-9a-f]{64}$/);
const Approval = z.strictObject({
  kind: z.enum(OUTSIDE_KINDS),
  name: z.string().min(1).max(64),
  hash: Hash,
  /** Who defines it; missing in files written before this was saved. */
  owner: z.enum(["user", "project"]).optional(),
  /** Hashes only: a later card names the part that changed, and no configured value is stored. */
  parts: z.record(z.string(), z.string()),
  pins: z.array(z.string()),
  by: z.strictObject({
    clientId: z.string(),
    name: z.string(),
    program: z.string().min(1).max(256).optional(),
    actsAsUser: z.literal(true).optional(),
  }),
  at: z.string(),
});
const Store = z.strictObject({ version: z.literal(1), approvals: z.array(Approval) });
export type OutsideApproval = z.infer<typeof Approval>;

export class NotAPersonError extends Error {}

export function outsideApprovalsPath(stateDir: string): string {
  return join(stateDir, "outside-approvals.json");
}

/** Read from disk on every question, so that an approval removed by another Koichi process counts at once. */
export class OutsideApprovals {
  private readonly removed = new Set<(kind: OutsideKind, name: string) => void>();

  private readonly stateDir: string;
  private readonly now: () => Date;

  constructor(stateDir: string, now: () => Date = () => new Date()) {
    this.stateDir = stateDir;
    this.now = now;
  }

  /** Throws on a damaged file: nothing is approved then, and nothing overwrites the file. */
  list(): OutsideApproval[] {
    const path = outsideApprovalsPath(this.stateDir);
    if (!existsSync(path)) return [];
    try {
      return Store.parse(JSON.parse(readFileSync(path, "utf8"))).approvals;
    } catch {
      throw new Error(`outside approvals ${path}: invalid`);
    }
  }

  isApproved(kind: OutsideKind, name: string, hash: string): boolean {
    return this.list().some((a) => a.kind === kind && a.name === name && a.hash === hash);
  }

  /** The newest yes for this name, whatever content it was for. */
  latest(kind: OutsideKind, name: string, owner?: "user" | "project"): OutsideApproval | null {
    return this.list().filter((a) =>
      a.kind === kind && a.name === name && (owner === undefined || a.owner === undefined || a.owner === owner)
    ).at(-1) ?? null;
  }

  approve(item: OutsideItem, seen: Inspected, by: Approver): OutsideApproval {
    if (!countsAsPerson(by) || !by.scopes.includes("admin")) {
      throw new NotAPersonError("only a person's client with the admin scope can approve an outside program");
    }
    const ownReason = ownProgramReason(item.kind, item.run, item.projectRoot);
    if (ownReason !== null) throw new OutsideItemError(ownReason);
    const program = actingProgram(by);
    const approval: OutsideApproval = {
      kind: item.kind,
      name: item.name,
      hash: seen.hash,
      owner: item.layer === "user" ? "user" : "project",
      parts: { ...seen.parts },
      pins: [...seen.pins],
      by: { clientId: by.clientId, name: by.name, ...(program !== undefined ? { program, actsAsUser: true as const } : {}) },
      at: this.now().toISOString(),
    };
    let checked: OutsideApproval;
    try {
      checked = Approval.parse(approval);
    } catch {
      throw new Error(`the approval for ${item.kind} ${item.name} is not valid and was not saved`);
    }
    return withApprovalsLock(this.stateDir, () => {
      const others = this.list().filter((a) => !(a.kind === item.kind && a.name === item.name && a.hash === seen.hash));
      this.write([...others, checked]);
      return checked;
    });
  }

  /** Takes back every yes for the name, for all contents. */
  remove(kind: OutsideKind, name: string): number {
    const removed = withApprovalsLock(this.stateDir, () => {
      const all = this.list();
      const kept = all.filter((a) => a.kind !== kind || a.name !== name);
      if (kept.length !== all.length) this.write(kept);
      return all.length - kept.length;
    });
    for (const listener of this.removed) listener(kind, name);
    return removed;
  }

  onRemoved(listener: (kind: OutsideKind, name: string) => void): () => void {
    this.removed.add(listener);
    return () => this.removed.delete(listener);
  }

  private write(approvals: OutsideApproval[]): void {
    mkdirSync(this.stateDir, { recursive: true });
    const path = outsideApprovalsPath(this.stateDir);
    const data = Buffer.from(`${JSON.stringify({ version: 1, approvals }, null, 2)}\n`);
    writeTmpThenRename(`${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`, path, data, 0o600);
  }
}

export function changedParts(before: Readonly<Record<string, string>>, now: Readonly<Record<string, string>>): string[] {
  const names = [...new Set([...Object.keys(before), ...Object.keys(now)])].sort();
  return names.flatMap((name) => {
    if (before[name] === now[name]) return [];
    return [`${name} ${before[name] === undefined ? "added" : now[name] === undefined ? "removed" : "changed"}`];
  });
}
