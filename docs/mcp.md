# MCP servers

Koichi can use tools from MCP (Model Context Protocol) servers: programs that run on this computer, or servers reached over HTTPS. A server is named in your config. Koichi asks before a server starts or connects, treats everything the server sends as untrusted data, and keeps you in charge of which tools are on, changed, off or always allowed. This page covers setup, login, the commands, what gets asked in each mode, what "changed" means, the limits, and what is not supported yet.

## Setup

Add an `mcp` block to your user config file (`~/.koichi/config.json`), or to a project config file (`.koichi/config.json` or `.koichi/config.local.json`). A program server looks like this:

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

A server reached over HTTPS uses `url` and optional `headers` instead of `command`, `args` and `env`:

```json
{
  "mcp": {
    "servers": {
      "docs": {
        "type": "http",
        "url": "https://mcp.example.com/mcp",
        "headers": { "Authorization": "Bearer ${DOCS_KEY}" },
        "purpose": "company docs search"
      }
    }
  }
}
```

- `command` and `args` are the program Koichi starts. `env` adds variables to it; `${NAME}` is filled in from your own environment when the server starts. `type: "stdio"` is accepted and optional for a program.
- `url` is the address of an HTTPS server. Plain `http://` is accepted only for `localhost`, `127.0.0.1` and `[::1]`, for a server on this computer. A username or password in the address and `${...}` placeholders in the address are refused. `type: "http"` or `type: "streamable-http"` is accepted and optional. The old `sse` type is refused with a plain reason; use the server's newer address.
- `headers` holds extra header lines for an HTTPS server; `${NAME}` is filled in from your own environment when Koichi connects. Header values have the same limit of 8 KB, control characters are refused, and headers Koichi sets itself (such as `Host`, `Content-Length`, `Connection`, `Transfer-Encoding`, `Mcp-Session-Id` and `Mcp-Protocol-Version`) are refused. Up to 50 headers are allowed. An `Authorization` header sends your own credential; Koichi then does not use its own login for that server.
- Values from your own config, and from a project server once its exact definition is approved, are taught to the scrubber so they stay out of text everywhere; an unapproved project server's values are only hidden on cards and listings for that server. That covers env values, header values (including the part after the scheme in `Authorization`) and URL query values. A server that receives a value can send it back in a form Koichi does not recognise.
- `code` lists 1 to 20 files or folders to check as code for a program server, in user, project or local config. Relative paths start in the project folder, as in `args`. A missing or unreadable path, a file larger than 64 MB, or a folder over the limits makes the server broken. It is refused for a `url` server. A path covered by `code` gets no "not covered" warning from a variable or argument that names it or something inside it. Files a server finds without its settings naming them are not covered.
- `disabled: true` leaves a server out.
- `purpose` is one line that tells the model what the server is for. Only the user config file sets it; a project file's `purpose` is ignored with a warning.
- `showInFull` lists real tool names (`<server>__<tool>`) that are offered to the model directly besides `mcp_search` and `mcp_call`. Only the user config file sets it. When every usable (`on`) remembered tool of every approved server fits together within 10,000 tokens, all of those tools are shown in full without being listed; if an approved server has not been listed yet, only the listed names are shown. When the tools do not all fit together, only the listed names are shown. The tools are measured together as the serialized tools list, with its brackets and commas; a listed tool that would go over is dropped with a warning. Tools that clash with a built-in tool or with another tool's name in different case are left out with a warning.
- Unknown keys give a warning and are ignored.

A project server is read even when the project config is not trusted, but only as an unapproved server: nothing starts, and its name is not shown to the model until you approve it. A project file never replaces a server with the same name from your user file.

Approving a server works like any other outside program:

```sh
koichi outside approve mcp-server github
```

You can also approve it from the card Koichi shows when it is needed. For a program server, approving approves starting that program only. For an HTTPS server, approving approves connecting to that address with those headers only; a login is separate. The first call still asks on its own.

