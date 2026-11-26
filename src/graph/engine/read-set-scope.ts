import type { ReadSet } from "../../tools/read-set.ts";
import type { GraphNodeSpec } from "../nodes.ts";
import type { DesugaredGraph } from "../desugar.ts";
import type { RunContext } from "./run-context.ts";

const findSpecKind = (nodes: readonly GraphNodeSpec[] | undefined, id: string): string | undefined => {
  for (const n of nodes ?? []) {
    if (n.id === id) return n.kind;
    if (n.kind === "loop") {
      const inner = findSpecKind(n.bodyNodes, id);
      if (inner) return inner;
    }
  }
  return undefined;
};

const findDesugaredKind = (graph: DesugaredGraph, id: string): string | undefined => {
  const node = graph.nodes.get(id);
  if (node) return node.kind;
  for (const v of graph.nodes.values()) {
    if (v.desugaredBody) {
      const inner = findDesugaredKind(v.desugaredBody, id);
      if (inner) return inner;
    }
  }
  return undefined;
};

export function readSetForDispatch(rc: RunContext, nodeId: string): ReadSet | undefined {
  if (rc.currentCaller?.kind === "script") return rc.readSet;
  if (rc.opts.enforceReadSet === true) return rc.readSet;
  let kind = findDesugaredKind(rc.desugared, nodeId);
  if (kind === undefined) {
    for (let i = rc.activeSubgraphs.length - 1; i >= 0; i--) {
      kind = findSpecKind(rc.activeSubgraphs[i]?.manifest.nodes, nodeId);
      if (kind !== undefined) break;
    }
  }
  return kind === "act" || kind === "retrieve" ? undefined : rc.readSet;
}
