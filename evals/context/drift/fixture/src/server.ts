import { requireSession, Unauthorized } from "./auth/middleware.ts";
import { SessionStore } from "./auth/sessions.ts";
import { UserStore } from "./auth/users.ts";
import type { Mailer } from "./mail/mailer.ts";
import type { Clock } from "./util/clock.ts";

export interface AppDeps {
  users: UserStore;
  sessions: SessionStore;
  mailer: Mailer;
  clock: Clock;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

export function createApp(deps: AppDeps): (req: Request) => Promise<Response> {
  return async (req) => {
    const url = new URL(req.url);
    try {
      if (req.method === "POST" && url.pathname === "/login") {
        const { email, password } = (await req.json()) as { email: string; password: string };
        const user = deps.users.verifyPassword(email, password);
        if (!user) return json({ error: "invalid_credentials" }, 401);
        return json({ token: deps.sessions.create(user.id) });
      }
      if (req.method === "POST" && url.pathname === "/logout") {
        requireSession(deps.sessions, req);
        deps.sessions.revoke((req.headers.get("authorization") ?? "").slice(7));
        return json({ ok: true });
      }
      if (req.method === "GET" && url.pathname === "/me") {
        const userId = requireSession(deps.sessions, req);
        const user = deps.users.findById(userId);
        return json({ id: userId, email: user?.email });
      }
      return json({ error: "not_found" }, 404);
    } catch (e) {
      if (e instanceof Unauthorized) return json({ error: "unauthorized" }, 401);
      throw e;
    }
  };
}