For a program server, the variables and arguments are read for paths whatever the variables are called. Code and settings files a variable names (by extension or a `#!` first line) are hashed as code in your own and in project servers, and the folders named by `GEM_PATH`, `GEM_HOME`, `LUA_PATH`, `PSMODULEPATH`, `PYTHONUSERBASE`, `PHP_INI_SCAN_DIR` and `VIRTUAL_ENV` are hashed as code folders. Another folder, a data file in your own server, or a missing path with an existing parent folder is named in a warning on the card and in `koichi mcp list`; it can change without asking again. A project server hashes a data file a variable names, as before. A folder named in `args` gets the same warning, except for your own server where the data files line already says it. `${NAME}` in a variable or header value is filled from your environment at start; on the card and in warnings it stays as written because the filled value may be a secret. The forms read and the stated limits are the same as for hooks; see [Approving hooks](hooks.md#approving-hooks). Use the `code` setting to cover a folder whose contents should be checked.

## Login

A server that uses OAuth-style login is signed in with a command that needs a person at a terminal:

```sh
koichi mcp login docs
```

Login refuses a server that is not in your config, is disabled, is a program server, is not approved yet (it says how to approve it), already has an `Authorization` header in its config, or when there is no system keychain on this computer. A login may use more than one host for its issuer, token, registration, login page and logout addresses; Figma, for example, uses one host for its API and another for its login page. Every address must still use HTTPS (or plain HTTP on this computer when the server is on this computer), and none may contain a user name or password. Nothing is sent to the server before approval.

Before anything is opened, `koichi mcp login` shows the server's host and the login page's host, one per line, in ASCII `xn--` form, cleaned of control characters. If the login also uses another host, it prints those hosts on one more line before asking. Your login is only ever sent to the hosts shown, including at renewal and logout. To get the login page's address, Koichi first registers itself with the login service; that sends only its name and the local address the browser returns to. It then asks before opening your browser. Pressing Ctrl+C ends it cleanly. No access or refresh token is ever printed. If the browser cannot be opened, it says so and prints the login address, which works once, for you to open in a browser on this computer.

Some services, such as Figma, accept only apps they have listed themselves. They refuse Koichi's sign-in when it tries to register as a new app.

The login is kept in this computer's system keychain under Koichi's MCP service, split into entries so it fits Windows limits. It is tied to the server's address, its name, and where it is defined: a project server never gets the login of a user server with the same name. A partial or unreadable set of entries counts as not logged in. Other programs running as the same user can read the keychain, so this protects against other users, not against another program you run.

```sh
koichi mcp logout docs
```

`koichi mcp logout` works without a terminal, also for a disabled or unapproved server, and says whether there was a login. It removes Koichi's stored login and asks the login server to revoke it when that is possible. It does not change your config. If the login server does not confirm the revocation, Koichi still removes the local login and says the login may stay valid there until it expires.

A run never opens a browser and never asks you to log in. If a server needs a login during an attended run, a search or call result tells the model to have you run `koichi mcp login <server>`, and you see the same as a warning once per run. In an unattended run the server is skipped with a warning once per run, and the run continues. A skipped server does not hide the other servers' results.

## Commands

```sh
koichi mcp list                    # servers, where they are defined, approval, host, login, tools, always-allowed tools
koichi mcp login <server>          # sign in to an HTTPS server (interactive terminal needed)
koichi mcp logout <server>         # remove Koichi's stored login for a server
koichi mcp allow <server__tool>    # always allow this exact tool definition
koichi mcp accept <server__tool>   # turn a changed tool back on; it still asks
koichi mcp forget <server__tool>   # remove an always-allow
```

These commands read your config, approvals, remembered tool definitions and the always-allow list directly. None of them starts a server, and `koichi mcp list` creates no files and contacts no server.

`koichi mcp list` shows for each server where it is defined, whether it is approved for its current settings, and for an HTTPS server its address host and login state (without a configured `Authorization` header): `logged in`, `login expired` or `needs login`, worked out only from what is stored on this computer. Each remembered tool is shown as:

- **on**: usable. It asks before each call unless you allowed it for the session or always.
- **changed**: a definition other than the one last approved or checked, such as a new tool or one whose description or schema changed. The reason is printed next to it.
- **off**: not usable. The reason is printed next to it.

Tool names and reasons are written by the server. They are scrubbed of secrets, with control characters and terminal escape codes removed, and marked as text from the MCP server. An unapproved project server's own variable, header and URL query values are also hidden on its card and in its listings; in a tool name only values of 8 characters or more are hidden, so ordinary words stay readable for typing a command. Always-allowed tools are listed too; one tied to an earlier version of a tool says it will ask again.

`koichi mcp login`, `koichi mcp allow` and `koichi mcp accept` work only from an interactive terminal. `allow` and `accept` print the tool's description and schema first, marked as text from the server, and ask before writing anything. Inside a Koichi run they are refused, like `koichi outside approve`. Both act only on the definition the person was shown: if it changed while you were reading it, the command fails with a clear message instead of accepting the newer one.

`koichi mcp logout` and `koichi mcp forget` need no terminal and are fine from anywhere a person types them.

Each failure prints one plain line and exits with code 1: an unknown server, an unknown tool, a server that is not approved, a server with nothing remembered yet, or a refused login. `koichi mcp list` with nothing configured prints one line and exits with code 0.

## What gets asked in each mode

Everything a server sends is data. Its names, descriptions, schemas, hints, guide text, results and errors are written by strangers: they never start a program, open a connection, grant a permission, choose a file path, or count as your words.

- **Approving the server.** Starting a program server or connecting to an HTTPS server needs your approval for that exact definition: for a program, the command, arguments and variables; for an HTTPS server, the address and headers. A project server's definition also includes the files it names. A changed server definition needs approval again. Only your own servers and approved project servers are offered to the model; the prompt lists them by name and purpose, at most 500 tokens, and only when servers exist.
- **While a server runs.** Only taking its approval back stops an idle server by itself, within about two seconds (and closes an idle HTTPS connection). A change to its definition, its program or its script on disk is noticed the next time anything uses the server; the server is then stopped before it gets another call. For your own program servers, data files named in the arguments (such as a database, log or folder) never ask for approval again; scripts, libraries, settings files (`.env`, `.yaml`, `.toml`, `.ini` and the like) and files starting with `#!` still do, and a named folder counts as data. For project and local servers, changes to files they name still need approval again on the next start.
- **When a server stops.** Koichi closes its input, gives it a short time to finish, then stops it and the programs it started. A program that cut itself loose earlier can stay behind: on Windows when the one that started it had already ended, on macOS and Linux when it moved to a session of its own. HTTPS connections are closed, including ending the session where the server supports it.
- **How the model calls tools.** The model gets two bridge tools, `mcp_search` and `mcp_call`, when servers exist. They also appear when a project defines a server nobody has approved yet, because searching for it is what brings up the approval question; its name stays out of the prompt until you approve it. Tools in `showInFull`, and all usable remembered tools when they fit together within 10,000 tokens, are added as real tools too. Code mode leaves MCP tools out.
- **Build.** Each call asks unless you allowed that tool for the session or always allowed it. The card shows the tool's description and schema. A changed tool asks as every call does, with "changed since it was approved" and what changed on the card; a yes there accepts that definition.
- **Smart.** A second model reviews risky calls. A changed tool whose check is clean goes back on by itself; a tool turned off is held with the same card. An always-allow for that exact definition is used before the always-ask step.
- **Auto.** In the automatic tier an approved server's calls run without asking. A changed tool whose check is clean goes back on by itself; a tool that is off is refused with a notice.
- **Unattended runs.** Nobody is there to ask. Only approved servers can be used, under the auto rules; anything that would need a person's answer is refused. When the model searches for a server that is not approved, it is told the server is not approved and cannot be approved in this run; nothing starts and no question is raised. A server that needs a login is skipped with a warning once per run, and the rest of the run continues.
- **Plan.** Nothing may start or connect. `mcp_search` answers from remembered definitions only. A search naming an unapproved server is refused with a plain message that it cannot be approved in this run. Tools that are `changed` or `off` cannot be called in plan or unattended runs.

An always-allow is tied to one exact tool definition. A changed definition no longer matches it and asks again. Allow-for-the-session grants work the same way for one session. To skip the question for a server tool, name it exactly as `<server>__<tool>` in `approvals.allow` in your own config file, for example `"approvals": { "allow": ["github__list_issues"] }`. The rule is kept only when `<server>` is a configured server (in your own file or a project file) or a remembered server; any other name is ignored with a warning. A rule in a project config never allows a server tool. A rule for a whole class of tools (such as `"opaque"`) never covers a server tool. A rule only skips the question: a tool that is changed or off still asks or is refused, and plan mode still refuses. The answer to the server card never answers a call.

## What "changed" means

Each tool definition has a hash over its name, description, input schema and hints. The first list after you approve a server is the baseline: its tools are on. Later listings compare each tool by that hash:

- A new tool, or one whose definition changed, is `changed` (unchecked) and is not used until it is checked or accepted.
- At attended turns in smart and auto, a model check reviews new and changed definitions, including the baseline list. A large list is split over several calls so a check request stays under 60,000 characters; a single definition too large to fit is not checked, and the tool stays unchecked until you accept it. In build and plan no automatic check runs. A result other than clean (suspicious or new powers) turns the tool off in smart and auto. A tool whose check gives no answer is asked about at most three times per session for the same definition; after that it is not checked again, search keeps saying its text was not checked, and a changed tool stays unusable until you accept it. A missing answer shows a warning once. A new or changed tool stays unchecked until it is checked or accepted. Once you accept an exact definition with `koichi mcp accept`, a yes on its card, `koichi mcp allow`, or always allowing it, that definition is turned on and the automatic check does not review it again or turn it off; a later change with a different hash is checked as usual. Accepting is not a text check: search still says when the text was not checked, and the automatic check never counts as your acceptance.
- Any change to the server's own definition is a new outside item and needs approval again: for a program, its command, arguments and variables, and the scripts, libraries, settings files (`.env`, `.yaml`, `.toml`, `.ini` and the like) and files starting with `#!` it names; for an HTTPS server, its address or headers. For your own program servers, data files named in arguments are not part of the approval (a named folder counts as data); for project and local servers, files they name still count. A login is kept separately and is not part of the approval; logging out or logging in again does not need approval again.
- Changing a tool's definition stops an always-allow from matching it.

## Limits

- A listing holds at most 500 tools and 500 resources, over at most 50 pages each. Descriptions are cut at 4,000 characters, the server's guide at 20,000, an input schema at 100 KB, and error text at 2,000 characters. An input schema with too many fields or patterns to check quickly is refused and the tool is reported unusable. The schema shown to the model for a tool offered in full is a cleaned copy (secrets scrubbed, hidden characters removed, markers escaped); checks and the definition hash use what the server sent.
- Error text that comes from a server is cleaned before it is kept or shown: hidden characters and markers are removed and secrets are scrubbed before cutting. A refused address is shown as one plain sentence with the host only.
- Starting a program server is limited to 8 seconds, the handshake to 30 seconds, listing to 30 seconds, and one call to 10 minutes. A call also ends when the server sends nothing for 2 minutes. An HTTPS connection is allowed 10 seconds to connect, accepts response headers up to 64 KB, JSON or SSE messages up to 10 MB, queued SSE output up to 32 MB, and error bodies up to 64 KB. Login requests time out after 30 seconds and their answers are limited to 1 MB.
- An HTTPS server's own address decides what it may reach: a server on a public address can connect only to public addresses over HTTPS and never to this computer or a private network; a server whose own address is a loopback address may reach loopback. Redirects to another host are refused. Each connection is resolved and checked again, so a name that changes to a private address is stopped before any request is sent.
- Results are untrusted text. Pictures, audio and links are described in words; an error answer stays an error answer. Large results go through the same spill as any other tool output.
- If the connection breaks during a call, Koichi records that the call may have happened and tells the model so. The call is never repeated.
- Remembered definitions are stored per approved server definition in Koichi's state folder (`mcp/`). A record that cannot be read makes the next listing's tools `changed` until you accept them.
- A server tool named `resource` wins over the resource reader for that server; its resources are then reported unavailable and are not listed as readable.

## Not supported yet

- A company server on a private network address (such as `10.x`, `192.168.x` or an internal hostname that resolves to a private address): it does not work yet and is refused.
- The old SSE connection type (`type: "sse"`): use the server's newer streamable HTTP address instead.
- Reading `.mcp.json` files from other tools. Koichi reads only its own config files.
- Sampling, elicitation and roots: a server that asks for model output or user input mid-call ends that call with a clear error.
