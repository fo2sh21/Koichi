import type { EnvCheck, EnvContext, StoredClient } from "./types.ts";

export function runDaemonChecks(ctx: EnvContext): EnvCheck[] {
  const checks: EnvCheck[] = [];
  const lock = ctx.lock;
  if (!lock.present) {
    checks.push({
      group: "daemon",
      level: "ok",
      code: "daemon-absent",
      message: "not running for this state dir (auto-starts on demand)",
    });
  } else if (lock.corrupt) {
    checks.push({
      group: "daemon",
      level: "error",
      code: "daemon-lock-corrupt",
      message: `lock file unreadable at ${lock.path}`,
      fix: `remove ${lock.path}; the daemon recreates it on start`,
    });
  } else if (!lock.alive) {
    checks.push({
      group: "daemon",
      level: "warn",
      code: "daemon-stale-lock",
      message: `stale lock for pid ${lock.pid ?? "unknown"} (process gone)`,
      fix: `remove ${lock.path}; the daemon recreates it on start`,
    });
  } else if (!ctx.ping.attempted) {
    checks.push({
      group: "daemon",
      level: "ok",
      code: "daemon-running",
      message: `running (pid ${lock.pid}, endpoint ${lock.endpoint ?? "unknown"})`,
    });
  } else if (ctx.ping.ok) {
    checks.push({
      group: "daemon",
      level: "ok",
      code: "daemon-ping",
      message: `running (pid ${lock.pid}, ping ${ctx.ping.latencyMs ?? "?"} ms)`,
    });
  } else {
    checks.push({
      group: "daemon",
      level: "error",
      code: "daemon-ping-failed",
      message: `lock claims pid ${lock.pid} but ping failed: ${ctx.ping.error ?? "unknown error"}`,
      fix: `read ${ctx.daemonLog.path}; remove ${lock.path} if the process is gone`,
    });
  }
  checks.push(...runDaemonLogChecks(ctx), ...runClientConsistencyChecks(ctx));
  return checks;
}

function runDaemonLogChecks(ctx: EnvContext): EnvCheck[] {
  const { path, recentErrors, lastError } = ctx.daemonLog;
  if (!lastError) return [];
  const summary = lastError.msg.split("\n")[0]!.slice(0, 200);
  return [
    {
      group: "daemon",
      level: "warn",
      code: "daemon-log-errors",
      message: `${recentErrors} ${recentErrors === 1 ? "error" : "errors"} logged in the last 24 hours, last at ${lastError.t}: ${summary}`,
      fix: `read ${path}`,
    },
  ];
}

function eventKey(clientId: string, publicKey: string): string {
  return `${clientId}:${publicKey}`;
}

export function runClientConsistencyChecks(ctx: EnvContext): EnvCheck[] {
  const c = ctx.clients;
  if (c.storeError !== null) {
    return [
      {
        group: "daemon",
        level: "error",
        code: "clients-store-unreadable",
        message: `store unreadable: ${c.storeError}`,
        fix: `check permissions on ${c.storePath}; the daemon recreates it on pair`,
      },
    ];
  }
  const liveKeys = new Set(c.pairedLive.map((r: StoredClient) => eventKey(r.clientId, r.publicKey)));
  const out: EnvCheck[] = [];
  if (c.logError !== null && !c.logUnavailable) {
    out.push({
      group: "daemon",
      level: "error",
      code: "clients-log-unreadable",
      message: `event log unreadable: ${c.logError}`,
      fix: "check the database file is readable and not locked",
    });
    return out;
  }
  if (c.logUnavailable) {
    out.push({
      group: "daemon",
      level: "warn",
      code: "clients-log-unavailable",
      message: "pairing events unavailable (old database); store check skipped",
      fix: "restart the daemon once to create the client event log",
    });
    out.push({
      group: "daemon",
      level: "ok",
      code: "clients-store",
      message: `${c.store.length} stored (log check skipped)`,
    });
    return out;
  }
  for (const r of c.store) {
    if (!liveKeys.has(eventKey(r.clientId, r.publicKey))) {
      out.push({
        group: "daemon",
        level: "error",
        code: "clients-store-mismatch",
        message: `stored client '${r.name}' has no live client.paired event`,
        fix: `run 'koichi clients revoke ${r.name}' and re-pair it`,
      });
    }
  }
  const storedIds = new Set(c.store.map((r) => r.clientId));
  for (const id of c.pairedIds) {
    if (!storedIds.has(id)) {
      out.push({
        group: "daemon",
        level: "warn",
        code: "clients-missing-from-store",
        message: `log pairs client '${id}' missing from the store (daemon will refuse it)`,
        fix: "re-pair the client",
      });
    }
  }
  if (out.length === 0) {
    out.push({
      group: "daemon",
      level: "ok",
      code: "clients-consistent",
      message:
        c.store.length === 0
          ? "none paired yet, store consistent with log"
          : `stored ${c.store.length}, consistent with log`,
    });
  }
  return out;
}
