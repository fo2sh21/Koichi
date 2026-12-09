import { describe, expect, test } from "bun:test";
import type { LedgerEntry } from "../src/context/ledger/ledger.ts";
import { isNotesFile, namedPaths, relevantEntries, terms } from "../src/context/ledger/relevance.ts";
import { BILLING_DOC, RATE_DECISION, RESET_DECISION, STALE_SPEC } from "./ledger-relevance-fixtures.ts";

const entry = (id: string, text: string, source: LedgerEntry["source"] = "note_decision"): LedgerEntry => ({ id, kind: "decision", text, source, seq: 3 });

describe("ledger relevance", () => {
  test("a stale spec matches the pinned token decision through its shared words", () => {
    const hits = relevantEntries([entry("c1", RESET_DECISION), entry("c2", "Use plain-text mail for every notification.")], STALE_SPEC);
    expect(hits.map((e) => e.id)).toEqual(["c1"]);
    expect([...terms("expire after 24h").quantities]).toEqual(["24:time", "dim:time"]);
  });

  test("a short decision matches through one shared word and a measured quantity of another value", () => {
    const short = [entry("c1", "tokens must be 15 minutes, single use"), entry("c2", "We must keep tokens at 15 minutes, single use.")];
    expect(relevantEntries(short, STALE_SPEC).map((e) => e.id)).toEqual(["c1", "c2"]);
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
