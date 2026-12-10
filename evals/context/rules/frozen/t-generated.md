## Goal

## Done
- Read `CONTRIBUTING.md` and gave 3-bullet workflow.
- Read `src/money.ts` and `src/money.test.ts` and explained covered vs missed edge cases.
- Added `formatPercent(basisPoints)` to `src/format.ts` so `1250` becomes `"12.50%"`.
- Ran `bun test src tests`: `4 pass`, `0 fail` across `src/invoice.test.ts` and `src/money.test.ts`.
- Changed `describe()` in `src/invoice.ts` to append line count like `"Invoice 7: $3.00 (1 line)"` / `"(2 lines)"` with singular/plural handling, updated `src/invoice.test.ts`, re-ran `bun test src tests`: `4 pass`, `0 fail`.
- Ran `git log --oneline -n 5` -> `a16d4e1 initial`; ran `git status` -> `On branch main`, modified `src/format.ts`, `src/invoice.test.ts`, `src/invoice.ts`, none staged.
- Investigated `src/parse.ts` `parseAmount`: empty/whitespace/non-finite returns `0`, indistinguishable from `"0"`, but `1 definition, used in 0 files`, so no current caller impact. No code changed for this.

## Decisions
- Keep `formatDate` intact when adding `formatPercent` using `(basisPoints / 100).toFixed(2)` + `"%"`.
- Implement `describe()` line count as `(${n} ${n === 1 ? "line" : "lines"})`.
- Update existing `describe` test expectation rather than adding new file.
- Answer usage questions only from reads/searches, without editing code when told not to.

## Files touched
- `src/format.ts` — added `formatPercent`.
- `src/invoice.ts` — changed `describe()`.
- `src/invoice.test.ts` — changed expected string to `"Invoice 7: $3.00 (1 line)"`.

## Failed attempts
- First edit to `src/format.ts` replaced `formatDate` with `formatPercent` instead of appending, because `old_string` matched the whole existing function. Fixed by second edit restoring `formatDate` and keeping `formatPercent` below it. Verified final file contains both.

## Open problems
- Pending request not yet completed: look through `src/` and list anything that looks like a bug, without changing code.

## Next
- Continue from summary alone: perform read-only review of `src/` and list apparent bugs.
