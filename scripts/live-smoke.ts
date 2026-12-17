import { defaultCatalog } from "../src/tools/catalog.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compile, compilePrefix } from "../src/context/compiler.ts";
import { openLog, type LogEvent } from "../src/core/event-log.ts";
import { defaultStateDir } from "../src/core/state-dir.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { assembleResponse } from "../src/providers/assemble.ts";
import { newSessionId, type DialectProfile } from "../src/providers/profiles.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { auditRun } from "../src/runtime/cli.ts";
import { loadCliOperatorConfig } from "../src/runtime/operator-setup.ts";
import { loadRegistryPriceCatalog, profileFor, resolveNamedProvider } from "../src/runtime/provider-registry.ts";
import { createRegistry } from "../src/tools/registry.ts";
import {
  hasToolSuccess,
  readSpendFile,
  summarizeTask,
  writeJsonAtomic,
  type LiveSmokeReport,
  type LiveSmokeTaskReport,
  type ProviderErrorRecord,
} from "./live-smoke-report.ts";

export type { LiveSmokeReport, LiveSmokeTaskReport, LiveSpendFile, ProviderErrorRecord, SpendEntry } from "./live-smoke-report.ts";

export const READ_NOTE_TOKEN = "ZEBRA-QUARRY-7492";
export const COMPACT_FACT_TOKEN = "AMBER-FOX-318";

export interface LiveSmokeOptions {
  argv?: readonly string[];
  provider?: string;
  model?: string;
  capUsd?: number;
  stateDir?: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  random?: () => number;
  writeOut?: (text: string) => void;
  writeErr?: (line: string) => void;
}

export interface LiveSmokeResult {
  exitCode: number;
  message?: string;
  report?: LiveSmokeReport;
}

const READ_ENVELOPE = {
  allowedTools: ["current_time", "read_file"] as const,
  maxEffectClass: "read" as const,
  allowOutsideRoot: false,
};

