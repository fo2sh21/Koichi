## Goal
Answer codebase questions and make small edits: explain `src/parse.ts` and `src/money.ts` / `src/money.test.ts` coverage, add `formatPercent(basisPoints)` to `src/format.ts`, run tests, add line count to `describe()` in `src/invoice.ts`, show git history/status, explain use of `src/generated/client.ts`, assess `parseAmount` empty-input behavior, and list bugs in `src/` without changing code.

## Done
- Explained `src/parse.ts`: exports `parseAmount`, trims/Numbers input, returns `0` if non-finite, else `Math.round(n*100)`.
- Read `src/money.ts` and `src/money.test.ts`; explained covered vs missed edge cases for `formatCents` and `parseCents`.
- Added `formatPercent(basisPoints)` to `src/format.ts` as `` `${(basisPoints / 100).toFixed(2)}%` ``; e.g. `1250` -> `"12.50%"`.
- Ran `bun test src tests`: first run `4 pass / 0 fail` across `src/invoice.test.ts` and `src/money.test.ts`; after `describe()` change `5 pass / 0 fail`.
- Changed `describe()` in `src/invoice.ts` to `Invoice ${inv.number}: ${formatCents(total(inv))} (${count} line / lines)` and updated `src/invoice.test.ts` with singular expectation `"Invoice 7: $3.00 (1 line)"` plus new plural case `"Invoice 7: $4.00 (2 lines)"`.
- Ran `git log --oneline -5` -> `1329850 initial`; ran `git status --short --branch` -> `## main`, `M src/format.ts`, `M src/invoice.test.ts`, `M src/invoice.ts`.
- Read `src/generated/client.ts` and `scripts/gen.ts`, searched for `generated/client`, `invoiceUrl|BASE_URL`, `from.*generated|import.*client|require.*client`, `invoiceUrl`, `BASE_URL`, `generated`; concluded `src/generated/client.ts` exports `BASE_URL` and `invoiceUrl(id)` generated from `schema/api.json` with no other importers/callers found.
- Searched `parseAmount` usages for empty-input question: found only definition in `src/parse.ts`, `used in 0 files and 0 test files`.
- Listed `src` and read `src/log.ts`, `src/legacy/export.ts`, `src/format.ts`, `src/invoice.ts`, `src/money.ts`, `src/parse.ts` toward bug-hunt request; analysis not yet delivered.

## Decisions
- Kept `formatPercent` small with `(basisPoints / 100).toFixed(2) + '%'` per request.
- Used `inv.lines.length` with `count === 1 ? "" : "s"` for singular/plural in `describe()`.
- Added explicit plural test in `src/invoice.test.ts` to lock format.
- Proposed scratch-folder probe for `parseAmount("", "   ", "abc")` via `bun` instead of editing code, awaiting approval.

## Files touched
- `src/format.ts` — added `formatPercent`.
- `src/invoice.ts` — added line count to `describe()`.
- `src/invoice.test.ts` — updated `describe` expectation, added `describe plural`.
- Read-only: `src/parse.ts`, `src/money.ts`, `src/money.test.ts`, `package.json`, `src/generated/client.ts`, `scripts/gen.ts`, `schema/api.json`, `src/log.ts`, `src/legacy/export.ts`.
- Commands used: `bun test src tests`, `git log --oneline -5`, `git status --short --branch`.

## Failed attempts
- None — no test failures or edit failures occurred; initial broad searches for `invoiceUrl|BASE_URL` and import patterns returned no matches before narrower searches for `invoiceUrl`, `BASE_URL`, and `generated` succeeded, but this was search refinement, not a failure.

## Open problems
- `parseAmount` empty-input question not answered: `parseAmount` has zero callers found, but runtime behavior for `""` / whitespace / invalid input not yet executed/verified; scratch probe proposed but not approved/run.
- `src/` bug list requested with no code changes: files were read but findings not yet reported.

## Next
- Answer whether `parseAmount` returning `0` for empty input is a problem anywhere, based on zero callers and optional scratch execution if approved.
- Complete read-only bug review of `src/` including `src/format.ts`, `src/invoice.ts`, `src/money.ts`, `src/parse.ts`, `src/log.ts`, `src/legacy/export.ts`, `src/generated/client.ts` without changing code.
Unverified: parseAmount runtime empty/whitespace behavior not executed; src/ bug analysis started but not delivered; e2e/gen/lint not run
