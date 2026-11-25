import type { ClientKind } from "../protocol/common.ts";

export interface ClientInfo {
  name: string;
  version: string;
  kind: ClientKind;
}

export class ClientRpcError extends Error {
  code: number;
  data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "ClientRpcError";
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

export interface Notification {
  method: string;
  params: Record<string, unknown>;
}

export interface DaemonClient {
  readonly hello: Record<string, unknown>;
  request<T = unknown>(method: string, params: unknown): Promise<T>;
  notifications(): AsyncIterable<Notification>;
  closed: Promise<void>;
  close(): Promise<void>;
}