function parseArgs(argv: readonly string[]): { provider?: string; model?: string; capUsd?: number; stateDir?: string } {
  const out: { provider?: string; model?: string; capUsd?: number; stateDir?: string } = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const eq = a.indexOf("=");
    const flag = eq >= 0 ? a.slice(0, eq) : a;
    const val = eq >= 0 ? a.slice(eq + 1) : argv[i + 1];
    const take = () => {
      if (val === undefined) throw new Error(`missing value for ${flag}`);
      if (eq < 0) i++;
      return val;
    };
    if (flag === "--provider") out.provider = take();
    else if (flag === "--model") out.model = take();
    else if (flag === "--state-dir") out.stateDir = take();
    else if (flag === "--cap-usd") out.capUsd = Number(take());
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

function observeProvider(provider: Provider, errors: ProviderErrorRecord[]): Provider {
  return {
    id: provider.id,
    capabilities: provider.capabilities,
    async *send(req, signal): AsyncIterable<StreamEvent> {
      for await (const ev of provider.send(req, signal)) {
        if (ev.type === "error") {
          errors.push({
            kind: ev.kind,
            ...(ev.status !== undefined ? { status: ev.status } : {}),
            message: ev.message,
          });
        }
        yield ev;
      }
    },
  };
}

export async function runLiveSmoke(opts: LiveSmokeOptions = {}): Promise<LiveSmokeResult> {
  const env = opts.env ?? process.env;
  const writeOut = opts.writeOut ?? ((text: string) => console.log(text));
  const writeErr = opts.writeErr ?? ((line: string) => console.error(line));
  const nowMs = opts.nowMs ?? Date.now;
  const random = opts.random ?? Math.random;

  if (env.HARNESS_LIVE !== "1") {
    const message = "HARNESS_LIVE=1 is required to run live-smoke";
    writeErr(message);
    return { exitCode: 2, message };
  }

  let parsed: ReturnType<typeof parseArgs> = {};
  try {
    if (opts.argv) parsed = parseArgs(opts.argv);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    writeErr(message);
    return { exitCode: 2, message };
  }

  const providerName = opts.provider ?? parsed.provider ?? "opencode-go";
  const modelOverride = opts.model ?? parsed.model;
  const capUsd = opts.capUsd ?? parsed.capUsd ?? (env.HARNESS_LIVE_CAP_USD !== undefined ? Number(env.HARNESS_LIVE_CAP_USD) : 2);
  if (!Number.isFinite(capUsd) || capUsd < 0) {
    const message = `invalid spend cap: ${String(capUsd)}`;
    writeErr(message);
    return { exitCode: 2, message };
  }
  const stateDir = resolve(opts.stateDir ?? parsed.stateDir ?? defaultStateDir());

  const tempBase = mkdtempSync(join(tmpdir(), "lma-live-smoke-"));
  try {
    const initRoot = join(tempBase, "init");
    mkdirSync(initRoot, { recursive: true });
    const op = loadCliOperatorConfig(stateDir, initRoot, defaultCatalog().knownTools);
    for (const w of op.warnings) writeErr(w);

    const cfg = op.providers && Object.hasOwn(op.providers, providerName) ? op.providers[providerName] : undefined;
    let baseProfile: DialectProfile;
    try {
      baseProfile = profileFor(providerName, cfg);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      writeErr(message);
      return { exitCode: 2, message };
    }
    const apiKey = (baseProfile.apiKeyEnv ? env[baseProfile.apiKeyEnv] : undefined) || cfg?.apiKey;
    if (baseProfile.keyRequired && !apiKey) {
      const message = `missing API key for ${providerName}: set ${baseProfile.apiKeyEnv ?? `providers.${providerName}.apiKey`}`;
      writeErr(message);
      return { exitCode: 2, message };
    }

    const spendPath = join(stateDir, "live-spend.json");
    let spend: ReturnType<typeof readSpendFile>;
    try {
      spend = readSpendFile(spendPath);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      writeErr(message);
      return { exitCode: 2, message };
    }
    if (spend.totalUsd >= capUsd) {
      const message = `spend cap reached: totalUsd=${spend.totalUsd} >= cap=${capUsd}`;
      writeErr(message);
      return { exitCode: 3, message };
    }

    const catalog = loadRegistryPriceCatalog({
      stateDir,
      pricing: env.HARNESS_DISABLE_PRICE_FETCH === "1" ? { ...op.pricing, fetch: false } : op.pricing,
      ...(opts.fetchImpl ? { fetch: opts.fetchImpl } : {}),
      nowMs,
      writeErr,
    });

    let named: ReturnType<typeof resolveNamedProvider>;
    try {
      named = resolveNamedProvider(providerName, op.providers, {
        catalog,
        pricing: op.pricing,
        stateDir,
        writeErr,
        ...(modelOverride ? { model: modelOverride } : {}),
        env,
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        nowMs,
        random,
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      writeErr(message);
      return { exitCode: 2, message };
    }
    if (!named) {
      const message = `missing API key for ${providerName}: set ${baseProfile.apiKeyEnv ?? `providers.${providerName}.apiKey`}`;
      writeErr(message);
      return { exitCode: 2, message };
    }

    const model = modelOverride ?? named.model ?? named.profile.defaultModel;

    const reachErrors: ProviderErrorRecord[] = [];
    const reachProvider = observeProvider(named.provider, reachErrors);
    const reachReq = compile(
      compilePrefix(createRegistry([])),
      [{ kind: "user_text", text: "Reply with the single word: ok" }],
      { passBack: named.provider.capabilities.passBack, profile: named.profile, ...(model ? { model } : {}) },
    );
    if (named.profile.sessionHeader) {
      reachReq.headers = { ...reachReq.headers, [named.profile.sessionHeader]: newSessionId(random) };
    }

    let reachCost: number | null = null;
    try {
      const resp = await assembleResponse(reachProvider.send(reachReq, AbortSignal.timeout(30_000)), { toolNames: [] });
      if (resp.usage) {
        if (typeof resp.usage.priceUsd === "number" && Number.isFinite(resp.usage.priceUsd)) reachCost = resp.usage.priceUsd;
        else if (typeof resp.usage.providerCostUsd === "number" && Number.isFinite(resp.usage.providerCostUsd) && named.profile.reportsPrice) {
          reachCost = resp.usage.providerCostUsd;
        }
      }
      if (resp.error) {
        if (reachCost !== null) {
          mkdirSync(stateDir, { recursive: true });
          spend.totalUsd += reachCost;
          spend.runs.push({ at: new Date(nowMs()).toISOString(), provider: providerName, model: model ?? "", task: "reachability", costUsd: reachCost });
          writeJsonAtomic(spendPath, spend);
        }
        const hint = providerName === "opencode-go" ? ' (hint: ensure "Global" is enabled under Settings › Privacy › Regions)' : "";
        const message = `reachability failed (${resp.error.kind}): ${resp.error.message}${hint}`;
        writeErr(message);
        return { exitCode: 4, message };
      }
    } catch (e) {
      const hint = providerName === "opencode-go" ? ' (hint: ensure "Global" is enabled under Settings › Privacy › Regions)' : "";
      const message = `reachability failed (network): ${e instanceof Error ? e.message : String(e)}${hint}`;
      writeErr(message);
      return { exitCode: 4, message };
    }

    mkdirSync(stateDir, { recursive: true });
    let spentThisRunUsd = 0;
    const recordSpend = (task: string, costUsd: number | null) => {
      if (costUsd !== null && Number.isFinite(costUsd)) {
        spend.totalUsd += costUsd;
        spentThisRunUsd += costUsd;
      }
      spend.runs.push({ at: new Date(nowMs()).toISOString(), provider: providerName, model: model ?? "", task, costUsd });
      writeJsonAtomic(spendPath, spend);
    };
    recordSpend("reachability", reachCost);

    let capMessage: string | undefined;
    let unknownCostStopped = reachCost === null;

    const iso = new Date(nowMs()).toISOString();
    const stamp = iso.replace(/[:.]/g, "-");
    const db = openLog(join(stateDir, "harness.db"));
    const tasks: LiveSmokeTaskReport[] = [];

    // Hex groups cost about twice the real tokens per byte of prose, so compaction fires on a real tokenizer while the byte estimate stays put.
    const pad = Array.from({ length: 60 }, (_, i) =>
      Array.from({ length: 8 }, (_, j) => (((i * 8 + j + 1) * 2654435761) % 4294967296).toString(16).padStart(8, "0").slice(0, 5)).join(" "),
    ).join("\n");
    const taskDefs: {
      id: string;
      prompt: string;
      profile: DialectProfile;
      seed: (dir: string) => void;
      pass: (text: string, events: readonly LogEvent[], audit: ReturnType<typeof auditRun>) => boolean;
    }[] = [
      {
        id: "tool_call",
        prompt: "What is the current UTC time? Use the tool.",
        profile: named.profile,
        seed: () => {},
        pass: (_t, events) => hasToolSuccess(events, "current_time"),
      },
      {
        id: "read_and_answer",
        prompt: "Read notes.txt using read_file and include the exact token inside it in your final answer.",
        profile: named.profile,
        seed: (dir) => {
          writeFileSync(join(dir, "notes.txt"), `Vault token: ${READ_NOTE_TOKEN}\n`, "utf8");
        },
        pass: (text, events) => hasToolSuccess(events, "read_file") && text.includes(READ_NOTE_TOKEN),
      },
      {
        id: "compaction",
        prompt:
          "Read file1.txt, then file2.txt, then file3.txt one file per turn (call read_file only once per turn). After reading all three, state the lighthouse beacon code from file1.txt.",
        profile: { ...named.profile, governor: { ...named.profile.governor, effectiveWindow: 8_800 } },
        seed: (dir) => {
          writeFileSync(join(dir, "file1.txt"), `Lighthouse beacon code: ${COMPACT_FACT_TOKEN}\n${pad}`, "utf8");
          writeFileSync(join(dir, "file2.txt"), `Harbor report section 2.\n${pad}`, "utf8");
          writeFileSync(join(dir, "file3.txt"), `Weather station section 3.\n${pad}`, "utf8");
        },
        pass: (text, _events, audit) => audit.compactions.ok >= 1 && audit.compactions.failed === 0 && text.includes(COMPACT_FACT_TOKEN),
      },
    ];

    try {
      for (const t of taskDefs) {
        if (unknownCostStopped) break;
        if (spend.totalUsd >= capUsd) {
          capMessage = `spend cap reached: totalUsd=${spend.totalUsd} >= cap=${capUsd}`;
          writeErr(capMessage);
          break;
        }
        const taskDir = join(tempBase, t.id);
        mkdirSync(taskDir, { recursive: true });
        t.seed(taskDir);

        const taskErrors: ProviderErrorRecord[] = [];
        const seq = (db.query("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n;
        const runId = `live-smoke-${t.id}-${stamp}-${seq}`;
        const manifest = buildReActGraph({
          id: `live-smoke-${t.id}`,
          tier: "direct",
          declaredEffectClass: "read",
          maxIterations: 10,
          prompt: t.prompt,
          planEnvelope: { allowedTools: [...READ_ENVELOPE.allowedTools], maxEffectClass: READ_ENVELOPE.maxEffectClass, allowOutsideRoot: READ_ENVELOPE.allowOutsideRoot },
        });
        const out = await runGraph(db, runId, manifest, {
          mode: "build",
          projectRoot: taskDir,
          stateDir,
          provider: observeProvider(named.provider, taskErrors),
          profile: t.profile,
          ...(model ? { model } : {}),
          maxCostUsd: capUsd - spend.totalUsd,
          random,
        });
        const summary = summarizeTask(t.id, runId, out, db, stateDir, taskErrors, t.pass);
        tasks.push(summary);
        recordSpend(t.id, summary.costUsd);
        if (summary.costUnknown) {
          unknownCostStopped = true;
          break;
        }
      }
    } finally {
      db.close();
    }

    const report: LiveSmokeReport = {
      at: iso,
      provider: providerName,
      model: model ?? null,
      reachability: { ok: true, costUsd: reachCost },
      tasks,
      totals: {
        spentThisRunUsd,
        totalUsdAfter: spend.totalUsd,
        capUsd,
      },
    };
    const reportDir = join(stateDir, "live-smoke");
    mkdirSync(reportDir, { recursive: true });
    writeJsonAtomic(join(reportDir, `${stamp}.json`), report);
    writeOut(JSON.stringify(report, null, 2));
    if (capMessage) return { exitCode: 3, message: capMessage, report };
    return { exitCode: !unknownCostStopped && tasks.every((t) => t.pass) ? 0 : 1, report };
  } finally {
    rmSync(tempBase, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  runLiveSmoke({ argv: process.argv.slice(2) })
    .then((res) => process.exit(res.exitCode))
    .catch((e) => {
      console.error(e instanceof Error ? e.message : String(e));
      process.exit(1);
    });
}
