# Harness (Phase 0 — baseline)

Local-first agent harness. TypeScript + Bun. No Python anywhere in this tree.

## Commands (run from this directory)

- `bun install`
- `bun test` — full suite (must stay green; Phase 0 gate)
- `bun src/runtime/bench-overhead.ts` — per-step overhead benchmark (provisional number, no strict gate yet)
- `bun evals/baseline.ts` — record baseline metrics (run twice; numbers must reproduce)

## Layout

- `src/core/` — kernel-adjacent foundations: event log (source of truth), schema
- `src/runtime/` — benchmarks and runtime probes
- `tests/` — `bun:test` suites, one per core module
- `evals/` — baseline recorder + outputs (outputs gitignored except committed baselines)
- `configs/` — profiles, router, policy (Phase 3+)
