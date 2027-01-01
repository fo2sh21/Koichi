import { spawnSync } from "node:child_process";
import { isCompiled } from "../../compiled.ts";
import { KOICHI_ENGINES } from "../../version.ts";
import { existsSync, lstatSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { release } from "node:os";
import { dirname, join, resolve } from "node:path";
import { connect } from "node:net";
import { USER_CONFIG_ENV } from "../../../core/app-name.ts";
import { existingStateSubdir, isLockProcessRecordAlive } from "../../../core/state-dir.ts";
import { effectiveCodeGraph } from "../../../config/code-graph-config.ts";
import { status as lspStatus } from "../../../index/lsp/manager.ts";
import { listServers } from "../../../index/lsp/resolve.ts";
import { readConfigFile, type OperatorConfig, type ProviderConfig } from "../../../config/operator.ts";
import { loadOperatorConfig } from "../../../config/trust.ts";
import { readDaemonLog } from "../../../daemon/daemon-log.ts";
import { pairedKeyMatches } from "../../../daemon/auth/handshake.ts";
import { scrubSecrets } from "../../../core/event-log.ts";
import { windowView } from "./windows.ts";
import type { DialectProfile } from "../../../providers/profiles.ts";
import { profileFor as registryProfileFor, splitSpec } from "../../provider-registry.ts";
import type { SqlDb } from "../../../core/sqlite.ts";
import type {
  ClientConsistency,
  DaemonLockState,
  DaemonPing,
  EnvContext,
  OpenTuiProbe,
  OperatorConfigView,
  SpawnResult,
  StoredClient,
} from "./types.ts";

const CLIENTS_RUN_ID = "daemon-clients";
const PING_TIMEOUT_MS = 1500;

export function userConfigPathFor(stateDir: string): string {
  return process.env[USER_CONFIG_ENV] || join(dirname(resolve(stateDir)), "config.json");
}

function realSpawn(cmd: string, args: string[], opts: { timeoutMs: number; cwd?: string }): SpawnResult {
  try {
    const r = spawnSync(cmd, args, {
      encoding: "utf8",
      timeout: opts.timeoutMs,
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      windowsHide: true,
    });
    return {
      status: r.status,
      stdout: typeof r.stdout === "string" ? r.stdout : "",
      stderr: typeof r.stderr === "string" ? r.stderr : "",
      timedOut: (r as { error?: NodeJS.ErrnoException }).error?.code === "ETIMEDOUT",
      error: r.error ? String((r.error as Error).message ?? r.error) : null,
    };
  } catch (e) {
    return { status: null, stdout: "", stderr: "", timedOut: false, error: e instanceof Error ? e.message : String(e) };
  }
}

function readLock(stateDir: string): DaemonLockState {
  const locksDir = existingStateSubdir(stateDir, "locks");
  const lockPath = locksDir ? join(locksDir, "daemon.lock") : join(resolve(stateDir), "locks", "daemon.lock");
  if (!locksDir) return { present: false, path: lockPath, endpoint: null, pid: null, alive: false, corrupt: false };
  let raw: string;
  try {
    raw = readFileSync(lockPath, "utf8");
  } catch {
    return { present: false, path: lockPath, endpoint: null, pid: null, alive: false, corrupt: false };
  }
  try {
    const record = JSON.parse(raw) as { pid?: unknown; endpoint?: unknown; bootId?: unknown; bootEpochMs?: unknown };
    if (typeof record.pid !== "number" || typeof record.endpoint !== "string") {
      return { present: true, path: lockPath, endpoint: null, pid: null, alive: false, corrupt: true };
    }
    const alive = isLockProcessRecordAlive(record as { pid: number; bootId?: string; bootEpochMs?: number });
    return { present: true, path: lockPath, endpoint: record.endpoint, pid: record.pid, alive, corrupt: false };
  } catch {
    return { present: true, path: lockPath, endpoint: null, pid: null, alive: false, corrupt: true };
  }
}

function pingEndpoint(endpoint: string | null): Promise<DaemonPing> {
  if (!endpoint) return Promise.resolve({ attempted: false, ok: false, latencyMs: null, error: null });
  return new Promise((resolve) => {
    const started = Date.now();
    let done = false;
    const finish = (ping: DaemonPing): void => {
      if (done) return;
      done = true;
      try {
        socket.destroy();
      } catch {}
      resolve(ping);
    };
    const socket = connect(endpoint);
    const timer = setTimeout(() => {
      finish({ attempted: true, ok: false, latencyMs: null, error: `no response within ${PING_TIMEOUT_MS} ms` });
    }, PING_TIMEOUT_MS);
    timer.unref?.();
    socket.once("connect", () => {
      clearTimeout(timer);
      finish({ attempted: true, ok: true, latencyMs: Date.now() - started, error: null });
    });
    socket.once("error", (e) => {
      clearTimeout(timer);
      finish({ attempted: true, ok: false, latencyMs: null, error: e instanceof Error ? e.message : String(e) });
    });
  });
}

export function readClientConsistency(stateDir: string, db: SqlDb): ClientConsistency {
  const storePath = join(resolve(stateDir), "clients.json");
  let store: StoredClient[] = [];
  let storeError: string | null = null;
  if (existsSync(storePath)) {
    try {
      const raw = JSON.parse(readFileSync(storePath, "utf8")) as unknown;
      if (!Array.isArray(raw)) throw new Error("client store is not an array");
      store = raw as StoredClient[];
    } catch (e) {
      storeError = e instanceof Error ? e.message : String(e);
    }
  }
  if (storeError !== null) {
    return { storeError, storePath, store: [], pairedLive: [], pairedIds: new Set(), logError: null, logUnavailable: false };
  }
  let rows: { kind: string; payload: string }[];
  try {
    rows = db.query(`SELECT kind, payload FROM events WHERE run_id = ? ORDER BY seq ASC`).all(CLIENTS_RUN_ID) as {
      kind: string;
      payload: string;
    }[];
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (/no such table/i.test(message)) {
      return { storeError: null, storePath, store, pairedLive: [], pairedIds: new Set(), logError: null, logUnavailable: true };
    }
    return { storeError: null, storePath, store, pairedLive: [], pairedIds: new Set(), logError: message, logUnavailable: false };
  }
  const live = new Map<string, StoredClient>();
  for (const row of rows) {
    let body: { clientId?: unknown; publicKey?: unknown; publicKeyFingerprint?: unknown; name?: unknown };
    try {
      body = JSON.parse(row.payload) as typeof body;
    } catch {
      continue;
    }
    if (typeof body.clientId !== "string") continue;
    if (row.kind === "client.paired" && typeof body.publicKey === "string") {
      const stored = store.find((r) => r.clientId === body.clientId);
      live.set(body.clientId, {
        clientId: body.clientId,
        name: typeof body.name === "string" ? body.name : body.clientId,
        publicKey: stored && pairedKeyMatches(body, stored.publicKey) ? stored.publicKey : body.publicKey,
      });
    } else if (row.kind === "client.revoked") {
      live.delete(body.clientId);
    }
  }
  return {
    storeError: null,
    storePath,
    store,
    pairedLive: [...live.values()],
    pairedIds: new Set(live.keys()),
    logError: null,
    logUnavailable: false,
  };
}

function readConfigView(configPath: string): OperatorConfigView {
  if (!existsSync(configPath)) {
    return { found: false, path: configPath, parseError: null, providers: [], defaultSpec: null };
  }
  try {
    const file = readConfigFile(configPath);
    if (!file) return { found: false, path: configPath, parseError: null, providers: [], defaultSpec: null };
    return {
      found: true,
      path: configPath,
      parseError: null,
      providers: Object.keys(file.config.providers ?? {}),
      defaultSpec: file.config.provider ?? null,
    };
  } catch (e) {
    return {
      found: true,
      path: configPath,
      parseError: e instanceof Error ? e.message : String(e),
      providers: [],
      defaultSpec: null,
    };
  }
}

function probeStateDir(stateDir: string): Pick<EnvContext, "stateDirExists" | "stateDirMode" | "stateDirWritable" | "stateDirError"> {
  const resolved = resolve(stateDir);
  if (!existsSync(resolved)) {
    return { stateDirExists: false, stateDirMode: null, stateDirWritable: false, stateDirError: "directory does not exist" };
  }
  let mode: number | null = null;
  try {
    const st = lstatSync(resolved);
    if (!st.isDirectory()) {
      return { stateDirExists: true, stateDirMode: null, stateDirWritable: false, stateDirError: "not a directory" };
    }
    mode = st.mode;
  } catch (e) {
    return {
      stateDirExists: true,
      stateDirMode: null,
      stateDirWritable: false,
      stateDirError: e instanceof Error ? e.message : String(e),
    };
  }
  const probe = join(resolved, `.doctor-write-${process.pid}-${Date.now()}`);
  try {
    writeFileSync(probe, "ok", "utf8");
    unlinkSync(probe);
    return { stateDirExists: true, stateDirMode: mode, stateDirWritable: true, stateDirError: null };
  } catch (e) {
    try {
      unlinkSync(probe);
    } catch {}
    return {
      stateDirExists: true,
      stateDirMode: mode,
      stateDirWritable: false,
      stateDirError: e instanceof Error ? e.message : String(e),
    };
  }
}

function detectNode(spawn: EnvContext["spawn"]): string | null {
  const r = spawn("node", ["--version"], { timeoutMs: 5000 });
  if (r.timedOut || r.status !== 0) return null;
  const v = r.stdout.trim();
  return v.length > 0 ? v : null;
}

function probeUnicodeReal(): Promise<"wide" | "narrow" | "timeout"> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    let settled = false;
    const finish = (r: "wide" | "narrow" | "timeout"): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        stdin.off("data", onData);
      } catch {}
      try {
        (stdin as unknown as { setRawMode?: (v: boolean) => void }).setRawMode?.(false);
      } catch {}
      try {
        stdin.pause();
      } catch {}
      resolve(r);
    };
    const timer = setTimeout(() => finish("timeout"), 300);
    const onData = (d: Buffer): void => {
      const m = /\[(\d+);(\d+)R/.exec(d.toString("utf8"));
      if (m) finish(Number(m[2]) >= 2 ? "wide" : "narrow");
    };
    try {
      if (!stdin.isTTY) {
        finish("timeout");
        return;
      }
      (stdin as unknown as { setRawMode: (v: boolean) => void }).setRawMode(true);
      stdin.resume();
      stdin.on("data", onData);
      stdout.write("Ｈ\x1b[6n");
    } catch {
      finish("timeout");
    }
  });
}

