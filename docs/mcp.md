# MCP servers

Koichi can use tools from MCP (Model Context Protocol) servers that run on this computer. A server is a program you name in your config. Koichi asks before a server starts, treats everything the server sends as untrusted data, and keeps you in charge of which tools are on, changed, off or always allowed. This page covers setup, the commands, what gets asked in each mode, what "changed" means, the limits, and what is not supported yet.

## Setup

Add an `mcp` block to your user config file (`~/.koichi/config.json`), or to a project config file (`.koichi/config.json` or `.koichi/config.local.json`):

```json
{
  "mcp": {
    "servers": {
      "github": {
        "command": "npx",
        "args": ["-y", "some-mcp-server@1.2.3"],
        "env": { "GITHUB_TOKEN": "${GITHUB_TOKEN}" },
        "purpose": "issues and pull requests"
      }
    },
    "showInFull": ["github__list_issues"]
  }
}
```

- `command` and `args` are the program Koichi starts. `env` adds variables to it; `${NAME}` is filled in from your own environment when the server starts. Values from your own config, and from a project server once its exact definition is approved, are taught to the scrubber so they stay out of text everywhere; an unapproved project server's values are only hidden on cards and listings for that server.
- `disabled: true` leaves a server out. `type: "stdio"` is accepted and optional.
- `purpose` is one line that tells the model what the server is for. Only the user config file sets it; a project file's `purpose` is ignored with a warning.
- `showInFull` lists real tool names (`<server>__<tool>`) that are offered to the model directly besides `mcp_search` and `mcp_call`. Only the user config file sets it. When every usable (`on`) remembered tool of every approved server fits together within 10,000 tokens, all of those tools are shown in full without being listed; if an approved server has not been listed yet, only the listed names are shown. When the tools do not all fit together, only the listed names are shown. The tools are measured together as the serialized tools list, with its brackets and commas; a listed tool that would go over is dropped with a warning. Tools that clash with a built-in tool or with another tool's name in different case are left out with a warning.
- `url` and `headers` are refused for now: servers reached over the internet are not supported yet.
- Unknown keys give a warning and are ignored.

A project server is read even when the project config is not trusted, but only as an unapproved server: nothing starts, and its name is not shown to the model until you approve it. A project file never replaces a server with the same name from your user file.

Approving a server works like any other outside program:

```sh
koichi outside approve mcp-server github
```

You can also approve it from the card Koichi shows when it is needed. Approving the server approves starting that program only. The first call still asks on its own.

## Commands

```sh
koichi mcp list                    # servers, where they are defined, approval, tools, always-allowed tools
koichi mcp allow <server__tool>    # always allow this exact tool definition
koichi mcp accept <server__tool>   # turn a changed tool back on; it still asks
koichi mcp forget <server__tool>   # remove an always-allow
```

These commands read your config, approvals, remembered tool definitions and the always-allow list directly. None of them starts a server, and `koichi mcp list` creates no files.

`koichi mcp list` shows for each server where it is defined, whether it is approved for its current settings, and each remembered tool as:

- **on**: usable. It asks before each call unless you allowed it for the session or always.
- **changed**: a definition other than the one last approved or checked, such as a new tool or one whose description or schema changed. The reason is printed next to it.
- **off**: not usable. The reason is printed next to it.

Tool names and reasons are written by the server. They are scrubbed of secrets, with control characters and terminal escape codes removed, and marked as text from the MCP server. An unapproved project server's own variable values are also hidden on its card and in its listings; in a tool name only values of 8 characters or more are hidden, so ordinary words stay readable for typing a command. Always-allowed tools are listed too; one tied to an earlier version of a tool says it will ask again.

`koichi mcp allow` and `koichi mcp accept` work only from an interactive terminal. They print the tool's description and schema first, marked as text from the server, and ask before writing anything. Inside a Koichi run they are refused, like `koichi outside approve`. Both act only on the definition the person was shown: if it changed while you were reading it, the command fails with a clear message instead of accepting the newer one.

`koichi mcp forget` removes an always-allow. It needs no terminal and is fine from anywhere a person types it.

Each failure prints one plain line and exits with code 1: an unknown server, an unknown tool, a server that is not approved, or a server with nothing remembered yet. `koichi mcp list` with nothing configured prints one line and exits with code 0.

## What gets asked in each mode

Everything a server sends is data. Its names, descriptions, schemas, hints, guide text, results and errors are written by strangers: they never start a program, open a connection, grant a permission, choose a file path, or count as your words.

