import { describe, expect, test } from "bun:test";
import { REPLAY_ARMS, armSetup } from "./replay-arms.ts";

describe("replay-arms", () => {
  test("REPLAY_ARMS order", () => {
    expect([...REPLAY_ARMS]).toEqual(["nofold", "fold", "cards"]);
  });
  test("nofold setup", () => {
    expect(armSetup("nofold", "C:\\h\\x")).toEqual({
      env: {
        M6_EFFECTIVE_WINDOW: "1000000",
        BUN_OPTIONS: "--preload C:/h/x/evals/context/governor-preload.ts",
      },
      config: {},
    });
  });
  test("fold setup", () => {
    expect(armSetup("fold", "C:\\h\\x")).toEqual({ env: {}, config: {} });
  });
  test("cards setup", () => {
    expect(armSetup("cards", "C:\\h\\x")).toEqual({
      env: {},
      config: { codeGraph: { historyTools: true } },
    });
  });
});
