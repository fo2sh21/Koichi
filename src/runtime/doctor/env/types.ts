import type { DaemonLogView } from "../../../daemon/daemon-log.ts";
import type { ServerListing } from "../../../index/lsp/resolve.ts";
import type { WindowView } from "./windows.ts";

export type EnvLevel = "ok" | "warn" | "error";

export type EnvGroup = "terminal" | "daemon" | "setup";

export interface EnvCheck {
  group: EnvGroup;
  level: EnvLevel;
  code: string;
  message: string;
  fix?: string;
}

export type UnicodeProbeResult = "wide" | "narrow" | "timeout";

export interface DaemonLockState {
  present: boolean;
  path: string;
  endpoint: string | null;
  pid: number | null;
  alive: boolean;
  corrupt: boolean;
}

export interface DaemonPing {
  attempted: boolean;
  ok: boolean;
  latencyMs: number | null;
  error: string | null;
}

export interface StoredClient {
  clientId: string;
  name: string;
  publicKey: string;
}

export interface ClientConsistency {
  storeError: string | null;
  storePath: string;
  store: StoredClient[];
  pairedLive: StoredClient[];
  pairedIds: Set<string>;
  logError: string | null;
  logUnavailable: boolean;
}

export interface OperatorConfigView {
  found: boolean;
  path: string;
  parseError: string | null;
  providers: string[];
  defaultSpec: string | null;
}

export interface SpawnResult {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error: string | null;
}

export interface SpawnOptions {
  timeoutMs: number;
  cwd?: string;
}

export interface OpenTuiProbe {
  cmd: string;
  args: string[];
  cwd: string;
}

export interface EnvContext {
  env: Record<string, string | undefined>;
  platform: string;
  isTTY: boolean;
  osRelease: string;
  versions: { bun: string | null; node: string | null };
  engines: { bun: string | null; node: string | null };
  stateDir: string;
  stateDirExists: boolean;
  stateDirMode: number | null;
  stateDirWritable: boolean;
  stateDirError: string | null;
  config: OperatorConfigView;
  keyPresent: (providerName: string) => boolean;
  keyEnvName: (providerName: string) => string | null;
  defaultModel: (providerName: string) => string | null;
  contextWindow?: (providerName: string) => WindowView | null;
  lock: DaemonLockState;
  ping: DaemonPing;
  daemonLog: DaemonLogView;
  clients: ClientConsistency;
  openTui: OpenTuiProbe | null;
  lsp?: {
    listings: ServerListing[];
    configured: string[];
    failed: { name: string; reason?: string; restarts: number }[];
  };
  spawn: (cmd: string, args: string[], opts: SpawnOptions) => SpawnResult;
  now: () => number;
  probeUnicode: () => Promise<UnicodeProbeResult>;
}
