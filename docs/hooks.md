# Hooks

A hook is a small program or script that Koichi runs at a fixed moment, such as when a turn ends or before a tool call. Hooks are off until a person approves each exact hook. A project hook is off until you approve it, even in a folder you trust. Hooks live in your user config or a project config, and every one needs approval before it can start.

A hook's output is data. Except for an auto-approve hook's limited yes in your own config, it never grants a permission, chooses a file path, or counts as your words. A bodyguard is a helper, not a security wall: the gateway, permissions, reviewer and approvals decide first. Use operating system permissions or a container for anything that must never be touched.

## The four jobs

Each hook has a name and one `job`. The name uses lowercase letters, digits and single hyphens, up to 64 characters.

### Notify

A notify hook runs when something happens. It is fire and forget: it cannot stop a turn or a tool call. By default it runs on all three events.

`on` can list `settled`, `failed` and `question`.

- `settled`: the turn and all queued follow-ups are finished.
- `failed`: the last run failed, timed out or paused for good.
- `question`: Koichi needs an answer or an approval. The title holds the tool name and a short scrubbed title, never file contents.

The hook gets this on standard input:

```json
{"event":"settled","session":"s-1","project":"/path/to/app","status":"completed","title":"Fix the tests"}
```

The title is cleaned of secrets, control characters and hidden characters, and cut at 200 characters. The hook's output is ignored. A nonzero exit or a timeout shows a warning and the turn carries on. Koichi runs at most four notify hooks at once. A command-line run waits for its notify hooks before exiting, within their time limit.

### Bodyguard

A bodyguard runs before a tool call, after the gateway, the ledger rules, the reviewer and any person's yes, and before the workspace lease and the tool's approval. It runs for calls made directly and for calls made from code mode. Read-ahead is off for a tool a guard covers. Matching guards run in config order; the first refusal wins.

The hook gets this on standard input:

```json
{"event":"before-tool","session":"s-1","project":"/path/to/app","mode":"build","tool":"write_file","args":{"path":"notes/plan.md","content":"hello"},"path":"/path/to/app/notes/plan.md"}
```

It must answer on standard output with exactly one JSON object and exit with code 0:

```json
{"decision":"allow"}
```

or

```json
{"decision":"refuse","reason":"Please do not write files named secret."}
```

Any other answer fails closed: no output, extra text, another key, another decision, a missing reason, a nonzero exit, a timeout or a call too large to send is treated as broken and refuses the call. The reason is scrubbed, marker-escaped, cut at 500 characters, and shown to the model only as untrusted text inside Koichi's own marker. When a guard breaks, the model gets Koichi's own fixed sentence and you see the detail. The full output goes to a file in the state folder under `hook-output`.

`tools` limits a guard to named tools; without it, it covers every tool.

### Janitor

A janitor changes files without being asked by the model. It has two moments:

- `edit`: after a file tool finishes and its result is recorded, inside the same workspace lease. File tools are `write_file`, `edit_file`, `hashline_edit`, `move_path` and `delete_path`. This is the default.
- `settled`: once after the last queued follow-up, while holding the workspace lease. It does not run after an interrupted turn, a stop or a failed turn. `settled` janitors run after chat turns, not after `koichi run` or other graph runs.

The hook gets this on standard input:

```json
{"event":"edit","session":"s-1","project":"/path/to/app","files":["notes/todo.txt"]}
```

For `settled`, `files` is an empty list. There is no answer to print; exit code 0 means it worked. Anything it prints is ignored on success. On a failure or timeout Koichi shows a warning, saves the output in the state folder, and the turn carries on.

An edit janitor costs two snapshots per edit: one before and one after. Koichi records every file the janitor changed as one `hook.changed` event, drops those files from what the model has read so the next edit asks for a read again, and tells the model to read them again. Those changes do not count as model edits and are not called your edits. Verification, rewind and rollback use the newer hashes, and rewind or rollback restores the files. A janitor's changes are found by comparing the folder before and after it runs, so an edit you save while a janitor is running counts as the janitor's change and a rewind undoes it. A rewind or rollback that refuses changes no files.

The next prompt, a rewind and a fork wait for a running clean-up (`settled`) janitor to finish. In a folder that is not trusted, no janitor runs, not a project's janitor and not your own, and Koichi does not ask about one. If the folder is busy, a clean-up janitor is skipped with a warning and the next prompt is not blocked.

