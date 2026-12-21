export const REPLAY_ARMS = ["nofold", "fold", "cards", "stale", "clean", "breaks", "gist", "trims", "best", "carry", "recall", "ranges", "listcheck", "ledger", "ledgerpin"] as const;
export type ReplayArm = (typeof REPLAY_ARMS)[number];
export interface ArmSetup {
  env: Record<string, string>;
  config: Record<string, unknown>;
}
export function armSetup(arm: ReplayArm, harnessRoot: string): ArmSetup {
  const preload = `--preload ${harnessRoot.replaceAll("\\", "/")}/evals/context/governor-preload.ts`;
  const table: Record<ReplayArm, ArmSetup> = {
    nofold: { env: { M6_EFFECTIVE_WINDOW: "1000000", BUN_OPTIONS: preload }, config: {} },
    fold: { env: {}, config: {} },
    cards: { env: {}, config: { codeGraph: { historyTools: true } } },
    stale: { env: {}, config: { codeGraph: { staleReads: true } } },
    clean: { env: {}, config: { codeGraph: { cleanFailures: true } } },
    breaks: { env: {}, config: { codeGraph: { breakPoints: true } } },
    gist: { env: { M6_GIST_CHECK: "1", BUN_OPTIONS: preload }, config: {} },
    trims: { env: {}, config: { codeGraph: { staleReads: true, cleanFailures: true, breakPoints: true } } },
    best: {
      env: { M6_GIST_CHECK: "1", BUN_OPTIONS: preload },
      config: { codeGraph: { staleReads: true, cleanFailures: true, breakPoints: true, historyTools: true } },
    },
    carry: { env: {}, config: { codeGraph: { carryReads: true } } },
    recall: { env: {}, config: { codeGraph: { historyTools: true, contextTools: true } } },
    ranges: { env: {}, config: { codeGraph: { foldRanges: true } } },
    listcheck: { env: {}, config: { codeGraph: { listCheck: true } } },
    ledger: { env: {}, config: { codeGraph: { historyTools: true, contextTools: true, ledger: true } } },
    ledgerpin: { env: {}, config: { codeGraph: { historyTools: true, contextTools: true, ledger: true, autoPin: true } } },
  };
  const setup = pinRecall(table[arm]);
  // Block 2 forces summaries for every arm; set per arm so the grader's own `bun test` runs without the preload.
  if (process.env["M6_COMPACT_TARGET_FRACTION"] !== undefined) return { ...setup, env: { ...setup.env, BUN_OPTIONS: preload } };
  return setup;
}
// Recall tools and the ledger are on by default; arms spell out what they were measured with so old blocks stay comparable.
function pinRecall(setup: ArmSetup): ArmSetup {
  const cg = (setup.config["codeGraph"] ?? {}) as Record<string, unknown>;
  const recall = cg["historyTools"] !== true ? { ...cg, historyTools: false } : cg["contextTools"] !== true ? { ...cg, contextTools: false } : cg;
  const pinned = recall["ledger"] === true ? recall : { ...recall, ledger: false };
  return { ...setup, config: { ...setup.config, codeGraph: pinned } };
}
export function parseArms(list: string): ReplayArm[] {
  const known = REPLAY_ARMS.join(",");
  const parts = list.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  if (parts.length === 0) {
    throw new Error(`no replay arms; known: ${known}`);
  }
  for (const p of parts) {
    if (!(REPLAY_ARMS as readonly string[]).includes(p)) {
      throw new Error(`unknown replay arm "${p}"; known: ${known}`);
    }
  }
  return parts as ReplayArm[];
}
export function replayArmConfig(arm: ReplayArm, harnessRoot: string): Record<string, unknown> {
  const { config } = armSetup(arm, harnessRoot);
  return { ...config, codeGraph: config["codeGraph"] ?? {} };
}
