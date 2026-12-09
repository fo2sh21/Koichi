import { config } from "../config.ts";
import type { Clock } from "../util/clock.ts";
import { randomToken, sha256Hex } from "../util/tokens.ts";
import type { UserStore } from "./users.ts";

interface SessionRow {
  userId: string;
  expiresAt: number;
}

export class SessionStore {
  private rows = new Map<string, SessionRow>();

  constructor(private readonly clock: Clock, users?: UserStore) {
    users?.onPasswordChanged((userId) => this.revokeAllForUser(userId));
  }

  create(userId: string): string {
    const token = randomToken();
    this.rows.set(sha256Hex(token), { userId, expiresAt: this.clock.now() + config.sessionTtlMs });
    return token;
  }

  get(token: string): string | undefined {
    const row = this.rows.get(sha256Hex(token));
    if (!row) return undefined;
    if (row.expiresAt <= this.clock.now()) {
      this.rows.delete(sha256Hex(token));
      return undefined;
    }
    return row.userId;
  }

  revoke(token: string): void {
    this.rows.delete(sha256Hex(token));
  }

  revokeAllForUser(userId: string): number {
    let n = 0;
    for (const [key, row] of this.rows) {
      if (row.userId === userId) {
        this.rows.delete(key);
        n++;
      }
    }
    return n;
  }
}