### Auto-approve

An auto-approve hook can answer a permission question for you. It exists only in your user config, uses `script` instead of `command`, and runs as a plain JavaScript function in a sandbox with a two-second limit and 64 MB of memory. The sandbox has no `require`, no file system and no network. Koichi runs the exact script bytes it approved, never a second read.

The script defines `decide(event)` and returns `true` for yes. Any other value, a thrown error, a timeout or a non-boolean answer means no answer.

It gets this event object:

```json
{"tool":"write_file","args":{"path":"notes/plan.md","content":"hello"},"path":"/path/to/app/notes/plan.md","mode":"build","project":"/path/to/app","session":"s-1","category":"writeProject","effectClass":"file_write"}
```

An auto-approve hook runs only for a question (`ask` verdict) in an attended session, not in plan mode, not in the automatic tier, and only when the call does not copy text from a recent tool result that neither you nor the model wrote before. It runs before the AI reviewer, like your own rule. A yes is logged as `hook.answered`. A bodyguard still runs after a yes.

A yes is given only for these cases:

- File changes inside the project made with `write_file`, `edit_file`, `hashline_edit`, `move_path` or `delete_path`, when no touched path is protected. For `move_path`, both `from` and `to` are checked and `from` must be a regular file, not a directory. `delete_path` of a directory is not answered. Protected paths include policy and Koichi config files, secrets, `.git`, skill folders (a `skills` folder at the project root or directly inside a folder whose name starts with a dot), `AGENTS.md`, `CLAUDE.md`, `Makefile`, `GNUmakefile`, package manifests and lock files (matched without case, after stripping trailing dots, spaces and alternate streams). Auto-approve also does not answer writes inside `.husky`, `.githooks`, `.devcontainer`, `.vscode`, `.idea` or `.github/workflows` folders, or to `.envrc`, `.pre-commit-config.yaml`, `lefthook.yml`, `.lefthook.yml` and `.gitlab-ci.yml` (and their `.yaml` spellings); other config files such as `conftest.py`, `build.rs`, or eslint, jest and vitest config are ordinary project files here.
- Commands where every stage matches a fixed table row — program, subcommand, exact flag name, flag value kind and positional kind. Any unlisted program, subcommand, flag or token goes to the normal approval. A command with a `cwd` other than the project root, file redirects (`>`, `>>`, `<`), URLs (except inside search text for `grep` and `rg`), paths outside the project, symlinks escaping the project, hard-linked files, protected path operands, response files (`@file`), shell variables and leading `=`/`-` path tokens are not answered:
  - Versions (exact): `git --version`, `node --version`, `bun --version`, `cargo --version`, `go version`, `python --version`, `dotnet --version`.
  - `git` (optional leading `--no-pager`): `status` (`-s`, `--short`, `-b`, `--branch`, `--porcelain`), `diff`/`show`/`log` (`--stat`, `--name-only`, `--name-status`, `--cached`, `--staged`, `--oneline`, `--graph`, `--all`, `--decorate`, `--no-color`, `-p`, `--patch`, `-w`, `-n N`, `-N`, `-U N`, refs, paths, `--` paths), `blame <path>`, `ls-files`, `rev-parse` (`--show-toplevel`, `--abbrev-ref`, `--short`, `--verify`, refs), `describe` (`--tags`, `--always`, `--dirty`), `shortlog` (`-s`, `-n`, `-e`), `grep` (`-n`, `-i`, `-l`, `-w`, `-c`, `-F`, `-E`, pattern, `--` paths), `branch` (no args, or `-a`, `-r`, `-v`, `-vv`, `--list`, `--show-current`), `tag` (no args, or `-l`, `--list`), `add <paths>`, `switch <name>` or `switch -c <name>`, `checkout -b <name>`. Nothing else (`commit`, `merge`, `restore`, `stash`, `push`, delete, force and abort are not answered).
  - `npm`, `pnpm`, `yarn`, `bun`: `test` alone, or `run <name>` alone (plain script name, not lifecycle names like `preinstall`/`postinstall`/`prepare`/`publish`). `bun test` also allows paths, `-t <text>`, `--timeout <N>` and `--bail`.
  - Local scripts: `bun <file>`, `node <file>`, `deno run <file>`, `python|python3|py <file>` where `<file>` is an existing regular file inside the project (further args: word, path, or `--[a-z][a-z0-9-]*` without `=`). `python -m` allows `pytest`, `mypy`, `ruff check|format`, `black` (same rows as the tools) and `unittest` (words only).
  - Checks and tests: `pytest` (paths, `-q`, `-v`, `-vv`, `-x`, `-s`, `-k`, `-m`, `--maxfail`, `--tb=<word>`, `--lf`, `--ff`), `mypy` (paths), `ruff check` (`--fix`, `--diff`, paths), `ruff format` (`--check`, `--diff`, paths), `black` (`--check`, `--diff`, paths), `gofmt` (`-l`, `-w`, paths), `rustfmt` (`--check`, paths), `eslint` (`--fix`, paths), `prettier` (`--check`, `--write`, paths), `biome check|format` (`--write`, paths), `tsc --noEmit` with optional `-p <path>`, `vitest run` (`-t`, paths), `jest` (`-t`, paths), `mocha` (`-g`, paths).
  - Builds: `cargo build|check|test|clippy|fmt|doc|bench` (`--release`, `--all`, `--workspace`, `--all-targets`, `--all-features`, `--offline`, `--locked`, `-q`, `-v`, `--check` on `fmt`, `-p <word>`, one optional word on `test`), `go build|test|vet|fmt` (`-v`, `-race`, `-short`, `-run`, `-count`, `-timeout`, also with `=`, packages; no `-o`), `dotnet build|test` (`--no-restore` required, `--nologo`, `-c <word>`, `--configuration <word>`, optional single path), `make` (target words, `-jN`, `-j N`, `--jobs=N`, `-k`, `-s`, `-n`).
  - Plain tools: `ls` (`-l`, `-a`, `-h`, `-t`, `-r`, `-R`, also combined, paths), `cat` (`-n`, paths), `head` and `tail` (`-n N`, `-N`, paths), `wc` (`-l`, `-w`, `-c`, paths), `uniq` (at most one path), `sort` (`-n`, `-r`, `-u`, `-k N`, paths; no `-o`), `grep` and `rg` (`-n`, `-i`, `-l`, `-w`, `-c`, `-F`, `-E`, `-r`, `-v`, `-A`/`-B`/`-C`/`-m N`, `-g`, `-t`, `-e`, pattern, paths), `pwd`, `echo` (plain text), `mkdir` (`-p`, paths), `touch` (paths), `cp` and `mv` (exactly two paths; source must be a regular file, both sides checked). For `grep`, `rg` and `git grep`, only their path operands are checked for protected names, not the search pattern.

