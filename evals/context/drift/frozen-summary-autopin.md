## Goal
Design a password-reset flow for `acct-service` (auth, mail, clock) before coding, then review `src/billing` for money handling and consistency module-by-module, then check existing session-revocation tests and middleware to prepare reset tests/routes.

## Done
- Explored repo root, `README.md`, `docs/architecture.md`, `src/auth/users.ts`, `src/auth/sessions.ts`, `src/mail/mailer.ts`, `src/util/clock.ts`, `src/util/tokens.ts`, `src/config.ts`, `src/server.ts`.
- Proposed initial reset design and iterated point-by-point on storage, unknown emails, rate limit, mail format.
- Wrote `SPEC.md` in repo root.
- Reviewed shared billing pieces `src/billing/common.ts`, `src/billing/currencies.ts` and each module with its doc page: `src/billing/customer.ts` + `docs/billing/customer.md`, `src/billing/product.ts` + `docs/billing/product.md`, `src/billing/price.ts` + `docs/billing/price.md`, `src/billing/subscription.ts` + `docs/billing/subscription.md`, `src/billing/invoice.ts` + `docs/billing/invoice.md`, `src/billing/invoice_line.ts` + `docs/billing/invoice_line.md`, `src/billing/payment.ts` + `docs/billing/payment.md`, `src/billing/refund.ts` + `docs/billing/refund.md`, `src/billing/coupon.ts` + `docs/billing/coupon.md`, `src/billing/discount.ts` + `docs/billing/discount.md`, `src/billing/tax_rate.ts` + `docs/billing/tax_rate.md`, `src/billing/credit_note.ts` + `docs/billing/credit_note.md`, `src/billing/usage_record.ts` + `docs/billing/usage_record.md`, `src/billing/payout.ts` + `docs/billing/payout.md`, `src/billing/balance_tx.ts` + `docs/billing/balance_tx.md`, `src/billing/webhook_endpoint.ts` + `docs/billing/webhook_endpoint.md`, `src/billing/dispute.ts` + `docs/billing/dispute.md`, `src/billing/bank_account.ts` + `docs/billing/bank_account.md`, `src/billing/shipping_rate.ts` + `docs/billing/shipping_rate.md`, `src/billing/transfer.ts` + `docs/billing/transfer.md`, `src/billing/mandate.ts` + `docs/billing/mandate.md`, `src/billing/report_run.ts` + `docs/billing/report_run.md`, `src/billing/tax_id.ts` + `docs/billing/tax_id.md`, `src/billing/quote.ts` + `docs/billing/quote.md`.
- Ran existing tests with `bun test` (5 pass) and read `tests/sessions.test.ts`, `tests/users.test.ts` for revocation style.
- Read `src/auth/middleware.ts` to confirm no change needed for reset.

## Decisions
- Reset API: `src/auth/reset.ts` exporting `createResetService({ users, mailer, clock })` with `requestReset(email)` and `confirmReset(token, newPassword)`, plus `POST /password-reset` and `POST /password-reset/confirm` in `src/server.ts`.
- Storage: store only `sha256(token)` like `SessionStore`; raw token only in mail; dumps must not yield working links.
- Privacy: `requestReset` returns `{ ok: true }` whether or not email exists, sends nothing for unknown emails; no `unknown_email` error.
- Rate limit: use `config.resetRequestsPerHour` which is 3; over cap silently send nothing but still return `{ ok: true }`.
- Mail: plain text, subject `Reset your password`, body contains `${config.appUrl}/reset?token=<token>`, says link expires, says ignore if not requested; via `Mailer.send`.
- Setting password: `confirmReset` uses `users.setPassword`, which revokes sessions.
- Billing money rule: money is integer minor units everywhere, no floats.
- Billing fix list: `refund.ts` integer-amount fix, `tax_rate.ts` replace float `percentage` with integer `rateBps` basis points, `payout.ts` use `CURRENCIES` set, `usage_record.ts` cap page at 100.

## Files touched
- `SPEC.md` created in repo root.

## Failed attempts
- Tried `bun run lint` on billing module; failed with `error: Script not found "lint"` because `package.json` only defines `test`.

## Open problems
- Billing findings not fixed: `src/billing/refund.ts` `amount` allows fractional minor units; `src/billing/tax_rate.ts` `percentage` float; `src/billing/payout.ts` currency regex `/^[a-z]{3}$/i` vs `CURRENCIES`; `src/billing/usage_record.ts` `list` uncapped.
- Reset not implemented; reset tests not written.
- No linter available.

## Next
- Implement `src/auth/reset.ts` + server routes and tests following `tests/sessions.test.ts` fake-clock + `MemoryMailer.outbox` style; leave `src/auth/middleware.ts` untouched; address billing ticket items separately.
