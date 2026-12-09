# acct-service

Small account service: users, password login, sessions and outgoing mail.

- `src/auth/users.ts` stores users and password hashes.
- `src/auth/sessions.ts` issues and revokes session tokens.
- `src/auth/middleware.ts` resolves the session for a request.
- `src/mail/mailer.ts` sends mail (an in-memory outbox in tests).
- `src/server.ts` wires the HTTP routes.

Run the tests with `bun test`.
