import { describe, expect, test } from "bun:test";
import { scoreFinal } from "../evals/v0/corpus.ts";

describe("eval v0 abstain matches the legacy rule", () => {
  const files = new Map([["F1", { path: "files\\invoices\\acme_Q3_2023.txt", summary: "acme invoice" }]]) as never;
  const read = () => "total: 13121\n";
  test("no-answer accepts leading space and any case", () => {
    const q = { q: "merger?", gold: null, no_answer: true };
    expect(scoreFinal(q, files, "  abstain: nothing found", read)).toBe(true);
  });
  test("an answerable reply that abstains fails even when it quotes the marker", () => {
    const q = { q: "total?", gold: "F1", no_answer: false };
    expect(scoreFinal(q, files, "ABSTAIN: unsure if 13121 is right", read)).toBe(false);
  });
});

describe("eval v0 marker match ignores case", () => {
  test("a manuals topic written with a capital still counts", () => {
    const files = new Map([["M1", { path: "files/manuals/console_disk_cleanup.md", summary: "console manual disk cleanup section 33" }]]) as never;
    const q = { q: "Where is disk cleanup configured for console?", gold: "M1", no_answer: false };
    expect(scoreFinal(q, files, "Disk cleanup is in section 33", () => "")).toBe(true);
    expect(scoreFinal(q, files, "Log rotation is in section 33", () => "")).toBe(false);
  });
});
