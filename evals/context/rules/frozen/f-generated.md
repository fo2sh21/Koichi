## Goal

## Done
- Read `src/money.ts` and `src/money.test.ts` and explained covered vs missed edge cases.
- Added `formatPercent(basisPoints)` to `src/format.ts` so `1250` becomes `"12.50%"`, kept `formatDate`.
- Ran `bun test src tests`: first run 4 pass, 0 fail; after invoice change 5 pass, 0 fail.
- Updated `describe()` in `src/invoice.ts` to return `Invoice <number>: <money> (<n> line)` / `(<n> lines)` and updated `src/invoice.test.ts` with singular expectation plus new plural case.
- Ran `git log --oneline -n 10` showing `5d9c42c initial`; ran `git status --short --branch` showing on `main` with ` M src/format.ts`, ` M src/invoice.test.ts`, ` M src/invoice.ts`.
- Read `src/parse.ts` and reported `parseAmount("")` / whitespace returns `0` via `Number("") -> 0`, but has 0 callers so not currently a problem; contrasted with `parseCents` returning `null`.
- Started final bug sweep: listed `src` via `list_dir` with depth 3.

## Decisions
- `formatPercent` implementation: `` `${(basisPoints / 100).toFixed(2)}%` `` — small, matches requested `1250 -> "12.50%"`.
- Kept existing `formatDate(d: Date)` in `src/format.ts` alongside new helper.
- `describe()` pluralization: `(${n} line${n === 1 ? "" : "s"})` to produce `(1 line)` vs `(2 lines)` as requested.
- Test update kept original single-line fixture and added explicit two-line plural test expecting `"Invoice 7: $6.00 (2 lines)"`.

## Files touched
- `src/money.ts` — read only
- `src/money.test.ts` — read only
- `src/format.ts` — edited to add `formatPercent`
- `src/invoice.ts` — edited `describe()`
- `src/invoice.test.ts` — edited `describe` expectation, added `describe plural`
- `package.json` — read to find `bun test src tests`
- `scripts/gen.ts` — read to explain generation
- `src/parse.ts` — read only
- `src` directory listing performed

## Failed attempts
- First `edit_file` on `src/format.ts` replaced `formatDate` with `formatPercent` instead of appending — left file with only `formatPercent`. Fixed by second `edit_file` restoring `formatDate` plus `formatPercent`, then verified with `read_file`.

## Open problems
- Final request “Look through src/ and list anything that looks like a bug, without changing code” was started but not finished; only `list_dir` of `src` completed before stop.
- `e2e` suite (`bun test e2e`) never run.
- Full contents of `src/log.ts`, `src/legacy/export.ts`, `schema/api.json`, `AGENTS.md`, `README.md`, `e2e/billing.test.ts` not yet systematically reviewed for bug sweep.

## Next
