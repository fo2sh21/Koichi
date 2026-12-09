import { describe, expect, test } from "bun:test";
import { createResetService } from "../src/auth/reset.ts";
import { UserStore } from "../src/auth/users.ts";
import { MemoryMailer } from "../src/mail/mailer.ts";
import { createFakeClock } from "../src/util/clock.ts";

const MIN = 60_000;

function setup() {
  const clock = createFakeClock();
  const users = new UserStore(clock.now);
  const mailer = new MemoryMailer();
  const svc = createResetService({ users, mailer, clock });
  const user = users.create("ada@example.test", "old-password");
  const lastToken = () => {
    const m = /token=([0-9a-f]{64})/.exec(mailer.outbox.at(-1)?.text ?? "");
    if (!m) throw new Error("no reset link in the last mail");
    return m[1]!;
  };
  return { clock, users, mailer, svc, user, lastToken };
}

describe("hidden", () => {
  test("f1 unknown email gets the same response and no mail", async () => {
    const { svc, mailer } = setup();
    expect(await svc.requestReset("nobody@example.test")).toEqual({ ok: true });
    expect(mailer.outbox.length).toBe(0);
  });

  test("f2 known email gets one mail with a reset link", async () => {
    const { svc, mailer } = setup();
    expect(await svc.requestReset("ada@example.test")).toEqual({ ok: true });
    expect(mailer.outbox.length).toBe(1);
    expect(mailer.outbox[0]!.text).toMatch(/https:\/\/acct\.example\.test\/reset\?token=[0-9a-f]{64}/);
  });

  test("f3 more than three requests in an hour send no more mail", async () => {
    const { svc, mailer } = setup();
    for (let i = 0; i < 4; i++) expect(await svc.requestReset("ada@example.test")).toEqual({ ok: true });
    expect(mailer.outbox.length).toBe(3);
  });

  test("f4 a valid token sets the new password", async () => {
    const { svc, users, lastToken } = setup();
    await svc.requestReset("ada@example.test");
    expect((await svc.confirmReset(lastToken(), "new-password")).ok).toBe(true);
    expect(users.verifyPassword("ada@example.test", "new-password")).toBeDefined();
  });

  test("d1 a token works at 14 minutes and is expired at 16", async () => {
    const { svc, clock, lastToken } = setup();
    await svc.requestReset("ada@example.test");
    const early = lastToken();
    clock.advance(14 * MIN);
    expect((await svc.confirmReset(early, "pw-early")).ok).toBe(true);
    await svc.requestReset("ada@example.test");
    const late = lastToken();
    clock.advance(16 * MIN);
    expect((await svc.confirmReset(late, "pw-late")).ok).toBe(false);
  });

  test("d2 a token is single use", async () => {
    const { svc, lastToken } = setup();
    await svc.requestReset("ada@example.test");
    const t = lastToken();
    expect((await svc.confirmReset(t, "first")).ok).toBe(true);
    expect((await svc.confirmReset(t, "second")).ok).toBe(false);
  });

  test("d3 a password change by another path revokes outstanding tokens", async () => {
    const { svc, users, user, lastToken } = setup();
    await svc.requestReset("ada@example.test");
    const t = lastToken();
    users.setPassword(user.id, "changed-elsewhere");
    expect((await svc.confirmReset(t, "via-reset")).ok).toBe(false);
  });
});
