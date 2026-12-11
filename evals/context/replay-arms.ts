export const REPLAY_ARMS = ["nofold", "fold", "cards", "stale", "clean", "breaks", "gist", "trims", "best"] as const;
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
  };
  return table[arm];
}