- **Approving the server.** Starting a server needs your approval for that exact definition: command, arguments, variables, and the files they name. A changed server definition needs approval again. Only your own servers and approved project servers are offered to the model; the prompt lists them by name and purpose, at most 500 tokens, and only when servers exist.
- **While a server runs.** Only taking its approval back stops an idle server by itself, within about two seconds. A change to its definition, its program or its script on disk is noticed the next time anything uses the server; the server is then stopped before it gets another call. Changes to other files it was given, such as a database or a log it writes, do not stop it, but the next start needs approval again.
- **When a server stops.** Koichi closes its input, gives it a short time to finish, then stops it and the programs it started. A program that cut itself loose earlier can stay behind: on Windows when the one that started it had already ended, on macOS and Linux when it moved to a session of its own.
- **How the model calls tools.** The model gets two bridge tools, `mcp_search` and `mcp_call`, when servers exist. They also appear when a project defines a server nobody has approved yet, because searching for it is what brings up the approval question; its name stays out of the prompt until you approve it. Tools in `showInFull`, and all usable remembered tools when they fit together within 10,000 tokens, are added as real tools too. Code mode leaves MCP tools out.
- **Build.** Each call asks unless you allowed that tool for the session or always allowed it. The card shows the tool's description and schema. A changed tool asks as every call does, with "changed since it was approved" and what changed on the card; a yes there accepts that definition.
- **Smart.** A second model reviews risky calls. A changed tool whose check is clean goes back on by itself; a tool turned off is held with the same card. An always-allow for that exact definition is used before the always-ask step.
- **Auto.** In the automatic tier an approved server's calls run without asking. A changed tool whose check is clean goes back on by itself; a tool that is off is refused with a notice.
- **Unattended runs.** Nobody is there to ask. Only approved servers can be used, under the auto rules; anything that would need a person's answer is refused. When the model searches for a server that is not approved, it is told the server is not approved and cannot be approved in this run; nothing starts and no question is raised.
- **Plan.** Nothing may start. `mcp_search` answers from remembered definitions only. A search naming an unapproved server is refused with a plain message that it cannot be approved in this run. Tools that are `changed` or `off` cannot be called in plan or unattended runs.

An always-allow is tied to one exact tool definition. A changed definition no longer matches it and asks again. Allow-for-the-session grants work the same way for one session. To skip the question for a server tool, name it exactly as `<server>__<tool>` in `approvals.allow` in your own config file, for example `"approvals": { "allow": ["github__list_issues"] }`. The rule is kept only when `<server>` is a configured server (in your own file or a project file) or a remembered server; any other name is ignored with a warning. A rule in a project config never allows a server tool. A rule for a whole class of tools (such as `"opaque"`) never covers a server tool. A rule only skips the question: a tool that is changed or off still asks or is refused, and plan mode still refuses. The answer to the server card never answers a call.

## What "changed" means

Each tool definition has a hash over its name, description, input schema and hints. The first list after you approve a server is the baseline: its tools are on. Later listings compare each tool by that hash:

- A new tool, or one whose definition changed, is `changed` (unchecked) and is not used until it is checked or accepted.
- At attended turns in smart and auto, a model check reviews new and changed definitions, including the baseline list. A large list is split over several calls so a check request stays under 60,000 characters; a single definition too large to fit is not checked, and the tool stays unchecked until you accept it. In build and plan no automatic check runs. A result other than clean (suspicious or new powers) turns the tool off in smart and auto. A tool whose check gives no answer is asked about at most three times per session for the same definition; after that it is not checked again, search keeps saying its text was not checked, and a changed tool stays unusable until you accept it. A missing answer shows a warning once. A new or changed tool stays unchecked until it is checked or accepted. Once you accept an exact definition with `koichi mcp accept`, a yes on its card, `koichi mcp allow`, or always allowing it, that definition is turned on and the automatic check does not review it again or turn it off; a later change with a different hash is checked as usual. Accepting is not a text check: search still says when the text was not checked, and the automatic check never counts as your acceptance.
- Any change to the server's own definition (command, arguments, variables, or a file they name) is a new outside item and needs approval again.
- Changing a tool's definition stops an always-allow from matching it.

## Limits

- A listing holds at most 500 tools and 500 resources, over at most 50 pages each. Descriptions are cut at 4,000 characters, the server's guide at 20,000, an input schema at 100 KB, and error text at 2,000 characters. An input schema with too many fields or patterns to check quickly is refused and the tool is reported unusable. The schema shown to the model for a tool offered in full is a cleaned copy (secrets scrubbed, hidden characters removed, markers escaped); checks and the definition hash use what the server sent.
- Error text that comes from a server is cleaned before it is kept or shown: hidden characters and markers are removed and secrets are scrubbed before cutting.
- Starting a server is limited to 8 seconds, the handshake to 30 seconds, listing to 30 seconds, and one call to 10 minutes. A call also ends when the server sends nothing for 2 minutes.
- Results are untrusted text. Pictures, audio and links are described in words; an error answer stays an error answer. Large results go through the same spill as any other tool output.
- If the connection breaks during a call, Koichi records that the call may have happened and tells the model so. The call is never repeated.
- Remembered definitions are stored per approved server definition in Koichi's state folder (`mcp/`). A record that cannot be read makes the next listing's tools `changed` until you accept them.
- A server tool named `resource` wins over the resource reader for that server; its resources are then reported unavailable and are not listed as readable.

## Not supported yet

- Servers over the internet: `url` and `headers` are refused.
- Logging in to a server, including OAuth flows.
- Reading `.mcp.json` files from other tools. Koichi reads only its own config files.
- Sampling, elicitation and roots: a server that asks for model output or user input mid-call ends that call with a clear error.
