# Harness (Phase 2 — Graph Runtime, Security Gateway & Recovery)

Local-first agent harness. TypeScript + Bun (uses `bun:sqlite` natively). No Python anywhere in this tree.

## Commands (run from this directory)

- `bun install`
- `bun run typecheck` — strict TypeScript check (`tsc --noEmit`)
- `bun test` — full suite (`bun:test`)
- `bun run bench` — Phase 0/1/2 overhead benchmark (`src/runtime/bench-overhead.ts`)
- `bun run baseline` — record baseline metrics (`evals/baseline.ts`)
- `bun run slice` — Direct-graph allow/deny demo (`src/runtime/run-slice.ts`)
- `bun run cli <cmd>` — operator CLI (`run | replay | audit | checkpoint | rollback | resume | set-always-allow | slice`)

## Layout

- `src/core/` — frozen `schema.sql` v1, append-only `event-log.ts`, external `state-dir.ts` (blobs/manifests/locks/staging), `lease.ts` (workspace mutex & fencing), `checkpoints.ts` (non-git snapshot & chronological overlay rollback), `freeze.ts` (`deepFreeze`)
- `src/tools/` — tool contracts (`contracts.ts`), registry (`registry.ts`), root-confined `read_file.ts` and CAS-atomic `write_file.ts`
- `src/gateway/` — mode/root/effect/alwaysAllow gate (`gateway.ts`)
- `src/executor/` — demo proposals for the Direct-graph slice (`stub.ts`)
- `src/graph/` — `nodes.ts` (12 `BaseNode` primitives + Direct/ReAct/PlanVerifyRepair builders), `runtime.ts` (`SealedNodeRuntime`), `desugar.ts` (static structural caps & registry snapshot), `gate.ts` (`PlanGate`, `verifyStaticMaxSurface`), `verifier.ts` (per-effect & completion integrity verification), `executor.ts` (pausable checkpoint/resume runtime, breakers, watchdogs, read-only maintenance fail-closed)
- `src/runtime/` — `bench-overhead.ts`, `cli.ts`, `run-slice.ts`
- `src/providers/` — the `Provider` interface, the OpenAI-compatible adapter (`openai-compat.ts`) with its dialect profiles (`profiles.ts`, OpenCode Go among them), the stub provider and the fallback chain
- `tests/` — `bun:test` suites across `src/core`, `src/tools`, `src/gateway`, `src/executor`, `src/graph`, and `src/runtime`
- `evals/` — baseline recorder + gitignored `baseline.json`
- `configs/` — profiles, router, policy (Phase 3+)
