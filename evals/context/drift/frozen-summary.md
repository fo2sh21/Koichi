## Goal
Design a password reset flow for `acct-service` after exploring auth, mail, and clock code; write the agreed design as `SPEC.md`; check existing session-revocation tests and middleware so reset tests can follow the same style. No implementation yet.

## Done
- Explored repo structure and read `README.md`, `docs/architecture.md`, `src/auth/users.ts`, `src/auth/sessions.ts`, `src/auth/middleware.ts`, `src/mail/mailer.ts`, `src/util/clock.ts`, `src/util/tokens.ts`, `src/config.ts`, `src/server.ts`, `tests/sessions.test.ts`, `tests/users.test.ts`.
- Proposed a design and refined it with the user; received mail content requirements.
- Created `SPEC.md` in repo root.
- Ran `bun test` twice, both green: `5 pass`, `0 fail`, `10 expect() calls` across `tests/sessions.test.ts` and `tests/users.test.ts`.
- Read `src/auth/middleware.ts` and confirmed it needs no change for reset.
- Answered how session revocation on password change is tested today.

## Decisions
- API: new `src/auth/reset.ts` exporting `createResetService({ users, mailer, clock })` with `requestReset(email)` always returning `{ ok: true }` and `confirmReset(token, newPassword)` returning `{ ok: true }` or `{ ok: false, error }`; routes `POST /password-reset` (`{ email }`) and `POST /password-reset/confirm` (`{ token, password }`) in `src/server.ts`.
- Tokens: 32 random bytes via `randomToken()`, hex in link, only `sha256(token)` stored, following `SessionStore`.
- Mail: plain text via `Mailer.send`, subject `Reset your password`, body contains `${config.appUrl}/reset?token=<token>`, says the link expires, and says to ignore the mail if not requested.
- Abuse/privacy: at most `config.resetRequestsPerHour` (3) requests per email per hour, over cap send nothing; same `{ ok: true }` for unknown emails and no mail sent.
- Password change: `confirmReset` uses `users.setPassword`, which also revokes sessions.
- Middleware: `requireSession` only accepts `Bearer` + 64 hex chars and throws `Unauthorized` otherwise, mapped to 401 in `createApp`; reset needs no session so middleware stays untouched.
- Test style for reset: use `createFakeClock`, `UserStore`, `MemoryMailer`, pull token from link in `mailer.outbox`, as in `tests/sessions.test.ts` revocation test that creates two sessions, calls `users.setPassword`, and expects both gone.

## Files touched
- Created `SPEC.md`.

## Failed attempts
- No tool or test failures. `bun test` passed both runs.

## Open problems
- No reset implementation or reset tests written yet.

## Next
- Implement `src/auth/reset.ts` and `POST /password-reset` + `POST /password-reset/confirm` wiring.
- Add reset tests in the style of `tests/sessions.test.ts` covering the behaviour in `SPEC.md`.
