import { METHOD_NOT_FOUND, type ConnectionContext } from "./connection.ts";
import type { DispatcherOptions } from "./dispatch.ts";
import type { SessionDeps } from "./sessions/turns.ts";

export async function handleFilesRead(method: string, _params: unknown, _ctx: ConnectionContext, _deps: SessionDeps, _opts: DispatcherOptions): Promise<unknown> {
  throw Object.assign(new Error(`method not implemented: ${method}`), { code: METHOD_NOT_FOUND });
}
