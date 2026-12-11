export const REPLAY_ARMS = ["nofold", "fold", "cards"] as const;
export type ReplayArm = (typeof REPLAY_ARMS)[number];
export interface ArmSetup {
  env: Record<string, string>;
  config: Record<string, unknown>;
}
export function armSetup(arm: ReplayArm, harnessRoot: string): ArmSetup {
  if (arm === "nofold") {
    return {
      env: {
        M6_EFFECTIVE_WINDOW: "1000000",
        BUN_OPTIONS: `--preload ${harnessRoot.replaceAll("\\", "/")}/evals/context/governor-preload.ts`,
      },
      config: {},
    };
  }
  if (arm === "cards") {
    return { env: {}, config: { codeGraph: { historyTools: true } } };
  }
  return { env: {}, config: {} };
}
