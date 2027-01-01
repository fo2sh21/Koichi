# Koichi reference

Detailed settings and limits. Start with the [README](../README.md).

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

## Daemon log

The background daemon writes its errors, warnings and crashes to `logs/daemon.log` in the state folder, one JSON record per line, with known secret formats removed. At 1 MB the file moves to `daemon.log.1`, replacing the older copy. `koichi doctor env` shows how many errors were logged in the last 24 hours and the latest one. The log never leaves your machine.

## Skills, guides and nested instructions

Skills live in `.agents/skills` or `.claude/skills`, in your home and in trusted project folders. The `skills` block of the user config sets the check model and the optional hint; `guides` in the user config adds programs that print their own guide. See [Skills, guides and folder instructions](skills.md) for where skills come from, trusting a folder, what the check does and does not promise, settings, same-job pairs, `/name`, scripts and approval, guides, nested `AGENTS.md` files, what unattended runs do, limits and known limits. The [guide for skill writers](skills.md#a-short-guide-for-skill-writers) and [testing a skill](skills.md#testing-a-skill) are in the same page.

Nested `AGENTS.md` files (with `CLAUDE.md` as a per-folder fallback) are covered in [that section](skills.md#agentsmd-in-subfolders).

## MCP servers

MCP servers are programs on this computer or HTTPS servers that offer tools to Koichi. Set them up in the `mcp` block of your user config file, or of a project config file. See [MCP servers](mcp.md) for setup, login, the commands, what gets asked in each mode, what "changed" means, limits and what is not supported yet.

```json
{
  "mcp": {
    "servers": {
      "github": { "command": "npx", "args": ["-y", "some-mcp-server@1.2.3"], "env": { "GITHUB_TOKEN": "${GITHUB_TOKEN}" }, "purpose": "issues and pull requests" }
    },
    "showInFull": ["github__list_issues"]
  }
}
```

| key | read from | effect |
|---|---|---|
| `mcp.servers.<name>.command` | user, project, local | Program to start. Names use lowercase letters, digits and single hyphens, up to 32 characters. |
| `mcp.servers.<name>.args` | user, project, local | List of text arguments for a program server. |
| `mcp.servers.<name>.env` | user, project, local | Variables for a program server. `${NAME}` is filled in at start from your own environment. Names starting with `KOICHI_` are refused. |
| `mcp.servers.<name>.code` | user, project, local | List of 1 to 20 files or folders to check as code for a program server. Relative paths start in the project folder. Refused for a `url` server; a missing or unreadable path makes the server broken. |
| `mcp.servers.<name>.url` | user, project, local | Address of an HTTPS MCP server. `http://` is accepted only for `localhost`, `127.0.0.1` and `[::1]`. A user name, password or `${...}` placeholder in the address is refused. |
| `mcp.servers.<name>.headers` | user, project, local | Optional header lines for a `url` server, up to 50 entries of at most 8 KB each. `${NAME}` is filled from your environment when Koichi connects. Headers Koichi sets itself are refused. An `Authorization` header means Koichi does not use its own login for that server. |
| `mcp.servers.<name>.type` | user, project, local | `"stdio"` with a command, or `"http"` / `"streamable-http"` with a url; optional. The old `"sse"` type is refused. Other values give a warning and are ignored. |
| `mcp.servers.<name>.disabled` | user, project, local | `true` leaves this server out. |
| `mcp.servers.<name>.purpose` | user only | One line (at most 200 characters) shown to the model with the server name. Ignored in project files; not part of the approved hash. |
| `mcp.showInFull` | user only | Real tool names `<server>__<tool>` offered to the model directly, up to 10,000 tokens. When all usable remembered tools of all approved servers fit together in 10,000 tokens, all are shown without being listed. Ignored in project files. |

A project file never replaces a user server with the same name. Project servers in an untrusted folder are still read, but as unapproved servers: nothing starts until you approve them. Unknown keys give a warning and are ignored.

For a `url` server, sign in with `koichi mcp login <server>` after approval and remove the stored login with `koichi mcp logout <server>`. The login is kept in the system keychain; other programs running as the same user can read it. A server on a private network address does not work yet. Servers reached over HTTPS refuse private network addresses, plain HTTP outside loopback, and redirects to another host.

Hooks are set in the `hooks` block of the user config or a project config file; see [Hooks](hooks.md) for the four jobs, every config key, examples, approval, modes and limits.

## Let another program use Koichi

Another program can use Koichi as you over MCP:

```bash
koichi connect <name> [--projects a,b] [--scopes a,b] [--max-runs N] [--state-dir DIR]
koichi disconnect <name>
```

`koichi connect` asks first and needs a terminal. Connecting a program gives it the same power as you: `<name>` will be able to do everything you can do in Koichi: start runs in any mode, answer every question for you, approve outside programs and change settings. It keeps its private key in Koichi's key store, never prints it, and prints the command and an `mcpServers` block to add Koichi to the other program. That program runs `koichi mcp-serve --program <name>` as a stdio MCP server, which starts the daemon when none runs.

By default the program has all four scopes (`read`, `operate`, `approve`, `admin`), all folders and no run limit. Narrow it with `--scopes a,b`, `--projects a,b` (only those folders), or `--max-runs N` (at most N of its runs may be running at once; two connections of the same program share the limit). Answering or continuing a running turn is never refused. Koichi refuses `connect`, `disconnect` and `mcp-serve` in `run_cmd`, when an outside item names them, and when they are started from inside a run. Like the protection of your own local key, this is best effort: a script that runs as you and hides where it came from cannot be told apart from you.

What the program does is marked with its name: its prompts, answers, approvals and settings changes are recorded as `agent:<name>` where a record has an actor or approver name and carry `program: "<name>"`. A denial says it was denied by `<name>`, acting for the user. Remove it with `koichi disconnect <name>`, which revokes the client, closes its live connections and deletes its stored key. For any other client use `koichi clients revoke <name>`.

The MCP server offers these tools (each answer has `structuredContent` and the same JSON as text):

| tool | arguments | what it does |
|---|---|---|
| `start_run` | `prompt`, `projectRoot`, `mode?`, `model?`, `waitSeconds?` | Starts a run in the folder (`attended: true`; default mode `build`) and waits for it to finish or ask a question. |
| `send_message` | `sessionId`, `text`, `waitSeconds?` | Continues a session after it finished or stopped; steers a running turn (`steered: true`). |
| `check_run` | `sessionId`, `waitSeconds?` | Returns the current state, waiting while the run is running. |
| `answer` | `sessionId`, `askId`, `argHash?`, `decision?`, `answer?`, `reason?` | Answers an open approval (`approvals.respond`) or `ask_user` question (`askUser.respond`). Approvals need `argHash` and a decision the question allows. |
| `answer_held` | `sessionId`, `heldId`, `argHash`, `decision`, `reason?` | Answers a held action listed by `check_run` (`held.respond`). |
| `stop_run` | `sessionId` | Stops the current run. |
| `list_sessions` | `projectRoot?`, `limit?` | Lists sessions, optionally for one folder. It counts every turn a session has run and its full cost, including turns later removed by a rewind. |
| `read_session` | `sessionId`, `cursor?`, `limit?` | Reads the conversation, oldest first, in pages (`nextCursor`). |
| `settings` | `action`, plus that action's fields | Does one user settings action: `folders.add`, `outside.list`/`approve`/`remove`, `sessions.setMode`/`setModel`, `models.list`, `skills.list`/`set`/`accept`/`pick`, `ledger.list`/`remove`/`confirm`. No client actions. |

`start_run`, `send_message` and `check_run` return `sessionId`, `state` (`running`, `needs_answer`, `finished`, `stopped`, `failed` or `idle`), and when known `answer`, `reason` (why a failed, stopped or paused turn ended; absent when the turn succeeded), `checks` (`passed` when the turn's latest test command passed and the files still match its checkpoint, `failed` when it failed, `not_verified` when the turn changed files without a test record or the files changed after the tests, and absent when the turn changed no files and ran no test command), `testsChanged` (`true` when the tests passed but the run changed or removed tests), `changedFiles` (path, added, removed; at most 200, then `changedFilesTotal`), `questions`, `held` (waiting actions and approved actions still being carried out, with `detail` for all arguments and `state`: `waiting`, `approved` or `running`) and `costUsd`. `state` is `needs_answer` when a question or a held action waits for an answer (an open question is reported first, even while an approved held action is carried out), `running` while a turn runs or an approved held action is carried out, and otherwise the turn's outcome. `waitSeconds` is 0 to 50, default 20. A cancelled call stops waiting and does not stop the run.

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
| `navTools` | off | The four code-graph tools `repo_map`, `find_symbol`, `outline` and `read_symbol`. In my tests they made runs shorter but not cheaper, so they are there for tangled projects. Setting `repoMap: true` turns them on too. With them off, large files still open as an outline, and searches still show who uses a symbol. `tools: false` turns all of that off. `/graph on` and `/graph off` change it for one session. Setting `navTools: true` yourself also adds `dependents`, which lists what a change to a file or symbol can reach. |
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

## Mapping tangled code

`/graph` answers from the project's code index (TypeScript, JavaScript and Python) without a model call:

- `/graph`: the most used files, import circles and the largest files.
- `/graph <file or symbol>`: where it is defined, who uses it directly and one step further, what it uses, and which tests reach it. Matches made by name only are marked, and every shortened list says how much was left out.
- `/graph on` and `/graph off`: give the agent the code-graph tools for this session, or take them away, from your next message. An approved project policy file is tied to the set of tools it was approved with, so it stops applying while the set differs; the command tells you when that happens.

A report is shown to you and handed to the agent with your next message, marked as project data. Only a person can run `/graph`, and `on` and `off` need a client that may approve.

## Language server diagnostics

After an edit (`write_file`, `edit_file`, `hashline_edit`), Koichi can ask a language server for new errors and warnings and add them to the edit's result. Only problems that were absent before the edit are shown (up to 10, errors first), wrapped in `<untrusted-diagnostics>`.

```json
{
  "codeGraph": {
    "lsp": {
      "enabled": true,
      "servers": {
        "pyright": {
          "enabled": true,
          "command": ["/abs/path/to/pyright-langserver", "--stdio"]
        }
      }
    }
  }
}
```

| key | default | effect |
|---|---|---|
| `codeGraph.lsp.enabled` | on | Turns language server diagnostics on or off. |
| `codeGraph.lsp.maxServers` | no limit | Most language servers that may run at once: a whole number of 1 or more. User config only; a bad value warns and is ignored. |
| `codeGraph.lsp.servers.<name>.enabled` | on for tested servers | Turns one server on or off. Untested servers stay off until enabled in your user config. |
| `codeGraph.lsp.servers.<name>.command` | found on `PATH` | The whole command line: the program's absolute path, then every argument (usually `--stdio`). Programs inside the project folder are refused. For TypeScript, name `tsc.exe` or `tsc.js` itself (version 7 or newer), not `node` with a script, because Koichi reads the version from the named program. |

By default Koichi has no limit on how many language servers run, and stops each one after 10 minutes idle. If `codeGraph.lsp.maxServers` is set and a new server would go over it, Koichi stops the least recently used idle server (unused for at least a minute); if none can be stopped, the new server waits.

A project or local config file may only turn language servers off; `command`, `maxServers` and `enabled: true` in project or local files are ignored with a warning. If your user config sets `codeGraph.enabled` to `false`, project and local files cannot turn language servers back on.

Language servers never start in untrusted folders, in plan mode, or when the `cmd` permission row is `deny`. In build mode (or when `cmd` is `ask`/`review`), Koichi asks once with a non-blocking approval card and lets the edit finish. `koichi outside list`, `koichi outside approve language-server <name>`, and `koichi outside remove language-server <name>` manage approvals, and `koichi doctor env` reports server status without starting any server.

If you have no TypeScript server of your own, Koichi can use the TypeScript 7 or newer package in the project's `node_modules`. It runs the package's native program directly, only after the folder is trusted. The project's copy is not used when you have your own TypeScript server, even one that is switched off or whose `command` is broken. The approval covers the program's bytes, so a changed copy asks again, and the bytes are checked again before every start.
