import type { ClientKind, Scope } from "../protocol/common.ts";
import type { Credential } from "../daemon/auth/credential.ts";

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

export interface ClientAuth {
  readonly clientId: string;
  readonly scopes: Scope[];
  readonly projects: string[];
}

export type ConnectCredential = Credential | (() => Promise<Credential | null>);

export interface ConnectOptions {
  readonly credential?: ConnectCredential;
  readonly allowUnidentifiedDaemon?: boolean;
}

export interface DaemonClient {
  readonly hello: Record<string, unknown>;
  readonly auth: ClientAuth | null;
  request<T = unknown>(method: string, params: unknown): Promise<T>;
  notifications(): AsyncIterable<Notification>;
  closed: Promise<void>;
  close(): Promise<void>;
}
