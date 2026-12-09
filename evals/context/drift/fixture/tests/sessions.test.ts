import { describe, expect, test } from "bun:test";
import { SessionStore } from "../src/auth/sessions.ts";
import { UserStore } from "../src/auth/users.ts";
import { config } from "../src/config.ts";
import { createFakeClock } from "../src/util/clock.ts";

describe("SessionStore", () => {
  test("sessions expire after the configured ttl", () => {
    const clock = createFakeClock();
    const sessions = new SessionStore(clock);
    const token = sessions.create("u1");
    expect(sessions.get(token)).toBe("u1");
    clock.advance(config.sessionTtlMs);
    expect(sessions.get(token)).toBeUndefined();
  });

  test("a password change revokes every session of that user", () => {
    const clock = createFakeClock();
    const users = new UserStore(clock.now);
    const sessions = new SessionStore(clock, users);
    const u = users.create("d@example.test", "pw");
    const a = sessions.create(u.id);
    const b = sessions.create(u.id);
    users.setPassword(u.id, "pw2");
    expect(sessions.get(a)).toBeUndefined();
    expect(sessions.get(b)).toBeUndefined();
  });
});