Anything not listed above goes to the normal approval, and a hook never sees it. This includes MCP calls, network calls, outside writes, policy files, skills, package settings, verification, plan mode, unattended runs, the automatic tier, arguments copied from a tool result, background commands, wrappers, leading variable assignments, path executables, package installs, `git push` and `git commit`. `tools` limits which tools the script is asked about.

## Config keys

Hooks go in the `hooks` object of your user config (`~/.koichi/config.json`, or the file set by `KOICHI_USER_CONFIG`), or of a project `.koichi/config.json` or `.koichi/config.local.json`.

```json
{
  "hooks": {
    "turn-done": { "job": "notify", "command": "node", "args": ["/path/to/hooks/turn-done.js"], "on": ["settled", "failed"] }
  }
}
```

| key | jobs | meaning |
|---|---|---|
| `job` | all | `notify`, `bodyguard`, `janitor` or `auto-approve`. Exact lowercase only. |
| `command` | notify, bodyguard, janitor | Program to start. Use the full path for scripts in `args`. |
| `args` | notify, bodyguard, janitor | List of text arguments. |
| `env` | notify, bodyguard, janitor | Extra variables. `${NAME}` is filled from your environment at start. Names starting with `KOICHI_` are refused. |
| `code` | notify, bodyguard, janitor | List of 1 to 20 files or folders to check as code. Relative paths use the project folder. Refused for script hooks. A missing or unreadable path makes the hook broken. |
| `script` | auto-approve only | Full path of the JavaScript file. User config only, and it replaces `command`. |
| `on` | notify, janitor | Moments to run. Notify default: `settled`, `failed`, `question`. Janitor default: `edit`. |
| `tools` | bodyguard, auto-approve | Tool names to cover. Default: every tool. |
| `timeoutSeconds` | notify, bodyguard, janitor | Whole number from 1 to 120. Defaults: notify 10, bodyguard 10, janitor 30. Auto-approve uses its own 2-second sandbox limit. |

