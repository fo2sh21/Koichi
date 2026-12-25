import { expect, test } from "bun:test";
import { captureRegistrySnapshot, verifyRegistrySnapshotParity } from "../src/graph/desugar.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";

test("snapshots are kept apart per registry and hook set", () => {
  const all = defaultRegistry();
  const fewer = createRegistry([...all.tools.values()].slice(1));
  const plain = captureRegistrySnapshot(undefined, all);
  expect(captureRegistrySnapshot(new Map(), all)).toEqual(plain);
  expect(captureRegistrySnapshot(undefined, fewer).snapshotHash).not.toBe(plain.snapshotHash);
  const hooks = new Map([["h", (() => ({ passed: true })) as never]]);
  expect(captureRegistrySnapshot(hooks, all).snapshotHash).not.toBe(plain.snapshotHash);
  expect(verifyRegistrySnapshotParity(plain, undefined, all).ok).toBe(true);
  expect(verifyRegistrySnapshotParity(plain, hooks, all).ok).toBe(false);
});

test("changing a returned snapshot does not change the next one", () => {
  const first = captureRegistrySnapshot(undefined, defaultRegistry()) as { snapshotHash: string };
  const hash = first.snapshotHash;
  first.snapshotHash = "changed";
  expect(captureRegistrySnapshot(undefined, defaultRegistry()).snapshotHash).toBe(hash);
});
