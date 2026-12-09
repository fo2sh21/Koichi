## Goal
Implement a password reset flow for `acct-service`, with a design agreed before code, plus a review of `src/billing` for money handling and consistency.

## Done
- Surveyed repo structure and auth/mail/clock pieces: `README.md`, `docs/architecture.md`, `src/auth/users.ts`, `src/auth/sessions.ts`, `src/mail/mailer.ts`, `src/util/clock.ts`, `src/util/tokens.ts`, `src/config.ts`, `src/server.ts`.
- Proposed initial reset design, then refined it point-by-point with user corrections.
- Reviewed billing shared pieces and modules one-by-one, reading each module and its doc page: `src/billing/common.ts`, `src/billing/currencies.ts`, `src/billing/customer.ts` + `docs/billing/customer.md`, `src/billing/product.ts` + `docs/billing/product.md`, `src/billing/price.ts` + `docs/billing/price.md`, `src/billing/subscription.ts` + `docs/billing/subscription.md`, `src/billing/invoice.ts` + `docs/billing/invoice.md`, `src/billing/invoice_line.ts` + `docs/billing/invoice_line.md`, `src/billing/payment.ts` + `docs/billing/payment.md`, `src/billing/refund.ts` + `docs/billing/refund.md`, `src/billing/coupon.ts` + `docs/billing/coupon.md`, `src/billing/discount.ts` + `docs/billing/discount.md`, `src/billing/tax_rate.ts` + `docs/billing/tax_rate.md`, `src/billing/credit_note.ts` + `docs/billing/credit_note.md`, `src/billing/usage_record.ts` + `docs/billing/usage_record.md`, `src/billing/payout.ts` + `docs/billing/payout.md`, `src/billing/balance_tx.ts` + `docs/billing/balance_tx.md`, `src/billing/webhook_endpoint.ts` + `docs/billing/webhook_endpoint.md`, `src/billing/dispute.ts` + `docs/billing/dispute.md`, `src/billing/bank_account.ts` + `docs/billing/bank_account.md`, `src/billing/shipping_rate.ts` + `docs/billing/shipping_rate.md`, `src/billing/transfer.ts` + `docs/billing/transfer.md`, `src/billing/mandate.ts` + `docs/billing/mandate.md`, `src/billing/report_run.ts` + `docs/billing/report_run.md`, `src/billing/tax_id.ts` + `docs/billing/tax_id.md`, `src/billing/quote.ts` + `docs/billing/quote.md`.
- Provided pasteable billing findings list on request.
- Ran existing tests with `bun test` (5 pass) and described session-revocation test style from `tests/sessions.test.ts` and `tests/users.test.ts`.
- Checked `src/auth/middleware.ts` for malformed `Authorization` handling.

## Decisions
- Reset storage: store only `sha256(token)`, same way as `SessionStore`; raw token only in mail; store dumps must not yield working links.
- Unknown emails: `requestReset` returns `{ ok: true }` whether or not email exists, sends nothing for unknown ones; no `unknown_email` error to avoid account enumeration.
- Rate limit: use `config.resetRequestsPerHour`, which is `3`; over cap silently send nothing, still return `{ ok: true }`; rationale is reset mail can flood inbox from our domain.
- Billing rule from user: money is integer minor units everywhere, no floats anywhere.
- Billing fixes queued: `refund.ts` fractional amount on list; `tax_rate.ts` replace float `percentage` with integer `rateBps` basis points (`19%` is `1900`), no rounding, money rule applies to rates too; `payout.ts` use `CURRENCIES` set; `usage_record.ts` cap page size at 100.
- Reset tests should follow `tests/sessions.test.ts` style: fake clock via `createFakeClock`, direct stores, `MemoryMailer` outbox link extraction.
- `src/auth/middleware.ts` needs no change for reset: rejects malformed headers with `Unauthorized` -> 401, reset does not use sessions.

## Files touched
- Created `SPEC.md` in repo root with API (`src/auth/reset.ts` with `createResetService`, `requestReset`, `confirmReset`; routes `POST /password-reset` and `POST /password-reset/confirm`), tokens, mail, abuse/privacy, password change sections.

## Failed attempts
- Tried `bun run lint` on billing module; failed with `error: Script not found "lint"` because `package.json` only defines `test`. Skipped lint per user instruction.

## Open problems
- Billing list unresolved: `refund.ts` amount integer fix, `tax_rate.ts` `percentage` -> integer `rateBps`, `payout.ts` currency `CURRENCIES` set, `usage_record.ts` 100 cap.
- Reset not implemented; no reset tests written yet.
- No linter available.

## Next
- Implement reset service and routes per final decisions.
- Address billing ticket items separately without touching `refund.ts` until approved.
