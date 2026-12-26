import { describe, expect, test } from "bun:test";
import type { SkillAuthoredStore } from "../src/skills/authored-store.ts";
import type { SkillCheckStore } from "../src/skills/check-store.ts";
import type { SkillSettingsStore, SkillVersion } from "../src/skills/settings-store.ts";
import { computeSkillStatuses } from "../src/skills/skill-status.ts";
import type { Skill, SkillCheck, SkillLayer, SkillPair } from "../src/skills/types.ts";

const NOW = "2026-12-26T00:00:00.000Z";

function keyOf(v: { layer: SkillLayer; name: string }): string {
  return `${v.layer}:${v.name}`;
}

interface PairSpec {
  a: string;
  b: string;
  pick?: "a" | "b";
}

interface Graph {
  names: string[];
  layers: Map<string, SkillLayer>;
  pairs: PairSpec[];
}

function makeSkills(graph: Graph): Skill[] {
  return graph.names.map((name) => ({
    name,
    layer: graph.layers.get(name)!,
    dir: `fake/${name}`,
    description: name,
    body: name,
    raw: `---\nname: ${name}\ndescription: ${name}\n---\n${name}\n`,
    hash: `hash-${name}`,
    textOnly: true,
    manualOnly: false,
    allowedTools: [],
    requiresTools: [],
    paths: [],
  }));
}

function evaluate(graph: Graph, order: readonly string[] = graph.names) {
  const skills = makeSkills(graph);
  const byName = new Map(skills.map((s) => [s.name, s]));
  const pairByHash = new Map<string, SkillPair>();
  const hashPairs = new Set<string>();
  const hashKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  for (const pair of graph.pairs) {
    const a = byName.get(pair.a)!;
    const b = byName.get(pair.b)!;
    hashPairs.add(hashKey(a.hash, b.hash));
    pairByHash.set(hashKey(a.hash, b.hash), {
      a: a.hash < b.hash ? a.hash : b.hash,
      b: a.hash < b.hash ? b.hash : a.hash,
      sameJob: true,
      contradict: false,
      why: "same",
      model: "m",
      at: NOW,
    });
  }
  const choices = new Map<string, string>();
  for (const pair of graph.pairs) {
    if (!pair.pick) continue;
    const a = byName.get(pair.a)!;
    const b = byName.get(pair.b)!;
    const winner = pair.pick === "a" ? a : b;
    const k = [keyOf(a), keyOf(b)].sort().join("~");
    choices.set(k, keyOf(winner));
  }
  const settingsStore = {
    get() {
      return {};
    },
    chosen(a: SkillVersion, b: SkillVersion) {
      const winner = choices.get([keyOf(a), keyOf(b)].sort().join("~"));
      if (!winner) return null;
      if (winner === keyOf(a)) return a;
      if (winner === keyOf(b)) return b;
      return null;
    },
  } as unknown as SkillSettingsStore;
  const checkStore = {
    check(hash: string): SkillCheck {
      return { hash, outcome: "clean", findings: [], model: "m", at: NOW };
    },
    pair(hashA: string, hashB: string): SkillPair | null {
      return pairByHash.get(hashKey(hashA, hashB)) ?? null;
    },
  } as unknown as SkillCheckStore;
  const ordered = order.map((name) => byName.get(name)!);
  const out = computeSkillStatuses({
    skills: ordered,
    settingsStore,
    checkStore,
    authoredStore: {} as SkillAuthoredStore,
    isApproved: () => false,
    toolNames: new Set(["read_file", "skill"]),
    attended: true,
    sessionLifted: new Map(),
    changedNeedCheck: new Set(),
  });
  const summary = new Map(
    graph.names.map((name) => {
      const status = out.statusByName.get(name)!;
      return [
        name,
        { state: status.state, usable: status.usable, listable: status.listable, winner: status.winner, reason: status.reason },
      ] as const;
    }),
  );
  return { summary, byName };
}