export interface RealEnvDeps {
  stateDir: string;
  harnessRoot: string;
  configPath?: string;
  projectRoot?: string;
  db: SqlDb;
}

export async function collectRealEnvContext(deps: RealEnvDeps): Promise<EnvContext> {
  const spawn = realSpawn;
  const now = (): number => Date.now();
  const env: Record<string, string | undefined> = { ...process.env };
  const configPath = deps.configPath ?? userConfigPathFor(deps.stateDir);
  let cfg = readConfigView(configPath);
  const providersByName: Record<string, ProviderConfig> = {};
  let fileConfig: OperatorConfig | undefined;
  if (cfg.parseError === null) {
    try {
      const file = readConfigFile(configPath);
      fileConfig = file?.config;
      if (file?.config.providers) {
        for (const [name, entry] of Object.entries(file.config.providers)) providersByName[name] = entry;
      }
    } catch {}
  }
  const projectRoot = deps.projectRoot;
  if (projectRoot !== undefined && cfg.parseError === null) {
    try {
      const loaded = loadOperatorConfig({ stateDir: deps.stateDir, projectRoot, userPath: configPath });
      fileConfig = loaded.config;
      for (const name of Object.keys(providersByName)) delete providersByName[name];
      if (loaded.config.providers) {
        for (const [name, entry] of Object.entries(loaded.config.providers)) providersByName[name] = entry;
      }
      cfg = {
        ...cfg,
        providers: Object.keys(loaded.config.providers ?? {}),
        defaultSpec: loaded.config.provider ?? null,
      };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      cfg = { ...cfg, parseError: String(scrubSecrets(message)) };
    }
  }
  const providerConfig = (name: string): ProviderConfig | undefined =>
    Object.hasOwn(providersByName, name) ? providersByName[name] : undefined;
  const profileFor = (name: string): DialectProfile | null => {
    try {
      return registryProfileFor(name, providerConfig(name));
    } catch {
      return null;
    }
  };
  const keyEnvName = (name: string): string | null => profileFor(name)?.apiKeyEnv ?? null;
  const keyPresent = (name: string): boolean => {
    const profile = profileFor(name);
    if (!profile) return false;
    const entry = providerConfig(name);
    if (entry?.apiKey) return true;
    const envName = profile.apiKeyEnv;
    return envName ? (env[envName] ?? "").length > 0 : false;
  };
  const defaultSpec = fileConfig?.provider ? splitSpec(fileConfig.provider) : null;
  const defaultModel = (name: string): string | null => {
    if (defaultSpec && defaultSpec.name === name && defaultSpec.model) return defaultSpec.model;
    if (name === "opencode-go" && env.OPENCODE_GO_MODEL) return env.OPENCODE_GO_MODEL;
    const entry = providerConfig(name);
    if (entry?.model) return entry.model;
    return profileFor(name)?.defaultModel ?? null;
  };
  const lock = readLock(deps.stateDir);
  const ping = lock.present && lock.alive ? await pingEndpoint(lock.endpoint) : { attempted: false, ok: false, latencyMs: null as number | null, error: null as string | null };
  const clients = readClientConsistency(deps.stateDir, deps.db);
  const tuiDir = join(deps.harnessRoot, "packages", "tui");
  const openTui: OpenTuiProbe | null = isCompiled()
    ? null
    : {
        cmd: process.execPath,
        args: ["-e", 'await import("@opentui/core"); console.log("opentui-ok")'],
        cwd: existsSync(tuiDir) ? tuiDir : deps.harnessRoot,
      };
  const bunVersion = process.versions.bun ?? null;
  return {
    env,
    platform: process.platform,
    isTTY: process.stdout.isTTY ?? false,
    osRelease: release(),
    versions: { bun: bunVersion, node: detectNode(spawn) },
    engines: KOICHI_ENGINES,
    stateDir: resolve(deps.stateDir),
    ...probeStateDir(deps.stateDir),
    config: cfg,
    keyPresent,
    keyEnvName,
    defaultModel,
    contextWindow: (name: string) => {
      const profile = profileFor(name);
      return profile ? windowView(deps.stateDir, fileConfig, profile, name, defaultModel(name)) : null;
    },
    lock,
    ping,
    daemonLog: readDaemonLog(deps.stateDir, now()),
    clients,
    openTui,
    lsp: (() => {
      const lspCfg = effectiveCodeGraph(fileConfig?.codeGraph, fileConfig?.codeMode).lsp;
      const rootForLsp = projectRoot ?? process.cwd();
      return {
        listings: listServers(lspCfg, { projectRoot: rootForLsp, env }),
        configured: Object.keys(lspCfg.servers),
        failed: lspStatus()
          .filter((s) => s.state === "failed")
          .map((s) => ({
            name: s.name,
            restarts: s.restarts,
            ...(s.lastError !== undefined ? { reason: s.lastError } : {}),
          })),
      };
    })(),
    spawn,
    now,
    probeUnicode: probeUnicodeReal,
  };
}

export function tmpStateDirForTests(): string {
  return join(tmpdir(), `lma-doctor-env-${process.pid}-${Date.now()}`);
}
