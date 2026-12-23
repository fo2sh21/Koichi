# Koichi

A local-first coding agent harness. Koichi runs a model against your project folder through a security gateway, logs every step to an append-only event log, and checkpoints your files so any run can be audited, replayed, rewound or resumed.

Written in TypeScript on [Bun](https://bun.sh). No Python, no cloud service of its own: you bring a model provider, Koichi runs on your machine.

> Status: early and under active development (`0.0.0`). Interfaces and storage formats may still change.

## What it does

- **Agent loop with a terminal UI.** `koichi` opens a TUI for the current folder; `koichi exec` runs one task headless. Modes: `plan`, `build`, `smart` and `auto`.
- **Security gateway.** Every tool call passes a policy gate: project-root confinement, effect classes (read, write, network, process), per-tool permissions, approvals and always-allow grants, secret scrubbing in logs and outputs.
- **Event log and replay.** Each run is an append-only SQLite event log. `koichi audit` and `koichi replay` show exactly what the model proposed, what was approved and what happened.
- **Checkpoints and branches.** A content-addressed store snapshots the workspace before turns and after tools. Restores are journaled and all-or-nothing; sessions can be rewound, forked into branches, exported and imported, and checkpoints can be diffed, pinned, landed or bisected.
- **Pause and resume.** Runs pause on approvals, questions, budgets or quota limits and resume from the exact cursor.
- **Context engineering.** Long runs stay inside the model's window: old tool outputs are masked into short stubs that keep their key values, summaries are checked against the source, and runs hand over to a fresh context with their plan and todo list intact.
- **Coding tools.** Read, write and edit files (with AST-aware edits), search, a code graph and symbol index, `run_cmd` and scripts, git and GitHub helpers, web fetch, PDF text, todo lists and asking the user.
- **Providers.** OpenAI-compatible endpoints (with dialect profiles, OpenCode Go among them) and Anthropic, with fallback chains, price tracking and quota checks.
- **Daemon and protocol.** `koichi serve` runs a daemon with a typed protocol; the TUI and other clients connect to it.

## Install

Requires Bun 1.4.4 or later (Node 24 or later for the Node test suite).

```sh
git clone https://github.com/fo2sh21/Koichi.git
cd Koichi
bun install
bun link        # makes the `koichi` command available
```

## Configure a provider

Koichi reads its operator config from `~/.koichi/config.json` (override with `KOICHI_USER_CONFIG`); a project can add its own `.koichi/config.json`. A minimal OpenAI-compatible setup:

```json
{
  "provider": "myprovider",
  "providers": {
    "myprovider": {
      "baseUrl": "https://api.example.com/v1",
      "model": "model-name",
      "apiKey": "..."
    }
  }
}
```

Other keys cover fallbacks, approvals, permissions, quota limits, pricing and tool output budgets (see `src/config/operator.ts`). Run `koichi doctor` to check the setup.

## Limits of the command checks

Koichi reads each `run_cmd` command before it runs, to stop writes to paths that a confirmed rule protects and to stop reads of the system keystore. These two checks are best effort. They know the common programs, shell wrappers and inline-code flags, but a program they don't know, or a script that builds a path or name while it runs, can get past them. Koichi does not block a command only because it can't fully read it.

`run_cmd` is not a sandbox. For files or credentials that must never be touched, use operating system permissions or a container, and keep approvals on for commands.

## Context settings

When a run nears its soft window, Koichi folds old turns into short cards. The full history stays stored, and the recall tools let the model read any of it back word for word. These keys live under `codeGraph` in the operator config:

| key | default | effect |
|---|---|---|
| `historyTools` | on | Adds `history_find` and `history_expand`: search the stored history and read any folded item back as it was. |
| `contextTools` | on | Adds `context_list`, `context_expand`, `context_fold` and `context_file`: list what the window holds, unfold or fold items, and read a file into context. Needs `historyTools`. |
| `ledger` | on | Pins your standing rules and decisions outside compaction, so a summary can't drop them. Rules come from your messages ("never run npm here"), instruction files, `/rule` and `/decide`, and the model's `note_decision`. A rule seen only in tool output is proposed, never pinned without your OK. `/rules` lists them and `/retire` removes one. |
| `autoPin` | off | Needs `ledger`. At each fold, asks the model to pin lasting rules from the history being folded. On Muse Ember it cost about 40% more and mostly pinned task details, so it stays off. |
| `navTools` | off | The four code-graph tools `repo_map`, `find_symbol`, `outline` and `read_symbol`. In our tests they made runs shorter but not cheaper, so they are there for tangled projects. Setting `repoMap: true` turns them on too. With them off, large files still open as an outline, and searches still show who uses a symbol. `tools: false` turns all of that off. `/graph on` and `/graph off` change it for one session. Setting `navTools: true` yourself also adds `dependents`, which lists what a change to a file or symbol can reach. |
| `foldRanges` / `listCheck` | off | Experimental: line ranges and symbols in fold cards, and a self-check nudge on "list every X" answers. Neither beat a plain fold on both test models. |

Measured on six replayed tasks (Muse Ember 1.1, 1M window, 100k soft window, 12 runs per arm):

| setup | recall of earlier values | input tokens, median run | cost |
|---|---|---|---|
| no folding, full window | 48/52 | 2.27M | $0.40 |
| fold, recall tools off | 48/52 | 0.53M | $0.26 |
| fold, recall tools on (default) | 52/52 | 0.31M | $0.16 |

The one no-folding miss was a run that failed on an unrelated bug (since fixed), so the recall tools match the full window on accuracy rather than beat it. Fold alone loses values that were folded away and has to work them out again, sometimes wrongly; with the recall tools they are read back. To turn them off:

```json
{ "codeGraph": { "historyTools": false } }
```

The ledger was measured on Muse Ember with rules scrubbed from the summary (26 runs per arm): no arm broke a rule, with or without it, and it added no measurable cost. Ember follows rules from the repo itself; the ledger is insurance for models that don't, and in an earlier drift test it was the only thing that recovered a decision the summary had dropped (4/4 with it, 0/5 without). To turn it off: `{ "codeGraph": { "ledger": false } }`.

The tools cost tokens on some models: on Muse Ember with a 200k window they used 1.17x the input tokens of a plain fold, while on DeepSeek V4.1 Flash they used 0.96x.

### Soft window

Folding is driven by the soft window, not the model's full window: Koichi suggests a fold at 45% of the soft window and forces one at 85%. The soft window is the smaller of the model's real window and `softWindow`, which defaults to 200k. A 1M-token model therefore folds at about 90k and 170k, so each call stays small and cheap. The model's real window still sets how much tool output a single result may hold. A model whose window is unknown still folds on the soft window.

```json
{
  "context": { "softWindow": 200000 },
  "providers": { "opencode-go": { "softWindow": 300000 } }
}
```

`context.softWindow` applies to every provider; `providers.<name>.softWindow` overrides it for one. `providers.<name>.effectiveWindow` sets the model's real window when the catalog does not know it. `koichi doctor env` prints both windows and the fold points for the default provider.

Every measured run used a soft window of 200k or less, and the 100k runs above kept full-window accuracy at a seventh of the input tokens. Larger soft windows are untested; they mean fewer folds but larger, costlier calls.

## Use

```sh
koichi                          # open the TUI for this folder
koichi --continue               # resume the latest session here
koichi --mode plan              # plan first, no edits
koichi exec "fix the failing test in src/parse.ts"
koichi audit <run-id>           # what happened in a run
koichi checkpoint list          # snapshots for this project
koichi checkpoint diff <a> <b>  # what changed between two snapshots
```

`koichi --help` lists the main flags; other subcommands include `run`, `resume`, `replay`, `audit`, `rollback`, `checkpoint`, `trust`, `grants`, `quota`, `pricing`, `index`, `procs`, `serve`, `update` and `doctor`.

### Mapping tangled code

`/graph` answers from the project's code index (TypeScript, JavaScript and Python) without a model call:

- `/graph`: the most used files, import circles and the largest files.
- `/graph <file or symbol>`: where it is defined, who uses it directly and one step further, what it uses, and which tests reach it. Matches made by name only are marked, and every shortened list says how much was left out.
- `/graph on` and `/graph off`: give the agent the code-graph tools for this session, or take them away, from your next message. An approved project policy file is tied to the set of tools it was approved with, so it stops applying while the set differs; the command tells you when that happens.

A report is shown to you and handed to the agent with your next message, marked as project data. Only a person can run `/graph`, and `on` and `off` need a client that may approve.

## Develop

```sh
bun run typecheck   # strict TypeScript, core and TUI
bun test            # full bun:test suite
bun run test:node   # Node compatibility tests
bun scripts/scan-clean.ts   # check that no secrets or machine-local paths are committed
```

Layout:

- `src/core` event log, state dir, content store, checkpoints, leases, scrubbing
- `src/gateway` policy gate and reviewer
- `src/graph` graph runtime: nodes, executor, pause/resume, verifiers
- `src/context` context compiler, compaction, masking, summaries, ledger
- `src/tools` tool contracts and tools
- `src/providers` provider adapters, pricing, quota
- `src/daemon`, `src/protocol`, `src/client` daemon, wire protocol and client
- `packages/tui` the terminal UI
- `evals` evaluation tasks, scenarios and replay drivers
- `tests`, `tests-node` test suites

## License

Apache License 2.0, see [LICENSE](LICENSE). You are free to use, fork, modify and redistribute Koichi, including commercially. If you redistribute it or build on it, keep the [NOTICE](NOTICE) file and credit Koichi (https://github.com/fo2sh21/Koichi) as the base of your work.