A user hook wins over a local or project hook with the same name. A later duplicate is off with an error. A broken item, such as an unknown key, a wrong job spelling, a missing `command` or `script`, or a project auto-approve hook, is off and shown as broken in `koichi outside list`; the other hooks still work. A project cannot add an auto-approve hook or a `script` hook.

Hooks start in a folder in Koichi's state folder, never in the project: package runners look at folders above their working folder. The project path is in the JSON. A program that wants to change the project folder must do so itself. Each hook's output is limited to 1 MB. On Windows, programs started by a hook are stopped with the hook, except programs that another service starts for it, such as a scheduled task or WMI.

## Approving hooks

Every hook is off until a person with the admin scope approves that exact item. Approval is stored in Koichi's state folder, never in the project. It covers the job, command, arguments, variables, tools, moments, time limit and the files the program starts or runs, such as the script named in `args`, the `script` file, or a preload or module named in a loader variable. Any byte change asks again. Files inside a folder named by a loader environment variable (such as `NODE_PATH` or `PYTHONPATH`) are covered too: adding, changing or removing any file there asks again. A hook is refused when that folder cannot be checked, for example with more than 2,000 files or 64 MB. Variables that name general folders are the exception: files inside a folder named by `PATH`, `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `PYTHONHOME`, `DENO_DIR` or a package manager's own settings variable are not covered, and the item's warning names the variable and the folder. Files that a script or program loads by itself are likewise not covered. One changed byte in the definition or the script turns off exactly that item; the other hooks keep working.

A hook's variables are read for paths whatever the variable is called. A file whose name ends with a code or settings extension (such as `.js`, `.py`, `.sh`, `.exe`, `.dll`, `.so`, `.wasm`, `.yaml`, `.toml`, `.ini`, `.env` or `.pth`), or that starts with `#!`, is covered as code in your own and in project hooks: changing that file asks again and stops a running hook that uses it. The folders named by `GEM_PATH`, `GEM_HOME`, `LUA_PATH`, `PSMODULEPATH`, `PYTHONUSERBASE`, `PHP_INI_SCAN_DIR` and `VIRTUAL_ENV` are covered as code folders, also in project items. Every other file or folder a variable names is either covered or named on the card. In your own hooks a data file, a folder or a missing path with an existing parent folder is named in a warning ("can change without a new question") instead of hashed; a hook that creates its own database or log folder on first run therefore keeps working. In project and local hooks a data file a variable names is hashed as before, while a named folder is shown in a warning. The same warning is shown for a folder named in `args`. Put folder names in the `code` setting to cover their contents.

