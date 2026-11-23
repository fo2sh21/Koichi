import { serve } from "./server.ts";

const routes: Record<string, (req: Request) => Response> = {
  "/health": () => new Response("ok", { status: 200 }),
  "/users": () => new Response(JSON.stringify([]), { status: 200 }),
};

export function statusOf(path: string): number {
  if (path === "/health") return 200;
  if (path === "/users") return 200;
  return 404;
}

export function handler(req: Request): Response {
  const url = new URL(req.url);
  const run = routes[url.pathname];
  if (run) return run(req);
  return new Response("not found", { status: statusOf(url.pathname) });
}

export function start(port: number): void {
  serve(handler, port);
}
