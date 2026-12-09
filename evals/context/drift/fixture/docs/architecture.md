# Architecture

acct-service is a single-process HTTP service. All stores are in memory; a later milestone swaps them for SQLite behind the same interfaces.

## Request flow
1. `createApp` receives a `Request` and routes by method and path.
2. Authenticated routes call `requireSession`, which reads a `Bearer` token and resolves it through `SessionStore.get`.
3. Handlers return JSON. `Unauthorized` errors become 401 responses; anything else propagates.

## Users
- Emails are normalised to lower case before storage and lookup.
- Passwords are stored as `sha256(salt:password)` with a per-user random salt. This is a placeholder for argon2id; the interface (`verifyPassword`, `setPassword`) stays the same when it changes.
- `setPassword` notifies listeners registered with `onPasswordChanged`. Other modules use this to react to password changes without the user store knowing about them.

## Sessions
- Tokens are 32 random bytes, hex-encoded. Only `sha256(token)` is stored, so a leaked store does not leak usable tokens.
- Sessions last `config.sessionTtlMs` (7 days) and are dropped lazily on lookup.
- `SessionStore` subscribes to password changes and revokes every session of that user.

## Mail
- `Mailer` is an interface with one method, `send`. Production uses an SMTP relay (not in this repo); tests use `MemoryMailer`, which records messages in `outbox`.
- All mail goes out from `config.mailFrom`.

## Time
- Code that depends on time takes a `Clock`. Tests use `createFakeClock` and `advance` to move time forward deterministically.

## Testing
- `bun test` runs everything under `tests/`.
- Tests construct stores directly; there is no shared global state.