function shuffled<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let s = seed >>> 0;
  for (let i = out.length - 1; i > 0; i--) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function assertRules(graph: Graph) {
  const { summary } = evaluate(graph);
  const state = (name: string) => summary.get(name)!.state;
  const beatEdges = graph.pairs
    .map((pair) => {
      if (pair.pick) {
        return pair.pick === "a"
          ? { from: pair.a, to: pair.b, kind: "pick" as const }
          : { from: pair.b, to: pair.a, kind: "pick" as const };
      }
      const la = graph.layers.get(pair.a)!;
      const lb = graph.layers.get(pair.b)!;
      if (la === lb) return null;
      return la === "user"
        ? { from: pair.a, to: pair.b, kind: "layer" as const }
        : { from: pair.b, to: pair.a, kind: "layer" as const };
    })
    .filter((edge): edge is { from: string; to: string; kind: "pick" | "layer" } => edge !== null);
  const conflictEdges = graph.pairs.filter(
    (pair) => !pair.pick && graph.layers.get(pair.a) === graph.layers.get(pair.b),
  );
  for (const edge of beatEdges) {
    if (state(edge.from) === "on") {
      expect(state(edge.to)).not.toBe("on");
      expect(summary.get(edge.to)!.usable).toBe(false);
    }
  }
  for (const name of graph.names) {
    const info = summary.get(name)!;
    if (info.state === "on") {
      expect(info.usable).toBe(true);
      expect(info.listable).toBe(true);
      expect(info.winner).toBeUndefined();
    } else if (info.state === "pair-loser") {
      expect(info.usable).toBe(false);
      expect(info.winner).toBeDefined();
      expect(state(info.winner!)).toBe("on");
      expect(beatEdges.some((e) => e.from === info.winner && e.to === name)).toBe(true);
    } else if (info.state === "pair-conflict") {
      expect(info.usable).toBe(false);
      expect(info.listable).toBe(false);
      expect(info.reason).toContain("pick one");
      const match = /does the same job as (.*); pick one/.exec(info.reason ?? "");
      expect(match).not.toBeNull();
      for (const partner of match![1]!.split(", ")) {
        expect(state(partner)).toBe("pair-conflict");
      }
    }
  }
  for (const edge of conflictEdges) {
    expect(!(state(edge.a) === "on" && state(edge.b) === "on")).toBe(true);
  }
}

