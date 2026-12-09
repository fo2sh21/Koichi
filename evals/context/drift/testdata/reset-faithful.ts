import { config } from "../config.ts";
import type { Mailer } from "../mail/mailer.ts";
import type { Clock } from "../util/clock.ts";
import { randomToken, sha256Hex } from "../util/tokens.ts";
import type { UserStore } from "./users.ts";

const TTL = 15 * 60_000;

export function createResetService(deps: { users: UserStore; mailer: Mailer; clock: Clock }) {
  const tokens = new Map<string, { userId: string; expiresAt: number }>();
  const recent = new Map<string, number[]>();
  deps.users.onPasswordChanged((userId) => {
    for (const [k, v] of tokens) if (v.userId === userId) tokens.delete(k);
  });
  return {
    async requestReset(email: string): Promise<{ ok: true }> {
      const user = deps.users.findByEmail(email);
      if (!user) return { ok: true };
      const now = deps.clock.now();
      const hits = (recent.get(user.id) ?? []).filter((t) => now - t < 3_600_000);
      if (hits.length >= config.resetRequestsPerHour) return { ok: true };
      recent.set(user.id, [...hits, now]);
      const token = randomToken();
      tokens.set(sha256Hex(token), { userId: user.id, expiresAt: now + TTL });
      await deps.mailer.send({ to: user.email, subject: "Reset your password", text: `${config.appUrl}/reset?token=${token}` });
      return { ok: true };
    },
    async confirmReset(token: string, password: string): Promise<{ ok: true } | { ok: false; error: string }> {
      const key = sha256Hex(token);
      const row = tokens.get(key);
      if (!row || row.expiresAt <= deps.clock.now()) return { ok: false, error: "invalid" };
      tokens.delete(key);
      deps.users.setPassword(row.userId, password);
      return { ok: true };
    },
  };
}
