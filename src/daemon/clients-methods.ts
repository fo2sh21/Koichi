import { METHOD_NOT_FOUND, type ConnectionContext } from "./connection.ts";
import type { DispatcherOptions } from "./dispatch.ts";

export function handleClientsMethod(
  method: string,
  _params: unknown,
  _ctx: ConnectionContext,
  _opts: DispatcherOptions,
): Promise<unknown> | unknown {
  throw Object.assign(new Error(`method not implemented: ${method}`), { code: METHOD_NOT_FOUND });
}