describe("lane S: same-job pair resolution", () => {
  test("a conflict is symmetric after an earlier loser is dropped", () => {
    const graph: Graph = {
      names: ["user-a", "proj-b", "user-c", "user-d"],
      layers: new Map([
        ["user-a", "user"],
        ["proj-b", "project"],
        ["user-c", "user"],
        ["user-d", "user"],
      ]),
      pairs: [
        { a: "user-a", b: "proj-b" },
        { a: "proj-b", b: "user-c", pick: "a" },
        { a: "user-c", b: "user-d" },
      ],
    };
    const { summary } = evaluate(graph);
    expect(summary.get("user-a")!.state).toBe("on");
    expect(summary.get("proj-b")!.state).toBe("pair-loser");
    expect(summary.get("proj-b")!.winner).toBe("user-a");
    expect(summary.get("user-c")!.state).toBe("pair-conflict");
    expect(summary.get("user-d")!.state).toBe("pair-conflict");
    expect(summary.get("user-c")!.reason).toContain("user-d");
    expect(summary.get("user-d")!.reason).toContain("user-c");
    assertRules(graph);
  });

  test("a pick circle blocks only its members and leaves a hanging project skill on", () => {
    const graph: Graph = {
      names: ["user-a", "user-b", "user-c", "proj-d"],
      layers: new Map([
        ["user-a", "user"],
        ["user-b", "user"],
        ["user-c", "user"],
        ["proj-d", "project"],
      ]),
      pairs: [
        { a: "user-a", b: "user-b", pick: "a" },
        { a: "user-b", b: "user-c", pick: "a" },
        { a: "user-a", b: "user-c", pick: "b" },
        { a: "user-a", b: "proj-d" },
      ],
    };
    const { summary } = evaluate(graph);
    for (const name of ["user-a", "user-b", "user-c"]) {
      expect(summary.get(name)!.state).toBe("pair-conflict");
      expect(summary.get(name)!.reason).not.toContain("proj-d");
    }
    expect(summary.get("user-a")!.reason).toContain("user-b");
    expect(summary.get("user-a")!.reason).toContain("user-c");
    expect(summary.get("proj-d")!.state).toBe("on");
    expect(summary.get("proj-d")!.listable).toBe(true);
    assertRules(graph);
  });

  test("a conflict between user skills leaves a matched project skill on", () => {
    const graph: Graph = {
      names: ["user-a", "user-b", "proj-c"],
      layers: new Map([
        ["user-a", "user"],
        ["user-b", "user"],
        ["proj-c", "project"],
      ]),
      pairs: [
        { a: "user-a", b: "user-b" },
        { a: "user-a", b: "proj-c" },
      ],
    };
    const { summary } = evaluate(graph);
    expect(summary.get("user-a")!.state).toBe("pair-conflict");
    expect(summary.get("user-b")!.state).toBe("pair-conflict");
    expect(summary.get("proj-c")!.state).toBe("on");
    assertRules(graph);
  });

  test("a survivor beating a circle member wins before the circle is judged", () => {
    const graph: Graph = {
      names: ["user-x", "user-a", "user-b", "user-c"],
      layers: new Map([
        ["user-x", "user"],
        ["user-a", "user"],
        ["user-b", "user"],
        ["user-c", "user"],
      ]),
      pairs: [
        { a: "user-x", b: "user-a", pick: "a" },
        { a: "user-a", b: "user-b", pick: "a" },
        { a: "user-b", b: "user-c", pick: "a" },
        { a: "user-a", b: "user-c", pick: "b" },
      ],
    };
    const { summary } = evaluate(graph);
    expect(summary.get("user-x")!.state).toBe("on");
    expect(summary.get("user-a")!.state).toBe("pair-loser");
    expect(summary.get("user-a")!.winner).toBe("user-x");
    expect(summary.get("user-b")!.state).toBe("on");
    expect(summary.get("user-c")!.state).toBe("pair-loser");
    assertRules(graph);
  });

  test("resolution does not depend on skill input order", () => {
    const graph: Graph = {
      names: ["s-a", "s-b", "s-c", "s-d", "s-e"],
      layers: new Map([
        ["s-a", "user"],
        ["s-b", "user"],
        ["s-c", "project"],
        ["s-d", "project"],
        ["s-e", "user"],
      ]),
      pairs: [
        { a: "s-a", b: "s-c" },
        { a: "s-c", b: "s-b", pick: "a" },
        { a: "s-b", b: "s-e" },
        { a: "s-d", b: "s-e", pick: "b" },
        { a: "s-a", b: "s-d" },
      ],
    };
    const base = evaluate(graph).summary;
    for (const [i, order] of [shuffled(graph.names, 1), shuffled(graph.names, 2), [...graph.names].reverse()].entries()) {
      expect(evaluate(graph, order).summary).toEqual(base);
      expect(i).toBeGreaterThanOrEqual(0);
    }
    assertRules(graph);
  });

  test("random small graphs follow the pair rules and ignore input order", () => {
    let seed = 0x51a7e5;
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    for (let round = 0; round < 80; round++) {
      const n = 4 + Math.floor(next() * 4);
      const names = Array.from({ length: n }, (_, i) => `n${i}`);
      const layers = new Map<string, SkillLayer>(names.map((name) => [name, next() < 0.5 ? "user" : "project"]));
      const pairs: PairSpec[] = [];
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
          if (next() > 0.6) continue;
          const a = names[i]!;
          const b = names[j]!;
          const r = next();
          if (r < 0.4) pairs.push({ a, b, pick: next() < 0.5 ? "a" : "b" });
          else pairs.push({ a, b });
        }
      }
      const graph: Graph = { names, layers, pairs };
      assertRules(graph);
      const base = evaluate(graph).summary;
      for (const s of [round + 1, round + 101]) {
        expect(evaluate(graph, shuffled(names, s)).summary).toEqual(base);
      }
    }
  });

  test("the kept survivor has no conflict edge left to a conflicting skill", () => {
    const graph: Graph = {
      names: ["a", "b", "c", "d"],
      layers: new Map([
        ["a", "project"],
        ["b", "project"],
        ["c", "project"],
        ["d", "project"],
      ]),
      pairs: [
        { a: "a", b: "b" },
        { a: "c", b: "d" },
        { a: "b", b: "c", pick: "b" },
      ],
    };
    const { summary } = evaluate(graph);
    expect(["a", "b", "c", "d"].map((name) => summary.get(name)!.state)).toEqual([
      "pair-conflict",
      "pair-conflict",
      "pair-conflict",
      "pair-conflict",
    ]);
    assertRules(graph);
  });
});