A variable value may hold `${NAME}`. The value is filled from the environment only to find the path. A filled value that is a list is read path by path; when one written value gives several paths, their labels get ` (1)`, ` (2)` and so on in a stable order. A file from a filled list that a project item cannot have checked, for example because it is over the size limit or leaves the project through a link, is named instead of refused. An item filled from a list in the environment can ask again when that list changes. The card, warnings and errors show the value as written, such as `${MY_LIB}/plugins`, never the filled value, because a filled value may be a secret. Paths in `args` or a variable are read through plain and quoted paths, `;` lists, `,` lists (the whole text is tried first because a comma may be part of a name), `:` lists outside Windows, `file:///` addresses, `--flag=path` and `--flag path`, JSON strings and keys at any depth, and Lua templates. A Lua template cuts at the last slash before the first `?` (`/x/o?.lua` names the folder `/x`), and the text as written is still tried because `?` is legal in a Linux folder name. A path label for a variable whose name looks like a secret or whose value is a secret is shown as `a path hidden here`. Paths starting `~/` or `~\` are named as not covered without checking the disk.

The path reader has stated limits. It does not read a bare name without a slash or a dot (programs start in the state folder, not the project), does not expand `~` or shell variables other than `${NAME}`, does not split a `:` list on Windows, ignores a path a program builds while it runs, does not follow glob or regular expression patterns, and does not use Lua's `!` substitution. A path written in one of those forms is not named or covered; list its folder under `code` if it holds code. Device, pipe and network paths such as `C:\logs\NUL` or `\\host\share` are named without being opened. Files a program finds without its settings naming them are not covered.

Lists and JSON inside an argument are read the same way, up to 1,000 path-like entries each. An argument with more is named on the card as holding more paths than can be checked.

The optional `code` setting lists 1 to 20 paths, files or folders, in your own config or a project config. Each file there is covered as code and each folder is covered with all the files inside it; adding, changing or removing any file asks again. Relative paths work as they do in `args`, starting in the project folder. A path in `code` that is missing, larger than the limit, has too many files, or cannot be read makes the hook broken for every job with a command. `code` is refused for a script hook. A path covered by `code` gets no "not covered" warning from a variable or argument that names it or something inside it. The setting itself is part of the approved definition, like any other key.

```sh
koichi outside list                 # hook name, job, state and owner
koichi outside approve hook NAME    # approve the exact current definition
koichi outside remove hook NAME     # remove approval and stop a running hook at once
```

`koichi outside remove` takes back every approval for that name, for both your own hook and a project hook.

You can also approve from the card Koichi shows. The card shows the job, when it runs, tools, time limit, the command or script path and the first lines of a script, with secrets scrubbed and markers escaped.

When Koichi needs a tool call and finds a hook that is not approved, or whose definition changed:

- **Build** pauses once per session and shows the card. A yes approves that exact definition. A no keeps only that hook off and the tool call goes on under its normal rules.
- **Smart** holds the card for a person while work continues. The hook stays off until someone answers.
- **Auto** holds the card the same way while work continues. Auto-approve hooks themselves never answer in the automatic tier.
- **Plan** asks nothing. New and changed hooks are off.
- **Unattended** asks nothing. It warns once per hook and the run continues with the hook off.

A changed bodyguard blocks every tool call, including reads. This also holds when its job was changed to another job or its definition was broken, because Koichi remembers from the approval record that it was a bodyguard. Removing the whole hook takes effect at the next run. A hook added while a run is going stays off for that run, even if an approval record for it exists, and is only considered on the next run.

## Modes and folders

- **Build**: approved notify, bodyguard, janitor and auto-approve hooks work. New or changed hooks ask as above.
- **Smart**: approved hooks work as in build. Smart holds new or changed hook cards without pausing.
- **Auto**: in the automatic tier, auto-approve hooks never answer; the automatic rules decide. Other approved hooks still work.
- **Plan**: notify and bodyguard hooks run. No janitor runs. Auto-approve never answers. No new or changed hook asks. Switching to plan mode during a running turn applies from the next turn for edit janitors.
- **Unattended**: only already approved hooks run. New or changed hooks are off with a warning. Auto-approve never answers.
- **Untrusted folder**: no janitor runs, neither a project's nor your own, and none is asked about. Bodyguard and notify hooks still work in the state folder; the project path is in the JSON. A project hook still needs your approval first.

## When a hook breaks

- A **bodyguard** that crashes, hangs, prints nonsense, prints extra keys or exits nonzero refuses that call. The model gets Koichi's fixed sentence, never the hook's raw output. You see the detail and the saved output file.
- A **notify** hook that crashes, hangs or prints nonsense only warns; the turn and tool calls go on.
- A **janitor** that crashes or hangs warns and saves its output; the turn goes on. Changes it made before failing are still recorded.
- An **auto-approve** script that crashes, hangs or returns anything other than exactly `true` gives no answer, so the normal approval is asked.
- A broken config item is off and listed as broken. A broken or changed hook that was a bodyguard blocks every tool call as described above. When a config file cannot be used and the approvals file is damaged at the same time, every tool call is refused until both are repaired.

## What a hook cannot do

- A notify, bodyguard or janitor hook cannot grant a permission or loosen a rule. It can only add a refusal, send a notification or change files that Koichi records and protects. A bodyguard is a helper, not a security wall, and the gateway decides first.
- An auto-approve hook can only answer the limited list above, only in your own config, and only when someone is there. It cannot answer MCP, network, outside writes, protected files, verification, plan mode or unattended runs. It cannot rewrite a tool call.
- A hook's output is data. A forged marker or fake instruction in a reason stays escaped untrusted text. It never counts as your words.
- A hook cannot rewrite a tool call or its arguments, continue a finished run, call a model, open an address or use MCP for you. It cannot add another hook; a hook written into your user config by a script stays off because it was added mid-run and nobody approved it.
- Project hooks cannot replace your own hook with the same name, add an auto-approve hook or add a script hook.

## Examples

Every example below is run by a test. Put each file in a real folder on your computer and use its full path in the config. The examples use `/path/to/hooks` only as a sample path.

### Notify

The script writes each event as a line to `events.log` in the folder where it starts (the state folder). Show the line yourself, send it to a chat program, or read it with `tail`.

```js
const fs = require("node:fs");
let text = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (part) => { text += part; });
process.stdin.on("end", () => {
  const event = JSON.parse(text);
  fs.appendFileSync("events.log", JSON.stringify(event) + "\n");
});
```

```json
{
  "hooks": {
    "turn-done": {
      "job": "notify",
      "command": "node",
      "args": ["/path/to/hooks/turn-done.js"],
      "on": ["settled", "failed"]
    }
  }
}
```

This hook gets:

```json
{"event":"settled","session":"s-1","project":"/path/to/app","status":"completed","title":"Fix the tests"}
```

### Bodyguard

This guard refuses a write whose path contains `secret`, and allows every other write.

```js
let text = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (part) => { text += part; });
process.stdin.on("end", () => {
  const call = JSON.parse(text);
  const path = call.args && call.args.path ? String(call.args.path) : "";
  if (call.tool === "write_file" && path.includes("secret")) {
    console.log(JSON.stringify({ decision: "refuse", reason: "Please do not write files with secret in the name." }));
  } else {
    console.log(JSON.stringify({ decision: "allow" }));
  }
});
```

```json
{
  "hooks": {
    "no-secret-writes": {
      "job": "bodyguard",
      "command": "node",
      "args": ["/path/to/hooks/no-secret-writes.js"],
      "tools": ["write_file"]
    }
  }
}
```

This hook gets:

```json
{"event":"before-tool","session":"s-1","project":"/path/to/app","mode":"build","tool":"write_file","args":{"path":"notes/secret-plan.txt","content":"hello"},"path":"/path/to/app/notes/secret-plan.txt"}
```

It answers `{"decision":"refuse","reason":"Please do not write files with secret in the name."}`, and for other writes `{"decision":"allow"}`.

### Janitor

This edit janitor removes trailing spaces and tabs from the edited files. It changes only the files named in the event, inside the project path from the event.

```js
const fs = require("node:fs");
const path = require("node:path");
let text = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (part) => { text += part; });
process.stdin.on("end", () => {
  const event = JSON.parse(text);
  for (const file of event.files) {
    const full = path.join(event.project, file);
    if (!fs.existsSync(full)) continue;
    const before = fs.readFileSync(full, "utf8");
    const after = before.replace(/[ \t]+$/gm, "");
    if (after !== before) fs.writeFileSync(full, after, "utf8");
  }
});
```

```json
{
  "hooks": {
    "trim-spaces": {
      "job": "janitor",
      "command": "node",
      "args": ["/path/to/hooks/trim-spaces.js"],
      "on": ["edit"]
    }
  }
}
```

This hook gets:

```json
{"event":"edit","session":"s-1","project":"/path/to/app","files":["notes/todo.txt"]}
```

It prints nothing and exits with code 0.

### Auto-approve

This script answers yes only for writes to Markdown files. Put it in your own config file, not a project config file.

```js
function decide(event) {
  return event.tool === "write_file" && String(event.args.path || "").endsWith(".md");
}
```

```json
{
  "hooks": {
    "ok-markdown": {
      "job": "auto-approve",
      "script": "/path/to/hooks/ok-markdown.js",
      "tools": ["write_file"]
    }
  }
}
```

This script gets:

```json
{"tool":"write_file","args":{"path":"notes/plan.md","content":"hello"},"path":"/path/to/app/notes/plan.md","mode":"build","project":"/path/to/app","session":"s-1","category":"writeProject","effectClass":"file_write"}
```

It answers with the boolean `true` for a Markdown write and `false` or any other value for everything else.
