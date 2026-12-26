# Skills, guides and folder instructions

Skills are folders of instructions the agent can open when a task matches. Koichi reads them from the usual shared locations, treats their text as untrusted data, checks them before a project skill may be used, and lets you stay in charge of what is on, off or approved. This page explains where they come from, what the check does and does not promise, how to control them, and how to test one. It ends with a short guide for skill writers.

## Where skills come from

Koichi looks for folders that contain `SKILL.md` in four places:

- `.agents/skills/<name>/SKILL.md` and `.claude/skills/<name>/SKILL.md` in your home folder.
- `.agents/skills/<name>/SKILL.md` and `.claude/skills/<name>/SKILL.md` in the project.

A project skill is used only when the project folder is trusted (see [Trusting a folder](#trusting-a-folder)). A home skill with the same name as a project skill wins; a warning names both, and the read tool refuses the hidden project `SKILL.md`. When two different skills share a name in the same layer, the first copy is used, a warning names both, and the read tool refuses the hidden copy. An identical copy in another folder gives no warning; its `SKILL.md` is refused whenever the kept skill's is. A folder whose links lead outside the skill folder is rejected. Files may be `.md`, `.txt`, `LICENSE` or images to stay text-only; anything else, including a script or `evals/evals.json`, counts as "has scripts" (see [Scripts and approval](#scripts-and-approval)).

When Koichi runs with a non-default state folder, home skills are skipped with one warning so tests and evaluation runs do not see your real home. Set `KOICHI_SKILLS_HOME` to a folder to include home skills from there.

Each `SKILL.md` starts with a small frontmatter block:

```md
---
name: release-notes
description: Write release notes from the commits since the last tag.
argument-hint: "[version]"
paths:
  - "CHANGELOG.md"
---

Instructions for the agent go here. Use $ARGUMENTS where the user's text should go.
```

- `name` is required, uses lowercase letters, digits and single hyphens, is at most 64 characters, and must equal the folder name.
- `description` is required and is what the model sees in the skill list.
- `paths` limits when the skill is offered to files the model has read or changed in this project (globs such as `src/**`).
- `argument-hint` is shown next to `/name` in the slash menu and in the command list sent to clients; it is cut at 200 characters there.
- `disable-model-invocation: true` makes the skill manual: the model may not open it, a person calls it with `/name`.
- `metadata.requires-tools` lists tools that must be present; if one is missing, the skill is not usable and says which tool it needs.
- `allowed-tools` is **ignored** by Koichi. It does not pre-approve a tool or restrict one; the normal permissions and approvals apply. It is shown as ignored when you inspect a skill.
- Unknown frontmatter keys are ignored. Bad frontmatter means the skill is not loaded and a warning says why.

## Trusting a folder

Project skills and project config files are active only in a folder you trust. Run `koichi trust` in the project folder. If the folder has no `.koichi/config.json`, Koichi records the folder in `trusted-folders.json` inside its state folder. If it has a config file, Koichi records the config's hash instead, so editing that config asks for trust again.

An untrusted folder's project skills are not listed and not read; Koichi prints one warning line. Trusting is something a person does: the agent's `run_cmd` refuses `koichi trust` in every spelling. Your own home skills do not need folder trust.

## What the check does and does not promise

Before a new skill is first used, Koichi asks a model to read its `SKILL.md` and report text that works against you, for example text that sends data away, hides actions, weakens prompts or approvals, plants instructions in other files, or claims to outrank you. Each finding quotes the exact text, and a finding without a matching quote from the file is discarded.

What it does:

- Checks the whole `SKILL.md`, up to 60,000 characters. A longer file is not loaded and gives a warning.
- Runs at the start of an attended turn for new content hashes, at most six at once. User skills are usable meanwhile and marked "unchecked". Project skills wait; the first turn waits at most 20 seconds for their result.
- Saves the result for that content hash. A flagged project skill stays off until you accept it for exactly that hash. A flagged user skill is delivered with a warning line. A skill whose check gave no usable answer is delivered as "unchecked" and marked so (a project skill stays off until accepted for that hash).
- Checks `SKILL.md` only. Other text files in the folder are not checked; if the model reads them, they arrive as untrusted project text like any other file.
- Checks the safety wording only; it does not run the skill or test whether its instructions are good.

What it does not promise:

- It is one model's judgment, not a sandbox, proof or scan of scripts. It can miss harmful text and it can flag ordinary text.
- A flag does not prove the skill is malicious. Read the quoted lines and accept or reject it yourself.
- Accepting a flagged skill or an unchecked result applies only to that exact content hash. Any byte change asks again.
- A long `SKILL.md` is refused rather than cut for checking, because only text the check saw is safe to deliver. The body is cut at 5,000 tokens when opened, with the cut shown.

## Settings and commands

Skill settings live in Koichi's state folder, not in the skill folder. A person changes them through `koichi skills` or the terminal UI; the daemon accepts changes only from a client of kind human with admin scope and no folder limit. Agents and folder-limited clients are refused.

```sh
koichi skills list [--json] [--unused]   # every skill, where it comes from, status, setting and warnings
koichi skills show <name>                # details, quoted check findings, costs in tokens
koichi skills use <name> automatic|manual|off
koichi skills pin <name>
koichi skills unpin <name>
koichi skills accept <name>              # accept a flagged skill or one whose check gave no usable answer
koichi skills pick <winner> <over>       # choose the winner between two skills doing the same job
```

`koichi skills accept` shows the quoted findings and asks at a terminal. It accepts only the hash the check produced; it never accepts a skill that has not been checked yet. The command never approves scripts. `koichi skills test` never approves anything either.

Per-skill states you may see:

- **on**: checked and usable. How it is offered follows its setting: `automatic` (offered to the model and callable with `/name`; the default) or `manual` (only a person can call it with `/name`; set with `use manual` or `disable-model-invocation: true`).
- **unchecked**: usable, but no check result is saved for this content yet.
- **off**: not listed and not usable. `/name` does not lift an off skill; turn it back on with `koichi skills use <name> automatic` (or `manual`).
- **held**: a project skill waiting for its safety check, or a changed project skill waiting for a fresh check.
- **flagged**: the check reported findings and you have not accepted this hash.
- **needs-approval**: a project skill has files that count as scripts (see below).
- **missing-tool**: `metadata.requires-tools` names a tool this run does not have.
- **pair-loser / pair-conflict**: another skill does the same job (see [Same-job pairs](#same-job-pairs)).

User settings go in your user config file (`~/.koichi/config.json`, or the file named by `KOICHI_USER_CONFIG`). A project config may not set this block; Koichi ignores it there with a warning.

```json
{
  "skills": {
    "checkModel": "model-name-for-checks",
    "checkFallbackModel": "second-model-name",
    "hint": false
  }
}
```

- `checkModel` is tried first for checks; `checkFallbackModel` is tried if its answer is unusable. Without them Koichi uses the session model and the reviewer fallback if one is configured.
- `hint` is off by default. When true, and when a new message from a person clearly matches up to two usable skills, Koichi adds one fixed line at the end of the context naming only those skills ("A skill may fit this task: <name>. Open it with the skill tool if it does."). It never copies text from the skill, is not stored as your message, and is not added after agent text. Ordinary messages such as "fix the bug", "continue" or "run the tests" give no hint. Skill text is still data; the hint is Koichi's own sentence.
- A project config that contains `skills` or `guides` is ignored for those keys with a warning.

### Same-job pairs

At attended turn starts Koichi compares likely similar pairs of skills and records whether they do the same job. If two skills do the same job:

- Your own home skill beats a project skill automatically; the project one is off and names the winner.
- Two skills in the same layer stay in conflict and are not offered for automatic use until you pick one: `koichi skills pick <winner> <over>`.
- A pair loser stays off for automatic use. A person can still call it with `/name`; that lifts the refusal for that session only, once the turn starts. A start that fails leaves the refusal in place.
- With three or more skills doing the same job, winners are worked out first and the rest are judged only against them. A skill that is off or has lost never makes another skill lose and is never named as a winner or a conflict partner. Picks that form a circle leave all of them waiting for a pick.

## Calling a skill

- The model gets a `skill` tool only when at least one skill can be used in this run: usable now, or in attended runs still waiting for its check (`held` with no saved result) or for a script approval that opening it would ask for. Flagged, missing-tool, off, same-job loser and same-job conflict skills alone do not add the tool. The `guide` tool exists only when your user config defines a guide. With neither, the prompt and tool list are byte-identical to a run without the feature. The tool can list skills, search up to 10 matches, or open one by name. Koichi also delivers a skill list as a harness-made call/result pair, after instruction files, once per transcript unless it was folded away. The list holds skill names and descriptions (each description cut at 200 characters) and is capped at 1% of the context window; it is not repeated while it is still in the transcript.
- Opening a skill delivers its body as untrusted text: the body plus the skill's folder path, cut at 5,000 tokens with a cut notice, with wrapper tags escaped. It is not a user message and cannot answer an approval question or add a rule.
- After compaction the newest opened skills are opened again through the same gate: at most 5,000 tokens each and 10,000 together. Nothing from the skill goes into the summary item.
- `/name args` in the terminal or another human client calls a skill directly. Built-in commands win: if a skill is named `compact`, `/compact` still runs the built-in command. For a skill, the typed text stays your message and the skill body arrives as a harness pair right after it. `$ARGUMENTS` in the body is replaced by `args`; without it, an `Arguments: args` line is added when arguments are given. Only a human client may call a skill this way. `/name` lifts a pair loser or a manual skill for that session; it does **not** lift an untrusted folder, unapproved scripts, a flagged or unchecked result you have not accepted, a skill not yet checked, or a skill set to off. Refusals tell you what to do next. An unknown `/x` gets the same answer as before. The slash menu lists usable skills after the built-in commands, with the argument hint cleaned for display and cut at 200 characters. The command list sent to clients is kept under 1 MB: if skill commands push it over, the skill commands at the end are left out; built-in commands are always included.
- `koichi skills show` and `koichi skills list` report how much context a skill costs: the list line, the body, and where it comes from.

## Scripts and approval

A skill counts as text-only when every file in its folder is `.md`, `.txt`, `LICENSE` (or `NOTICE`) or an image, no file starts with `#!`, and no file is executable (the executable check applies on systems with execute bits). Everything else means the skill "has scripts". That includes an `.js`, `.py`, `.sh` or `.json` file, and therefore also an `evals/evals.json` placed inside the folder.

- A **project** skill that has scripts needs a person's approval for the whole folder's hash before it can be used. It appears in `koichi outside list` as a `skill` item; approve it with `koichi outside approve skill <name>`. The approval covers that exact folder content.
- An approved script skill that changes goes off and asks for approval again. A project folder whose scripts were approved is remembered by hash.
- After the agent's own `write_file`, `edit_file`, `move_path` or `delete_path` succeeds inside a skill folder, the new folder hash is recorded as authored when the folder is new or its previous hash was itself authored or approved. That avoids asking you to re-approve your own agent's work. `run_cmd` writes are never recorded this way. The safety check still checks the text.
- A **home** skill is yours and does not ask for script approval; its check result is still recorded and shown.
- Removing or changing an approved file drops the approval, because the whole-folder hash changed.

## Changed skills

The hash covers every file in the folder. Koichi checks it at every open, not only when listing.

- A changed text-only project skill is held until a fresh check runs and is announced in one line ("skill <name> changed").
- A project skill with scripts goes off until it is approved again (unless the new hash was recorded as authored by your own agent's file tool).
- A changed user skill is announced in one line and marked unchecked until checked.
- Settings, pins and acceptances are tied to a content hash; changing the folder never silently keeps an old acceptance.

## What unattended runs do

`koichi exec` and graph runs are unattended. They never start safety checks and never ask a person. They use only saved results:

- A project skill with a clean saved check for its current hash is used.
- A project skill that was never checked, is waiting for a check, is flagged without an acceptance for this hash, or changed needs checking: it is off with a warning. Accepting an unchecked or flagged result for this hash turns it on.
- A project skill with scripts that is not approved (or whose hash changed) is off with a warning and never asks.
- A user skill is used; if it has no saved result it is delivered marked unchecked, and a saved flag gives a warning line.

Attended modes differ for project skills with scripts: build asks once when the skill is opened, smart holds it for a person while the run continues, auto keeps the skill off, prints the command that approves it and continues without waiting, plan keeps it off with no ask. Flagged project skills are off until accepted in every mode. Attended modes do start checks at turn start; plan mode does the check as a model call only and starts no program.

## Guides

A guide is a program that prints its own instructions for agents (for example `some-tool skills get core`). Only your user config may define guides; a project config's `guides` block is ignored with a warning. Names follow the skill name rule.

```json
{
  "guides": {
    "core": {
      "description": "How to work in this repository",
      "command": "some-tool",
      "args": ["skills", "get", "core"]
    }
  }
}
```

- Each guide is an outside item of kind `guide` in your user layer. It is listed by `koichi outside list` and approved by a person with `koichi outside approve guide <name>`. The command is run only after approval, through the same outside launcher as other outside programs; the hash is recomputed right before each start, so a changed program or removed approval stops it at once.
- The `guide` tool exists only when your user config defines at least one guide. Without a name it returns the guide names and descriptions. With a name it starts the program, which always goes through the normal gateway verdict for starting a program. Plan mode denies it.
- Not approved: build asks through the normal approval card and names the command to approve; smart holds the request for a person while the run continues; auto keeps the guide off, prints the command that approves it and continues without waiting; unattended runs skip it with a warning. The run goes on in all cases.
- Output is scrubbed, cut at 5,000 tokens with the cut shown, and wrapper tags are escaped. In attended runs the text is checked once per hash with the same check used for skills: a flagged result is delivered with a warning line, and an unchecked result is delivered marked unchecked. It is delivered as external text, not as your words.

## `AGENTS.md` in subfolders

Besides the project root's `AGENTS.md` (or `CLAUDE.md`), Koichi looks in folders between the project root and any file the agent has read or changed. Root comes first; the closest file comes last and is named as the one that wins when instructions differ. At most 8 nested files are added to the context; if more apply, a notice says how many were skipped. In each folder `AGENTS.md` is used; `CLAUDE.md` is the fallback only when `AGENTS.md` is absent there. Nested instruction files need no folder trust, same as the root file today.

## Testing a skill

A skill can include evaluation cases in `evals/evals.json` in its folder:

```json
{
  "skill_name": "release-notes",
  "evals": [
    {
      "id": "short-log",
      "prompt": "Write release notes from the commits since v1.2.",
      "expected_output": "A short list of user-facing changes.",
      "files": ["evals/fixtures/log.txt"],
      "expectations": [
        "The notes list only user-facing changes.",
        "Each note names the change without inventing a version number."
      ]
    }
  ]
}
```

The file is checked strictly before any model runs: only the fields shown plus `assertions` are allowed, `skill_name` must equal the skill's name, `id` must be a unique non-empty string or an integer (turned into a string, and still unique), `prompt` must be non-empty, `expected_output` must be a string, `files` must be a list of relative paths to regular files that stay inside the skill folder, and there must be at least 1 and at most 50 cases. `files` and `expectations` may be empty lists, and either may be left out; `assertions` is accepted as another name for `expectations`, but not together with it. Each expectation must be a non-empty string. A case without expectations is judged once against its `expected_output`; if that is empty too, the case is refused. `evals/evals.json` (or a hard link to it) cannot be listed in `files` because it holds the expected answers. Errors name the field that is wrong.

```sh
koichi skills test <name> [--case <id>] [--json] [--yes]
```

- Before starting, Koichi prints how many model runs it will make and asks at a terminal unless `--yes` is given. It counts the agent runs and the judge calls.
- The skill must be usable first: its folder trusted (for a project skill), approved when it has scripts, and not flagged without an acceptance for this hash. The command never approves anything and never changes settings; it refuses with the reason instead. A manual-only skill (`disable-model-invocation: true` in frontmatter or the `manual` setting) is refused because `koichi exec` never offers it, so the test cannot call it. A skill with `paths` prints one warning on stderr and still runs, because it appears only after a matching file is read.
- For each selected case, Koichi makes two fresh temporary folders with copies of the case's `files` (never your project): one run has a copy of the skill in a temporary skills home, the other has no skill. The copied skill leaves its top-level `evals` folder out, including anything reached through a link inside the skill or a hard link to a file in that folder, so the agent cannot read the expected answers there. Both runs go through the same path as `koichi exec`, so they are unattended and every tool approval question is denied; Koichi never approves a command. The prompt is sent as written.
- Each expectation is judged by one model call with no tools for each run. The judge answers yes, no or cannot tell and gives a short quote from the answer. A case without expectations is judged once against its `expected_output`, and the printed run count includes that call. A failed agent run gets no judge calls.
- The table has one row per case: case id, score with the skill, score without it, tokens used by each, and cost of each. A side whose agent run failed or threw shows `failed` instead of a score; its tokens and cost still appear and count. Below the table there is one line per failed run with the case id, the side (`with` or `without`) and the cleaned reason. The last line is the difference between the two sides, in points, tokens and cost; a case counts in the score difference only when both sides ran. If any run failed, the difference line ends with `(N runs failed)`, and when no case has both sides it says there is no score to compare instead of printing percentages. Judge calls are not included in the token or cost totals, and a short line above the difference says so.
- `--case <id>` runs only that case; `--json` prints the same results as JSON (with `failedRuns` and `ok: false` plus `error` and no expectations on a failed side); `--yes` skips the question. The results are still printed when any run failed, and the command then exits with code 3; it exits with code 0 when every run succeeded.
- The agent may run `koichi skills test` through `run_cmd` under the normal command rules (it is not one of the changing skill commands that are refused). Running it spends model calls on the configured provider.

Because `evals/evals.json` is a non-text file inside the skill folder, a project skill with evals counts as having scripts and needs approval before use, and adding evals changes the folder hash. A home skill needs no approval.

## Limits

| Limit | Value |
|---|---|
| `SKILL.md` length accepted | 60,000 characters; longer is not loaded |
| Opened skill body in context | 5,000 tokens, with the cut shown |
| Skills reopened after compaction | 5,000 tokens each, 10,000 together |
| Description in the skill list | 200 characters, then cut |
| `/name` argument hint in command lists | 200 characters, then cut |
| Command list size | 1 MB; skill commands at the end are left out when over |
| Skill list size | 1% of the context window |
| Eval cases per skill | 50 |
| Nested instruction files in context | 8 |
| Guide output in context | 5,000 tokens, with the cut shown |
| Skill folder size | at most 200 files and 5 MB |
| Check timeout | at most 20 seconds for the first attended turn; checks run 6 at a time |

## Known limits

- **Shell commands can still read a switched-off skill.** Koichi refuses `read_file` (and its read variants) on the `SKILL.md` of a skill set to off or held, of a pair loser, and of a copy hidden by a same-name winner or identical to a refused skill, comparing canonical paths so other spellings are refused too. A shell command started with `run_cmd` can still read the file; shell reads are not blocked.
- **`allowed-tools` is ignored.** It never grants or removes permissions.
- **The check is not a sandbox.** It checks `SKILL.md` wording, not scripts or other files. Approving scripts or accepting a flagged skill is your call.
- **The skill tool changes the tool list.** When a skill first becomes usable, or in an attended run starts waiting for its check or script approval, the `skill` tool enters the registry; the same goes for the first guide and the `guide` tool. A project's approved policy file (`.koichi/policy.json`) is tied to the registry version, so it needs one re-approval with `koichi policy approve` the first time skills or guides become usable in that project. Without any usable or waiting skill or any guide, the prompt and tool list are unchanged.
- **Changed policy files need approval again.** Editing `.koichi/policy.json` also requires `koichi policy approve` again; the approval stores its hash.
- **Text in skills is data.** Skill text cannot answer an approval, add a rule, count as your words in smart review, or start a program by itself except through the normal tools and approvals.
- **Home skills with a custom state folder.** Unless `KOICHI_SKILLS_HOME` names a folder, home skills are skipped, with one warning.

## A short guide for skill writers

Keep the skill short and specific. The model sees only the name and description in the list; it opens the body when the description matches the task. Write the description for that decision, and write the body as clear steps, not an essay.

Things that are easily forgotten:

- The `name` in frontmatter must match the folder name exactly (lowercase, hyphens, at most 64 characters).
- `description` is required. Anything past 200 characters is cut in the list.
- Keep `SKILL.md` under 60,000 characters, and keep the part that must be read in one opening under 5,000 tokens; a long body is cut with a notice.
- Put extra reference files in the folder and point to them by relative path. Remember only `SKILL.md` is checked for harmful wording; other files are read as untrusted text.
- `allowed-tools` is ignored by Koichi. Do not rely on it to grant permissions.
- `argument-hint` describes the arguments for `/name`; use `$ARGUMENTS` in the body where they should go.
- `paths` uses glob patterns and hides the skill until a matching file has been read or changed.
- Scripts are files that are not `.md`, `.txt`, `LICENSE`/`NOTICE` or images. A project skill with scripts needs approval, and `evals/evals.json` also counts as a script file for this rule.
- Say what to do when something is missing instead of assuming a file exists.
- Do not put real keys, tokens, personal paths or private data in a skill.

Avoid templates with fixed paths and values. Do not hardcode a path from your own machine, a project name, a branch name, a package version, a date, a sample commit hash, or an expected answer. A skill that says "run `npm test` in `acme-web`" breaks everywhere else, and a skill that tells the model the exact output of a command hides mistakes when the output differs. Instead detect the project, read the real value, or use a placeholder such as `<version>` and say how to find it. If an example needs data, mark it clearly as an example and tell the model to use the real value from the repository.

Test the skill with a few small cases in `evals/evals.json`: one where it should help, one where the answer is easy to check, and one with a real input file. Keep the prompt like a real request and the expectations concrete enough to judge yes or no. Run `koichi skills test <name>` and look at both columns; a skill that does not beat its own absence is not ready.
