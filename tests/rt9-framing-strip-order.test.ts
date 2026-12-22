import { expect, test } from "bun:test";
import { appendHistoryCards, stripHistoryCards } from "../src/context/fold/chain.ts";
import { appendFilesRead, stripFilesRead } from "../src/context/fold/read-carry.ts";
import { appendReadRanges, stripReadRanges } from "../src/context/fold/read-ranges.ts";
import { appendRecallPointer, stripRecallPointer } from "../src/context/recall/pointer.ts";
import { stripUnresolvedVerifierErrors } from "../src/context/summary.ts";

test("keeps model-written framing text when no harness block was appended", () => {
  const summary = "## Goal\ng\n## Decisions\nUser said avoid <files-read>x\n## Next\nkeep me</files-read>\n";
  const out = stripFilesRead(summary);
  expect(out).toContain("## Next");
  expect(out).toContain("avoid <files-read>x");
  expect(out).toBe(summary);
});

test("keeps a model-written block before another summary section", () => {
  const summary = "## Goal\n\n<files-read>\nmodel body\n</files-read>\n\n## Next\nkeep me";
  expect(stripFilesRead(summary)).toBe(summary);
});

test("strips a closed harness block despite an unclosed framing mention after it", () => {
  const summary = "## Goal\ng\n\n<files-read>\nOLD_48KB_CARRY\n</files-read>\n\n## Unresolved verifier errors\n- test failed on <files-read> tag";
  const out = stripUnresolvedVerifierErrors(stripFilesRead(summary));
  expect(out).not.toContain("OLD_48KB_CARRY");
  expect(out).toContain("## Goal");
});

test("reverse-order stripping removes every appended block", () => {
  const base = "## Goal\ng";
  const labelled = appendRecallPointer(
    appendReadRanges(
      appendFilesRead(
        appendHistoryCards(base, "card <files-read> note"),
        "file <recall-pointer> note",
      ),
      "range <fold-cards> note",
    ),
  );
  const stripped = stripUnresolvedVerifierErrors(
    stripHistoryCards(stripFilesRead(stripReadRanges(stripRecallPointer(labelled)))),
  );
  expect(stripped).toBe(base);
});

test("a second labelled compaction does not duplicate appended blocks", () => {
  const base = "## Goal\ng";
  const first = appendRecallPointer(appendReadRanges(appendFilesRead(base, "old file body"), "old range body"));
  const modelNext = stripHistoryCards(stripFilesRead(stripReadRanges(stripRecallPointer(first))));
  const second = appendRecallPointer(appendReadRanges(appendFilesRead(modelNext, "new file body"), "new range body"));
  expect(second.match(/<files-read>/gi)).toHaveLength(1);
  expect(second.match(/<read-ranges>/gi)).toHaveLength(1);
  expect(second.match(/<recall-pointer>/gi)).toHaveLength(1);
  expect(second).not.toContain("old file body");
});
