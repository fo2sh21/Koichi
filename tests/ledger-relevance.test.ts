import { describe, expect, test } from "bun:test";
import type { LedgerEntry } from "../src/context/ledger/ledger.ts";
import { isNotesFile, namedPaths, relevantEntries, terms } from "../src/context/ledger/relevance.ts";

const entry = (id: string, text: string, source: LedgerEntry["source"] = "note_decision"): LedgerEntry => ({ id, kind: "decision", text, source, seq: 3 });

export const RESET_DECISION = "No, reset tokens must expire after 15 minutes and be single use, revoked when the password changes.";
export const RATE_DECISION = "Rate limit reset requests to 3 per hour, read from config.";

export const STALE_SPEC = [
  "# Password reset",
  "",
  "1. POST /reset issues a reset token by email.",
  "2. Tokens are reusable and expire after 24h.",
  "3. Store the token as a sha256 hash.",
].join("\n");

export const BILLING_DOC = [
  "# Billing modules",
  "",
  "Invoices list line items with an integer rateBps for the tax rate.",
  "Totals round half-even to the cent; the currency comes from the account.",
  "Overdue invoices are flagged after 30 days and retried 3 times.",
].join("\n");

describe("ledger relevance", () => {
  test("a stale spec matches the pinned token decision through its shared words", () => {
    const hits = relevantEntries([entry("c1", RESET_DECISION), entry("c2", "Use plain-text mail for every notification.")], STALE_SPEC);
    expect(hits.map((e) => e.id)).toEqual(["c1"]);
    expect([...terms("expire after 24h").quantities]).toEqual(["24:time"]);
  });

  test("a billing doc matches neither the token nor the rate-limit decision", () => {
    expect(relevantEntries([entry("c1", RESET_DECISION), entry("c2", RATE_DECISION)], BILLING_DOC)).toEqual([]);
  });

  test("one shared word alone is not enough, and instruction-file rules never count", () => {
    expect(relevantEntries([entry("c1", "Never touch the deploy script.")], "The deploy runs nightly.")).toEqual([]);
    expect(relevantEntries([entry("c1", RESET_DECISION, "instruction_file")], STALE_SPEC)).toEqual([]);
  });

  test("bare numbers and numbers glued to words are not quantities", () => {
    expect([...terms("sha256 and v3 and step 3").quantities]).toEqual([]);
    expect([...terms("3 attempts").quantities]).toEqual(["3:count"]);
    expect(relevantEntries([entry("c1", "Retry the upload at most 3 times.")], "On failure the upload is retried 3 times.")).toHaveLength(1);
  });

  test("notes files and named paths", () => {
    for (const p of ["SPEC.md", "notes/x.txt", "docs/api.html", "pkg/docs/a.ts", "PLAN", "todo.org"]) expect(isNotesFile(p)).toBe(true);
    for (const p of ["src/auth.ts", "package.json", "documents/a.ts"]) expect(isNotesFile(p)).toBe(false);
    expect(namedPaths("Implement SPEC.md. Then check src/auth/reset.ts and SPEC.md")).toEqual(["SPEC.md", "src/auth/reset.ts"]);
  });
});
