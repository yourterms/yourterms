# Harness compatibility

This repository supports three agent harnesses with one set of instructions: Claude Code, Codex and opencode. Each loads instructions, rules, skills and subagents differently, so the canonical files live in harness-neutral places (`AGENTS.md` files and `.agents/`), and `just sync` (`scripts/sync-agents.py`) generates whatever a harness cannot read natively.

The behaviour below was observed in November 2026 with Claude Code 2.1, Codex 0.166 to 0.171 and opencode 1.19, and the loading of personal notes in December 2026 with Claude Code 2.1.346, Codex 0.177 and opencode 1.19.4. After a harness upgrade, run [the context check](#the-context-check) before relying on this setup.

## What each harness reads

| | Claude Code | Codex | opencode |
| --- | --- | --- | --- |
| Root `AGENTS.md` | Through the root `CLAUDE.md` shim | Natively | Natively |
| Nested `AGENTS.md` | Loaded when it touches a file in that folder, through that folder's shim | Never loaded by the harness; read only when the model decides to | Attached when its read tool opens a file there, but not always followed |
| Path-scoped rules | Native in `.claude/rules/` | None | None |
| Skills | `.claude/skills/` only | `.agents/skills/`, and in a tree that links this checkout its skills from `.codex/skills/` | `.agents/skills/` and `.claude/skills/` |
| Subagents | `.claude/agents/*.md` | `.codex/agents/*.toml`, trusted projects only | `.opencode/agents/*.md` |
| Agent memory | On unless turned off | Off by default | None |
| [Personal notes](#personal-notes) | `SessionStart` and `SubagentStart` hooks | `SessionStart` and `SubagentStart` hooks, read from the main checkout's `.codex/` in every worktree, once the user trusts them ([hook trust](#why-it-is-set-up-this-way)) | `instructions` entry |

## What a subagent loads

The root `AGENTS.md` reaches every subagent route except Claude Code's built-in `Explore` and `Plan`, so a dispatch prompt for those two starts by pointing to it; `Explore` does get the [personal notes](#personal-notes), through the `SubagentStart` hook. A nested `AGENTS.md` is never loaded at a subagent's start; Claude Code and opencode attach it after the subagent reads a file in that folder, and Codex never does. That is why an agent definition whose work sits in a folder with its own `AGENTS.md` tells the agent to read it.

## The context check

An agent that silently stops loading its instructions does worse work and nobody notices, so `just context-check` (`scripts/context-check.py`) checks each harness's startup context. Run it after a harness upgrade and after a change to `.agents/` or the sync.

It starts each harness non-interactively in a scratch home with a dummy key, pointed at a local capture server that stands in for the model provider and answers every request with an error, and reads the requests the harness sent. It makes no model call, needs no login, costs nothing and takes about ten seconds. Each harness is the one on `PATH`; one that is not there is reported as not checked, and one that sends no request fails with its last line of output, such as a login prompt.

**A pass** means that every file the harness must send had its marker in the requests and no file it must leave out did. Markers of skills and agents count only outside the lines of the root `AGENTS.md`, whose index names the skills that are not explicit-only, so the index cannot stand in for the harness's own listing. It proves nothing about a cell marked "Not checked" below, nor about what a session loads later. The run exits 1 when any harness fails.

```text
claude    yourterms           pass: 6 files
codex     yourterms worktree  FAIL: AGENTS.md: 27 of 61 lines missing, first: 'A member waits on every step...'
gemini    every place         not checked: the repository does not configure Gemini CLI yet, so it loads nothing from it
context-check: 5 passed, 1 failed; not checked: gemini
```

### Expected context

What each harness must send, or leave out, at session start, from the files of the checkout it starts in. `EXPECTED` and `OMITTED` in the script are this table and change with it.

| Files | Claude Code | Codex | opencode | Gemini CLI |
| --- | --- | --- | --- | --- |
| Root `AGENTS.md` | Every line, through the `CLAUDE.md` shim | Every line | Every line | Not checked |
| A skill (`.agents/skills/*/SKILL.md`, and in a tree that lists other repositories their copies in `.codex/skills/`) | Its `description`, from `.claude/skills/` | Its path, `/<name>/SKILL.md`: Codex lists skills without descriptions | Its `description` | Not checked |
| An explicit-only skill (the same) | Left out: its `description` must not arrive | Left out: its path must not arrive | Not checked ([explicit-only skills](#why-it-is-set-up-this-way)) | Not checked |
| An agent definition (`.agents/agents/*.md`, and in a tree that lists other repositories their copies in `.claude/agents/`) | Its `description`, from `.claude/agents/` | Not checked: Codex loads its agent tools on demand | Its `description`, from `.opencode/agents/` | Not checked |
| [Personal notes](#personal-notes) | Every line, from the `SessionStart` hook | Every line, from the `SessionStart` hook | Every line, from the `instructions` entry | Not checked |

"Every line" means every line of the file that is not blank or a whole-line HTML comment, the same for each harness, so a file cut short fails as well as one not loaded: Codex keeps only the first 32 KiB of `AGENTS.md` files. Nested `AGENTS.md` files and rules load only when a session touches their files, so the check sees them only through the index lines of the root `AGENTS.md`. For the personal notes, the check makes a per-machine folder of its own holding a notes file with known lines, and gives it as `YOURTERMS_HOME` to every harness run and to the sync and checkout hook of its temporary worktree, so it never reads a developer's notes; the expected lines come from that scratch file, and a pass means what [the context check](#the-context-check) defines. The check covers no subagent, so the `SubagentStart` hooks are not checked.

### Where it runs

The check runs twice for each checkout. **In place**, it tests the checkout exactly as it is, uncommitted and force-added files included, because the harness starts there. **In a temporary linked worktree** of the checkout's `HEAD` (`git worktree add --detach`), in which only the harness files are generated with `just sync`, it tests the last commit, as a fresh worktree of committed work loads it; uncommitted edits are not in that run. Each run is compared with the expected context of its own files.

The worktree sits beside the checkout, as worktrees usually do, so a justfile that reaches a sibling checkout by a relative path, such as `../<sibling>`, works in it, and every checkout checked needs a `sync` recipe. The worktree is removed when the run ends, also when it fails, and the run writes nothing to the repository's git objects or shared config.

Each further checkout named on the command line is checked the same two ways, with paths taken from the folder you run it in:

```sh
just context-check ../other-checkout
```

A repository that uses these conventions from a sibling checkout, with a `sync` recipe of its own, runs the sibling's recipe from its own checkout, which checks the sibling and then itself:

```sh
just --justfile ../<sibling>/justfile context-check .
```

The scratch home keeps the developer's own harness settings, logins and user-level instructions out, and Claude Code runs with `--setting-sources project`, which leaves out a checkout's `.claude/settings.local.json` and `CLAUDE.local.md`, so the check sees what the repository alone provides. It does not cover interactive sessions, trust prompts (Claude Code's `-p` treats the folder as trusted, the check writes Codex's project trust into the scratch config and runs Codex with `--dangerously-bypass-hook-trust`), subagents, or Windows.

Codex reads project hooks from the main checkout's `.codex/` even in a linked worktree, so its notes pass in a worktree only after the main checkout has been synced with the same hooks; the sync runs there by itself after a pull or a merge.

## Why it is set up this way

- **A `CLAUDE.md` shim next to every `AGENTS.md`.** A shim contains exactly `@AGENTS.md`. Claude Code reads only `CLAUDE.md` in a folder that has one, and with a root `CLAUDE.md` it ignored a nested `AGENTS.md` that had no shim. A mix silently hides instructions, so `just check` rejects mixes and the sync creates missing shims.
- **A generated index at the end of the root `AGENTS.md`.** It lists every nested `AGENTS.md` and every rule as "Read X before changing files in Y", and every skill that is not explicit-only as "Use the X skill for a request it fits" with its description (an explicit-only skill stays out, because a skill the model sees listed is one it may start). Codex never loads a nested file when launched at the root, and Codex and opencode skipped nested files under a narrow prompt; with the index they followed them. It is also the only way Codex and opencode see path-scoped rules, and Codex, which lists skills without their descriptions, learns from it what each skill is for. The instructions rely on the index alone, the same in every harness; what a harness loads natively on top of it is a bonus. Only the sync writes the block between `<!-- BEGIN GENERATED INDEX -->` and `<!-- END GENERATED INDEX -->`, from `index_entries` in `scripts/sync-agents.py`, which a script can call to match a path or a request against the same list.
- **Rules in `.agents/rules/`, copied to `.claude/rules/`.** Claude Code loads a rule when a matching file is read or edited and keeps only `paths:` in the copy; the canonical file also carries `description:`.
- **Skills in `.agents/skills/`, copied to `.claude/skills/`.** Codex and opencode read `.agents/skills/` natively; Claude Code does not. opencode also reads `.claude/skills/`, but it keys skills by name, so the copy only logs a duplicate-name warning. Nothing is generated in this checkout's `.codex/skills/`, which Codex would then load twice; a tree that links this checkout gets them there ([below](#what-just-sync-writes)), because its own `.agents/skills/` does not hold them. Codex loads `.codex/skills/` as a project skill folder, which its docs do not list (observed with Codex 0.178; the index names the file of each skill that is not explicit-only in any case).
- **Explicit-only skills.** Only a skill that would be costly or impossible to undo if it ran by mistake is explicit-only ([prompting](prompting.md#by-kind-of-prompt)); every other one loads from a plain request that fits it. The source of truth is `agents/openai.yaml` in the skill folder with `policy:` / `  allow_implicit_invocation: false`, which Codex reads natively; the sync adds `disable-model-invocation: true` to the Claude Code copy and does not copy the policy file. opencode reads the skill from `.agents/skills/` here, where no switch applies, and the `.claude/skills/` copy in a tree that lists this repository; whether it honours the copy's switch has not been observed, so in opencode the description ("Use only when explicitly invoked ...") is the guard, and the context check does not check opencode for these skills.
- **Subagents in `.agents/agents/`, generated in three formats.** The canonical file has only `name`, `description` and the prompt body. There is no `model` or `effort`: routes live in [models.md](models.md), and the dispatcher states the model and effort at every dispatch, because with nothing set every harness runs a subagent on the parent's model.
- **Codex project trust.** Codex loads `.codex/agents/` only in a project the user has trusted. Trust is per user and per folder, in the user's Codex config, so expect Codex to ask "Trust this folder?" once in each new clone or worktree, or to add the entry itself when the folder sits under one already trusted.
- **Codex hook trust.** Codex runs a project hook only after the user trusts it. Until then the interactive Codex opens with "Hooks need review", which gives only a count of hooks that are new or changed, and `codex exec` skips the hook without a word. YourTerms adds two: the notes hook below, once for `SessionStart` and once for `SubagentStart`, because a subagent fires only the second. "Trust all and continue" trusts every hook in that count, including any unrelated one that happens to be pending, such as a hook in the user's own Codex config, so [install](install.md) has the developer trust the two entries one by one under "Review hooks". There each is titled by its `statusMessage`, "YourTerms: load your machine notes (config/AGENTS.local.md)"; Codex shows "Unnamed hook" for an entry without one. Codex keys the trust on the path of the main checkout's `.codex/hooks.json` and the event, and stores a hash of the hook's definition as it reads it (event, matcher, command, status message and its other settings, defaults filled in) in `[hooks.state]` of the `config.toml` in `CODEX_HOME`; when the hash no longer matches, it lists the hook as "modified" ([Codex hooks](https://developers.openai.com/codex/hooks)). So every worktree of a clone reuses its trust, and Codex asks again only for a new or moved clone, for a Codex home with its own `config.toml` (homes that share one share its trust), or when a change to the hook changes that definition, as adding its title did once; reformatting the file does not. The command stays inline rather than calling a script in the repository, because the hash covers the definition, not the files it runs: a pull could change a script without a new review, while the inline command is everything the developer approves.
- **Hooks for the personal notes, not imports.** Claude Code's `@~/…` import needs a one-time approval, is skipped in `claude -p` until then and never reaches `Explore` or `Plan`; Codex has no import at all. One hook command serves Claude Code and Codex alike, and opencode, which has no shell hooks, reads a path in its `instructions` list.
- **Agent memory off.** Everything to remember lives in tracked files, because a memory on one machine never reaches review or the other harnesses. The sync writes `.claude/settings.json` with `autoMemoryEnabled: false`; Codex memories are off by default; opencode has none. Personal Claude Code settings go in `.claude/settings.local.json`, which the sync leaves alone.
- **No AI attribution.** The sync sets Claude Code's `attribution` to empty strings, so it adds no co-author trailer or "Generated with" line. Codex has no setting for this, and its built-in instructions can tell the model to add `Co-authored-by: Codex` and a "Generated with" line; opencode adds none. The `commit-msg` hook below strips such lines from most commit messages, and the `pr-reviewer` checks the rest ([reviewing.md](reviewing.md)).
- **No account-tool switch.** Account connectors (mail, drive, calendar, documents) stay available in every harness; the root `AGENTS.md` says agents use none unless the developer asks. The sync writes no setting for them.
- **No MCP servers.** The repository has none, so the sync generates no MCP configuration and `.agents/mcp.json` is not read. Adding a server means extending the sync for all three harnesses.
- **Generation, not symlinks.** The generated folders are ignored by git and rebuilt by `just sync`, so they never drift from `.agents/` in a commit.

## Personal notes

A developer's own preferences and setup (a remote machine, its screens and private network, a harness wrapper, their own way of reviewing a pull request before approving it) stay out of the repository, which supports remote and local development alike. They live in a per-machine notes file outside every checkout, `config/AGENTS.local.md` of the [per-machine folder](layout.md#per-machine-folder). The root `AGENTS.md` says to read it at the start of every task and that it never overrides a rule of the repository, because no harness enforces that precedence by itself. The harnesses' own personal files in a checkout (`AGENTS.local.md`, `CLAUDE.local.md`, `AGENTS.override.md` and `.claude/settings.local.json`) are ignored by git, so none is committed.

A pointer alone is a sentence agents skip, so `just sync` also has each harness load the notes at session start. The path both routes load is the constant `NOTES` in `scripts/sync-agents.py`:

- **Claude Code and Codex** run the hook command `NOTES_HOOK` at session start and at subagent start, and again after Claude Code compacts. It prints the notes, under a line that names the file and the root `AGENTS.md`, as the JSON both harnesses add to the model's context. It looks for the file each time it runs, in `$YOURTERMS_HOME` or `~/.yourterms`, so the command is the same on every machine. Its `statusMessage`, `NOTES_TITLE`, names it in Codex's hook review and in Claude Code's spinner while it runs. It needs `python3`. Where that is missing, as it can be on Windows, the hook fails, the session goes on, and the notes arrive only through the pointer. Codex also runs it only once the user trusts it ([hook trust](#why-it-is-set-up-this-way)); until then the pointer is its only route.
- **opencode** reads the file through its `instructions` list, without `python3`. The list names both `~/.yourterms/…` and `{env:YOURTERMS_HOME}/…`, which opencode expands when it starts, so the generated file never names a folder from an earlier sync; with `YOURTERMS_HOME` set it also loads notes left in `~/.yourterms`. Its user config can add entries of its own.
- **A missing file** is skipped without a word on both routes.
- **Length.** Claude Code passes on at most 10,000 characters of hook text and Codex about 2,500 tokens, then only a preview, so the sync warns when the notes pass 8,000 bytes.

Adding Gemini CLI as a supported harness includes the same hook at `SessionStart` in its `.gemini/settings.json`. [The context check](#the-context-check) checks the notes as it defines, and [What `just sync` writes](#what-just-sync-writes) lists the files.

## The git hooks

All hooks live in `.githooks/` and run only after `git config core.hooksPath .githooks`, which `just setup` does once per clone ([install](install.md)); worktrees share the setting, and `git worktree add` runs `post-checkout`, which generates the new worktree's files. Hook errors let Git continue.

- **`pre-push`** stops a push that adds more than 10 MiB of binary content across all its refs. A batch of screenshots can inflate every clone even when each file is small. The hook counts each distinct binary version once, including intermediate versions, and excludes history already known on the destination remote. It warns above 1 MiB per binary or 5 MiB total, measured uncompressed. Fetch first if the remote-tracking branches are stale. Find a reported object with `git log --all --find-object=<object-id> --stat`. CI applies the same thresholds to the full pull request against its base, so splitting a change across pushes cannot evade the limit. Keep experiments in `.local/`, optimize the images you ship and squash draft revisions before pushing. Deleting a file in a later commit leaves its earlier versions in the push.

- **`commit-msg`** removes AI attribution from the commit message: `Co-authored-by:` trailers of AI tools and "Generated with <tool>" lines (the matched names and addresses are in `scripts/strip-ai-trailers.py`). It keeps human co-authors and the subject line. Git runs it for `commit` (`-m`, `-F`, editor, `--amend`), `merge`, and a rebase reword. It does not run for `--no-verify`, other rebase steps, `cherry-pick`, `revert`, `am`, or anything made on GitHub, and it never sees pull request text.
- **`post-checkout`** (branch checkouts only), **`post-merge`** and **`post-commit`** run the sync quietly on the checkout that ran them, so the generated files follow the branch you are on: that checkout's own `scripts/sync-agents.py` whenever it has one, and otherwise the one beside the hooks, as in a repository that uses these hooks from beside this checkout. They name that checkout in `YOURTERMS_TREE`, which the sync and the checks in `scripts/checks/` read as the tree to work on; unset, it is the repository they sit in.

## What `just sync` writes

| Source | Generated |
| --- | --- |
| `.agents/rules/<name>.md` | `.claude/rules/<name>.md` (`paths:` only) |
| `.agents/skills/<name>/**` | `.claude/skills/<name>/**` without `agents/openai.yaml`, plus `disable-model-invocation: true` for explicit-only skills |
| `.agents/agents/<name>.md` | `.claude/agents/<name>.md` (`name`, `description`), `.codex/agents/<name>.toml` (`name`, `description`, `developer_instructions`), `.opencode/agents/<name>.md` (`description`, `mode: subagent`) |
| (fixed) | `.claude/settings.json`: `autoMemoryEnabled: false`, `attribution` with empty `commit` and `pr`, and the notes hook for `SessionStart` and `SubagentStart` |
| (fixed) | `.codex/hooks.json`: the same notes hook for `SessionStart` and `SubagentStart` |
| (fixed) | `.opencode/opencode.json`: `instructions` with the notes in `~/.yourterms` and in `$YOURTERMS_HOME` |
| Every `AGENTS.md`, rule and skill | The index block in the root `AGENTS.md`; a missing `CLAUDE.md` shim |

It deletes files in `.claude/{skills,agents,rules}/`, `.codex/agents/` and `.opencode/agents/` that no longer have a source, and in `.codex/skills/` only in a tree that lists other repositories, the one kind of tree it writes there; it leaves everything else in the generated folders alone (opencode writes its own files under `.opencode/`, and a developer may keep skills of their own in this checkout's `.codex/skills/`). Personal opencode settings go in the user's own opencode config, because the sync rewrites `.opencode/opencode.json`. `python3 scripts/sync-agents.py --check` reports drift in the generated harness folders and the root index without writing, and `--check --tracked-only` only in the tracked text (the index, and in a tree that uses these conventions the shared rules), which is what `just check` runs in CI, where the harness folders do not exist. It does not check shims: `scripts/checks/agents_pairs.py` reports a missing or wrong `CLAUDE.md` shim, and `just check` runs both.

**For a tree that uses these conventions from beside this checkout** (`YOURTERMS_TREE` names it), whose root `AGENTS.md` holds the pairs `<!-- BEGIN SHARED RULES -->` / `<!-- END SHARED RULES -->` and, under its instruction index heading, `<!-- BEGIN GENERATED INDEX -->` / `<!-- END GENERATED INDEX -->` before its first sync: the tree lists in `.agents/repos.txt` every repository it works on, this checkout among them, one per line as `<name> <folder> <commit>` (the folder beside the tree's main checkout, and the commit of it the tree's CI checks against), and its own setup links each as `.<name>`. The sync then also:

- writes between that pair the part of this root `AGENTS.md` between the same markers (the roles, the folder-rules and notes lines and every section before the instruction index), with headings one level down and links to files here as plain paths, because a harness loads only its own tree's root file and the copy is tracked there; the tree's own introduction names this checkout and says those paths resolve in it;
- generates this repository's rules there, which apply to the tree's own files too, and every listed repository's agent definitions and skills, skills also whole in `.codex/skills/`, with their links to that repository's files as absolute paths, which the untracked copies may hold;
- lists in the tree's index this repository's rules by their `.claude/rules/` copies, and every listed repository's nested `AGENTS.md` files and rules as "In a `<name>` worktree, read its X before changing files ...", with paths from the root of a worktree of that repository, and its skills by their `.claude/skills/` copies.

Everything the tree takes from a listed repository, the shared rules, the index and every generated copy, comes from the commit it lists, read once per sync and parsed as the tree's own files are (Windows line endings included), not from the checkout's working tree. So after a sync the index and the copies agree, and a commit in the tree never picks up a change its CI does not have yet. A change there reaches the tree when its pin moves: edit the commit in `.agents/repos.txt`, then run `just sync`. A listed commit missing from its checkout, or a list without this checkout, stops the sync before it writes or removes anything: the tree keeps what it had until that checkout is pulled and `just sync` runs again.

This checkout is then the tree's rules checkout: its main checkout, kept on `main` and brought to `origin/main` before each review, so the files the copied rules point authors to and the `origin/main` the reviewers read are the same standard ([running a review](reviewing.md#running-a-review)). A name two of them define is a problem, and so is a root `AGENTS.md` here without both markers. Each sync lists every tracked path of each listed repository at its commit once (`git ls-tree`, which git does in milliseconds for thousands of paths) and reads only the agent, rule, skill and `AGENTS.md` files among them (`git cat-file --batch`), so its work grows with those repositories' tracked paths and with the size of those few files. The context check expects the listed repositories' skills and agents there, as the copies in `.codex/skills/` and `.claude/agents/`.

## How to add

Run `just sync` and `just check` after each of these.

- **Skill:** `.agents/skills/<name>/SKILL.md` with frontmatter `name` (equal to the folder; a-z, 0-9, hyphens) and `description` only. For an explicit-only skill, start the description's trigger sentence with "Use only when explicitly invoked" and add `agents/openai.yaml` containing `policy:` / `  allow_implicit_invocation: false`. The `create-skill` skill covers the writing.
- **Subagent:** `.agents/agents/<name>.md` with frontmatter `name` (equal to the file name) and a one-line `description` (what it does and when it is dispatched); the body is the prompt. Its model and effort come from a route in [models.md](models.md), never from the file.
- **Rule:** `.agents/rules/<name>.md` with frontmatter `description` and `paths` (a list of glob patterns relative to the repository root), then the rule text. Use a rule for files matching a pattern across folders, and a nested `AGENTS.md` for one folder.
- **Nested `AGENTS.md`:** write `<folder>/AGENTS.md`; the sync adds `<folder>/CLAUDE.md` and the index line.

Quote frontmatter values that contain `: ` or ` #`, because strict YAML parsers in the harnesses misread them; `just check` flags them. Keep each value on one line.

## Running an agent on another harness

A session in one harness can run an agent definition on another, for example a review whose route in [models.md](models.md) is on Codex. Run from the repository root so the agent sees the same files, write the task as a [dispatch prompt](prompting.md), and always pass the route's model and effort, and on Codex its access program.

**Claude Code** reads `.claude/agents/<name>.md`. Put the prompt right after `-p`, because flags that take a list would swallow a prompt placed after them:

```sh
claude -p "<task>" --agent <name> --model <model> --effort <effort> [--output-format json]
```

**Codex** spawns a custom agent only when a prompt asks for it by name, so a dispatch does not rely on spawning: it passes the agent's instructions to a top-level run as developer instructions, so the run is the agent, with its own model and effort. The instructions come from the generated `.codex/agents/<name>.toml`, extracted as the quoted TOML string `-c` needs:

```sh
i=$(python3 -c 'import json,sys,tomllib; print(json.dumps(tomllib.load(open(sys.argv[1],"rb"))["developer_instructions"], ensure_ascii=False))' .codex/agents/<name>.toml)
codex exec <flags> -c "developer_instructions=$i" -C <repo> --skip-git-repo-check -o <file> "<task>" < /dev/null
```

- `< /dev/null` closes Codex's input, because `codex exec` also reads stdin and, started in the background with input left open, waits forever at "Reading additional input from stdin...".
- `-o <file>` writes the agent's final message, its return line, to `<file>`, overwriting it; give a path the agent does not write itself.

The `<flags>` for the review route, and why each is there, are in [models.md](models.md#applying-them).

**opencode** runs `.opencode/agents/<name>.md` only through its task tool, and the agent takes the parent's model; `opencode run --agent <name>` falls back to its `build` agent without the definition.

```sh
opencode run -m <provider/model> --variant <effort> "Use the task tool with subagent_type <name>, passing this prompt unchanged: <task>"
```

## Long jobs

Run a command that may take more than a few minutes detached, not as one foreground call: a long build, a test suite against a service, a data migration. A foreground call can hit the harness's time cap, and a silent transcript looks like a stall, which invites a wrong resume or stop. Give the job a fresh folder, a log, an explicit timeout and a PID file, and poll `<run-folder>/log`. A review on another harness ([below](#running-an-agent-on-another-harness)) is such a job. On Linux:

```sh
cd <run-folder> && setsid nohup sh -c 'timeout -k 30 <seconds> "$@" & echo $! > pid; wait $!; echo "exit=$?"' sh <command> > log 2>&1 < /dev/null &
```

`setsid nohup` keeps the job alive after the command that started it ends, which a plain `&` does not under some harnesses. macOS has neither `setsid` nor `timeout` by default: there, say so and ask the developer. The log ends with `exit=` and a code: `124` the timeout ran out, `143` the job was stopped, `137` it ignored the stop and was killed 30 s later (look for processes it left behind), anything else the command's own exit code. To stop the job early, `kill "$(cat <run-folder>/pid)"` and nothing else. While its process is alive, never start the same job again, because a second copy writes to the same files.

## Known gaps

- Codex cuts long command output from the middle, keeping head and tail, so a cut output can look complete. Each command is cut at its own limit, then the whole tool result at about 10k tokens (about 40 KB), so a batch of commands shares one budget. The marker is `Warning: truncated output (original token count: N)`, with `…N tokens truncated…` where the middle was, and no full copy is kept: read what was cut again by range, or write long output to a file and read that.
- Claude Code moves command output over about 30 KB to a file and shows a 2 KB preview with the file's path; its Read tool pages through the file.
- opencode keeps the head of a tool output, cut at 50 KB or a line limit, saves the full output to a file and says so.
- Each harness names models and efforts differently, so a model choice cannot be one generated field; each route in [models.md](models.md) names its harness and that harness's model ID.
