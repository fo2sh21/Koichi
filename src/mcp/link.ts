import type { JSONRPCMessage, Transport } from "@modelcontextprotocol/client";
import type { CallLimits } from "../outside/process.ts";

/** What the MCP client needs from a connection, whether the server is a program here or an HTTPS address. */
export interface McpLink extends Transport {
  /** Called once a message may have reached the server. For HTTP: right before the request is sent. */
  onMessageWritten?: (message: JSONRPCMessage) => void;
  readonly closed: boolean;
  readonly closeReason: string | null;
  ready(): void;
  watchCall<T>(answer: Promise<T>, limits: CallLimits): Promise<T>;
  terminate(why?: string): Promise<void>;
}

/** One request, never following a redirect: a 3xx answer comes back as it is, for the caller to decide. */
export type CheckedFetch = (url: string | URL, init?: RequestInit) => Promise<Response>;

/** The login of one server. Nothing here opens a browser. */
export interface McpLogin {
  /** The current access value, renewed first when it is about to expire; undefined when there is no login. */
  access(): Promise<string | undefined>;
  /** After a 401: renews once, or throws McpNeedsLogin. */
  renew(): Promise<void>;
}

/** The system keychain, or a stand-in in tests. Every method throws when there is no working keychain. */
export interface KeychainStore {
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<boolean>;
}

export class McpNeedsLogin extends Error {
  readonly server: string;

  constructor(server: string, message = `Server "${server}" needs you to log in: run "koichi mcp login ${server}".`) {
    super(message);
    this.name = "McpNeedsLogin";
    this.server = server;
  }
}
