export function jsonRpcError(code: number, message: string): Error {
  return Object.assign(new Error(message), { code });
}
