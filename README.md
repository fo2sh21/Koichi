# Koichi

**A coding-agent harness I'm building from scratch. Today it runs one agent you can audit, interrupt and undo. The plan is teams of agents working across many devices, held to the same rules.**

[![ci](https://github.com/fo2sh21/Koichi/actions/workflows/ci.yml/badge.svg)](https://github.com/fo2sh21/Koichi/actions/workflows/ci.yml) ![version](https://img.shields.io/badge/version-0.0.7-blue) ![license](https://img.shields.io/badge/license-Apache--2.0-green)

The model writes the code. The harness decides what it may touch, what it still remembers after hours of work, and what happens when the process dies halfway through an edit. I wanted to own that part, so I wrote all of it in strict TypeScript with no agent framework: the agent loop, security gateway, event log, checkpoint store, context engine, daemon and terminal UI.

I read a lot of agent research while building this, and I test an idea before it becomes a default. Several popular ones failed. [Those are written up below](#what-i-tried-that-did-not-work), starting with the code graph I spent a whole milestone on.

| | |
|---|---|
| **5,298** tests passing in the main suite | Windows CI on 2026-12-25, 0 failures, 9 skipped |
| **370+** issues found by attacking my own code | over 20 red-team rounds, 350 issues closed |
| **86% fewer** input tokens on long tasks | with 52 of 52 earlier values still recalled ([details](#measured-results)) |
| **48 s to 0.43 s** | checkpoint of an unchanged 10,000-file project, first version against now |

## Status: 0.0.7

Seven milestones are built, and the last digit counts them. The bigger half of the plan is still ahead, so this is an early version and formats can change.

| Area | State |
|---|---|
| Kernel: event log, security gateway, replay, pause and resume | Working |
| Model loop, providers, fallback chains, price and quota tracking | Working |
| Coding tools: AST-aware edits, search, commands, git and GitHub, web, PDF | Working |
| Daemon, typed protocol and terminal UI | Working, final review pending |
| Code graph and symbol index | Working, navigation tools are opt-in |
| Checkpoints, rewind, branches, bisect | Working |
| Context engineering for long runs | Working |
| Smart mode, where a second model reviews risky calls | Working, being extended |
| Skills and guides | Working |
| MCP servers on this computer and over HTTPS | Working |
| Hooks and language servers | Next, not built yet |
| Teams of agents, custom workflows, many devices | Planned, not built yet |

## What works today

```mermaid
flowchart TB
  subgraph clients [Clients]
    UI[Terminal UI]
    X[koichi exec]
  end
  subgraph daemon [Daemon]
    L[Agent loop]
    C[Context engine]
    G[Security gateway]
    T[Tools]
    L -->|fits history to the window| C
    L -->|every tool call| G
    G -->|allowed calls| T
  end
  subgraph disk [On your disk]
    E[(Event log)]
    K[(Checkpoints)]
    P[Your project]
  end
  clients --> daemon
  L <--> M[Model provider]
  L -->|every step| E
  T --> P
  P -->|snapshots| K
```

- Every tool call goes through a security gateway. It sorts calls by effect (read, write, network, process) and checks them against the project boundary, your permissions and your approvals. Secrets are scrubbed from logs and outputs.
- You pick how much freedom the agent gets. `plan` only plans. `build` asks before risky steps. `smart` has a reviewer model judge them, and can hold an unclear call for you while the run carries on. `auto` doesn't stop for approval.
- The event log is append-only. You can see what the model proposed, what was approved and what then happened, and replay the run.
- You can undo files and conversation together. Restores are journaled and all-or-nothing. You can rewind a session, fork it, diff two checkpoints, land a branch, or bisect to the step that broke something. A `git push` can't be undone, so rewinding lists it for you.
- Runs survive interruptions. A run waiting on an approval, a question, a budget or a quota picks up where it stopped.
- Long sessions keep their facts. Old turns fold into short cards, and recall tools read the originals back word for word. Your standing rules live in a separate ledger, where a bad summary can't drop them.
- Any model you like. Anthropic or any OpenAI-compatible endpoint, with fallbacks between them.

What happens to one tool call:

```mermaid
flowchart TB
  A[Model asks<br/>to use a tool] --> B{Security<br/>gateway}
  B -->|refused| R[Model is<br/>told why]
  B -->|unclear or risky| H[You or the<br/>reviewer decide]
  B -->|allowed| S[Snapshot<br/>if files may change]
  H -->|no| R
  H -->|yes| S
  S --> T[Run the tool]
  T --> E[Scrub secrets,<br/>log the result]
```

## Measured results

### Long tasks

I replayed six tasks, 12 runs per setup, on Muse Ember 1.1 with a 100k soft window.

```mermaid
%%{init: {"themeVariables": {"xyChart": {"plotColorPalette": "#3b82f6"}}}}%%
xychart-beta
  title "Input tokens, median run (millions)"
  x-axis ["Full history", "Folding only", "Folding + recall"]
  y-axis "Millions of tokens" 0 --> 2.5
  bar [2.27, 0.53, 0.31]
```

| Setup | Earlier values recalled | Input tokens, median run | Cost |
|---|---|---|---|
| Full history, no folding | 48/52 | 2.27M | $0.40 |
| Folding only | 48/52 | 0.53M | $0.26 |
| **Folding with recall tools (default)** | **52/52** | **0.31M** | **$0.16** |

The full-history misses all came from one run that hit an unrelated bug. I read the table as equal accuracy for far fewer tokens. The saving also depends on the model and window: at 200k, recall tools used 1.17x the input tokens of plain folding on Muse Ember and 0.96x on DeepSeek V4.1 Flash.

### Checkpoints

A generated 10,000-file project on Windows 11:

| | First version | Now |
|---|---|---|
| First checkpoint | 409 s | 11.4 s |
| Nothing changed, full scan | 48 s | 0.43 s |
| With the file watcher | not available | 0.09 s |

## How I test

Every change has to pass strict type checks, the test suite and a scan for secrets. CI runs the full suite on Windows, storage and crash-recovery tests on Linux, and compatibility tests on Node.

Then I attack it. In a red-team round, parallel reviewers go after one fixed commit. A high or medium finding has to be reproduced before it gets an issue, and the fix lands with a regression test. The last three rounds on context engineering found 6, 4 and 2 high-severity bugs. Those are fixed. I haven't had a round with zero yet, so expect more bugs.

Anything that costs tokens is run against the same tasks without it. If it doesn't pay for itself, it goes off by default or gets removed.

## What I tried that did not work

### The code graph

Code knowledge graphs were everywhere when I planned this milestone, and I expected one to cut tokens per solved task by 25%. I built the index, the symbol search and a set of graph tools. The first big test came out at 24.8%, close enough to look like a win.

It was the wrong comparison. The same build also let the agent read a range of lines instead of a whole file, and the test had given the graph credit for that. Tested alone, line ranges saved about 18%. Adding the graph on top of them saved about 2%, which is inside the noise.

```mermaid
%%{init: {"themeVariables": {"xyChart": {"plotColorPalette": "#3b82f6"}}}}%%
xychart-beta
  title "Fewer tokens per solved task (%)"
  x-axis ["My target", "Graph + line ranges", "Line ranges alone", "What the graph added"]
  y-axis "Percent saved" 0 --> 30
  bar [25, 24.8, 18, 2]
```

The bars come from separate comparisons, so they don't add up exactly. The logs showed why the graph did so little. The graph tools grew the first turn from 2,914 to 4,938 tokens, the agent usually reached the right file by its second or third turn anyway, and in 83 of 135 runs it never called a graph tool at all.

So the tools are off unless you type `/graph on`. The index stayed, because it gives large files an outline and lets ordinary search show who uses a symbol. My test repositories were small and tidy, and a tangled one might tell a different story.

### Trusting the summary

Most harnesses handle a full window by summarizing old turns. I did the same, and in one replay the same three values (a latency figure, an error rate and a queue depth) were gone in 15 of 15 runs. The model then had to work them out again, sometimes wrongly.

A better summary prompt wouldn't have settled it, since nobody knows at turn 20 which number turn 90 will need. I kept the originals and gave the model tools to read them back. That is the 52/52 row above.

### Clever ways to trim context

After that worked I tried to beat it, and mostly wasted tokens:

| Idea | Result | Now |
|---|---|---|
| Trim stale tool output early, in several variants | None beat a plain fold. They used 40 to 75% more calls and tokens | Off |
| Carry the text of files the agent had read across each fold | 44% more input tokens in one test, no steady gain | Off |
| Check each summary with a second model pass | About 131 model calls against 89, for the same recall | Off |
| Richer fold cards, and a self-check on "list every X" answers | Neither beat a plain fold on both test models | Off, experimental |

### Letting the model decide what is a rule

If a long run forgets "never touch the migrations folder", nothing else it does well will save it. My first detector looked for rule-like phrasing. "Don't write anything yet." became a permanent rule, and a line from a pasted support ticket was pinned as if I had said it.

Then I let the model pin its own rules. Given a tool for it, the model used it in about half the runs. Forcing the question at every fold cost about 40% more and mostly pinned task details. What works is dull: your messages, instruction files and explicit commands create rules, and a rule that only appears in tool output needs your approval.

### Benchmarks that lied to me

Some of my worst bugs were in the tests themselves.

- A broken lock let benchmark runs share a workspace. 56 of 57 results in that block were affected, and I threw out all 57.
- A provider's daily limit was swallowed by a timeout and looked like "the agent made no progress". That spoiled 128 results before I found it.
- A grader read only the agent's last message, so it failed correct answers that ended in "see above".
- Another grader ran `bun test`, which picked up the project's own test script, which ran `bun test`. It reached about 200 processes and 9 GB of memory.
- The checked-summary idea first recalled 0 or 1 of 8 values. My own 60-second watchdog had been killing the runs. Fixed, it recalled fine and still wasn't worth the cost.

I now look at the raw runs before I believe a surprising number, good or bad.

### Checkpoints that took almost seven minutes

The first checkpoint store was correct and unusable: 409 seconds for the first snapshot of 10,000 files, 48 seconds when nothing had changed. It flushed the disk once per file. I rebuilt it with one pack file per snapshot, and the rebuild still failed its milestone gate: 4.1 seconds for an unchanged project against a target of 0.5. A faster scan and a file watcher got it to 0.43. On Windows the watcher missed 65 to 80% of the changes in a large checkout, so Koichi treats it as a hint and still runs full scans to check it.

### Getting slower with every step

Late in a 2,000-call run, each step took 28 times as long as at the start. The test suite was green. I only saw it because I reran the speed benchmark. The main cause was a change of mine that made every step read the run's earlier events again. Fixing that and a few smaller costs took a step from 58 ms to about 3 ms.

## Research behind it

These papers changed something in Koichi:

| Paper | What I did with it |
|---|---|
| [The Complexity Trap](https://arxiv.org/abs/2508.21433) | Old tool output is masked before I pay a model to summarize anything |
| [Don't Break the Cache](https://arxiv.org/abs/2601.06007) | Between folds, requests only grow at the end, so the provider's prompt cache keeps working |
| [Governance Decay](https://arxiv.org/abs/2606.22528) | Standing rules live outside compaction, with a record of who set each one |
| [When Do Summaries Become Instructions?](https://arxiv.org/abs/2611.06545) | A rule seen only in tool output is proposed and waits for your approval |
| [ACRFence](https://arxiv.org/abs/2603.20625) | Rewinding flags effects that can't be undone. I did not build the paper's full defense |
| [Is Bash All You Need?](https://arxiv.org/abs/2609.11999) | The model can write a small read-only script to chain lookups, and chooses when to |
| [LocAgent](https://arxiv.org/abs/2503.09089), [RepoGraph](https://arxiv.org/abs/2410.14684), [CodexGraph](https://arxiv.org/abs/2408.03910) | Shaped the code graph, which then [failed my own test](#the-code-graph) |

These changed how I test:

| Paper | What I took from it |
|---|---|
| [Beyond Token Savings](https://arxiv.org/abs/2609.32961) | Judge a feature by cost per solved task and time as well as tokens |
| [Counterfactual Continuations](https://arxiv.org/abs/2609.36526) | Replay the same history with and without a change |
| [Do Agents Still Follow the Rules?](https://arxiv.org/abs/2611.03223) | A test suite for whether rules survive a long run |

And these talked me out of building something:

| Popular idea | Why I skipped it |
|---|---|
| A memory layer that extracts facts every turn | [MemDev-Bench](https://arxiv.org/abs/2610.27524) saw memory break 3.2 to 3.7% of the tasks agents already solved and rescue 2.6 to 3.2% of the failed ones. [MemoryTax](https://arxiv.org/abs/2610.29823) found that searching the raw history was cheaper and more accurate |
| A knowledge graph inside the model | [AtlasKV](https://arxiv.org/abs/2510.17934) needs open weights and training for each model, and top-1 accuracy was 16 to 40% at 10,000 facts |
| Automatic model routing | In [LLMRouterBench](https://arxiv.org/abs/2601.07206), several routers didn't beat the best single model. It's still on the roadmap, behind a test of my own |
| Embeddings for code search | I haven't run a paired test on them, and they stay out until one shows a gain |

For the agent teams I haven't built, I'm working from [Towards a Science of Scaling Agent Systems](https://arxiv.org/abs/2512.08296) and [Why Do Multi-Agent LLM Systems Fail?](https://arxiv.org/abs/2503.13657). In the first, errors grew 17.2x when agents worked independently and 4.4x with a central coordinator.

## Where it is going

You describe the work and set the limits. A team of agents then does it across your machines, with the record, permissions and undo that one agent has today. People draw the boundaries once, and the system decides inside them without asking about every step.

None of that is built yet. The rough order:

1. Hooks and language servers.
2. Teams of agents that split work, run in parallel and check each other.
3. An operating-system sandbox around commands.
4. A research worker, and picking the right model for each job.
5. Custom workflows you define and rerun, plus plugins.
6. Learning from past runs, a desktop app, and oversight for many agents on many devices.

`1.0.0` is for when that works.

## Quick start

You need [Bun](https://bun.sh) 1.4.4 or later and an API key for a model provider. There is no packaged release yet, so install from source:

```sh
git clone https://github.com/fo2sh21/Koichi.git
cd Koichi
bun install
bun link
```

Create `~/.koichi/config.json`:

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

Run `koichi doctor` to check the setup, then open a project folder:

```sh
koichi                          # open the terminal UI here
koichi --mode plan              # plan first, no edits
koichi --mode smart             # let the reviewer handle risky steps
koichi --continue               # resume the latest session here
koichi exec "fix the failing test in src/parse.ts"
```

Look back at what happened:

```sh
koichi audit <run-id>           # what a run did
koichi checkpoint list          # snapshots of this project
koichi checkpoint diff <a> <b>  # what changed between two snapshots
```

Context settings, `/graph` and more configuration are in the [reference](docs/reference.md).

## Skills

Skills are folders with a `SKILL.md`, read from `.agents/skills/<name>/` and `.claude/skills/<name>/` in your home and in a trusted project. Their text is treated as data and checked before use; project skills with scripts need your approval, and a person stays in charge of what is on, off or accepted.

```sh
koichi skills list                  # skills, status, settings and warnings
koichi skills show <name>           # details and quoted check findings
koichi skills use <name> manual     # automatic, manual or off
koichi skills test <name>           # run evals/evals.json with and without the skill
```

In a session, `/name args` calls a skill directly. You can also define guides in your user config, and `AGENTS.md` files in subfolders apply to work on files there, closest first.

Where skills come from, the limits, what the safety check does and does not promise, what unattended runs do, and a short guide for skill writers are in [docs/skills.md](docs/skills.md).

## MCP servers

Koichi can use tools from MCP servers that run on this computer or over HTTPS. Servers are listed in your config and approved once like other outside programs; an HTTPS server can sign in with `koichi mcp login <server>` and sign out with `koichi mcp logout <server>`. Everything a server sends is treated as data. Each call asks unless you allow that tool for the session or for good, and a changed tool asks again. `koichi mcp list`, `login`, `logout`, `allow`, `accept` and `forget` show and manage them, and none of those commands starts a server.

Setup, login, commands, what gets asked in each mode, what "changed" means, limits and what is not supported yet are in [docs/mcp.md](docs/mcp.md).

## Hooks

Hooks are small programs that run at set moments; the four jobs, examples, approval, modes and limits are in [docs/hooks.md](docs/hooks.md).

## Known limits

- `run_cmd` is **not a sandbox**. Command checks are best effort, so use a container or system permissions for anything that must never be touched. See [the limits in full](docs/reference.md#limits-of-the-command-checks).
- The daemon serves clients on the same machine only.
- Summaries are not checked against the source by default. The original history stays stored and readable.
- The full test suite runs on Windows. Linux covers storage and recovery, and macOS is not tested in CI.

## Develop

```sh
bun run typecheck           # strict TypeScript, core and terminal UI
bun test                    # full test suite
bun run test:node           # Node 24 compatibility tests
bun scripts/scan-clean.ts   # no secrets or machine-local paths
```

| Folder | Contents |
|---|---|
| `src/core` | event log, content store, checkpoints, scrubbing |
| `src/gateway` | policy gate, permissions and reviewer |
| `src/graph` | run executor, pause and resume, verifiers |
| `src/context` | folding, masking, summaries, rule ledger |
| `src/tools`, `src/providers` | tools and model adapters |
| `src/daemon`, `src/protocol`, `src/client` | daemon, wire protocol and client |
| `packages/tui` | terminal UI |
| `evals` | evaluation tasks, scenarios and replays |
| `tests`, `tests-node` | test suites |

## License

Apache License 2.0, see [LICENSE](LICENSE). You are free to use, fork, modify and redistribute Koichi, including commercially. If you redistribute it or build on it, keep the [NOTICE](NOTICE) file and credit Koichi (https://github.com/fo2sh21/Koichi) as the base of your work.
