# Model routes

Which harness, model and effort each kind of work runs on. Agent definitions carry no model fields, so whoever dispatches an agent states the model and effort every time: a harness given none silently reuses the parent's, which hides which model did the work. Changing a route is one edit here. This page covers agents in `.agents/agents/` and one-off agents; a harness's built-in helpers keep their defaults.

## Routes

| Work | Harness | Model | Effort | Codex access program |
| --- | --- | --- | --- | --- |
| Building, research, docs | Claude Code | `claude-opus-5-5` | `high` | none |
| Reviews, such as `pr-reviewer` and `prompt-reviewer` | Codex | `gpt-6.3-astra` | `xhigh` | `standard` |
| Reviews of work made on a `gpt-6.3-astra` route | Claude Code | `claude-fable-5-2` | `xhigh` | none |
| Long unattended work with a checkable end, such as making flaky tests pass, when the founder asks for it | Codex | `gpt-6.3-astra` | `persistent` | `standard` |

`persistent` is not a level above `xhigh` but a mode: the model keeps working on one task for hours, sometimes past a day, testing its changes and trying other routes without waiting for another prompt, and its effort stays fixed meanwhile ([OpenAI's guide](https://learn.chatgpt.com/docs/long-running-work)). It uses substantially more tokens, so it runs only when the founder asks for it, on a task whose prompt states when it is done (an outcome, its constraints and a check that proves it). On the command line it is `-c model_reasoning_effort=persistent`; in an interactive session, `/persistent` or `/goal`.

Reviews run on another model family than the work they judge, because a reviewer from another family is less likely to share the maker's blind spots. Work that Astra made is reviewed by Claude Fable, the strongest Claude model, because it is the likeliest to catch what Astra missed; it costs more than Opus, so it reviews only that work. opencode has no route yet; the founder chooses a model when it is used.

## Applying them

Use your own harness's subagent tools whenever they can run the route, because native agents are more reliable and easier to work with:

- **From Claude Code,** a building or research agent, and a review on the Claude route, is a native subagent. Its call takes a model alias such as `opus` or `fable`, not a full model ID, so use the alias only while it resolves to the route's model.
- **From Codex,** a review on the Codex route is a native child with the route's model and effort. A child inherits its parent's access program, so this holds only when the parent runs on `standard`.
- **From a tree that uses these conventions from beside this checkout,** an agent that works on or reviews this repository starts from the command line in a checkout of it, which that tree's own recipe does, never as a built-in subagent, because a built-in subagent starts in the parent's folder and would work on, or review, the other repository.
- **A review on the Codex route from a Claude Code session** goes through Codex's command line, with the [Codex command](harness-compatibility.md#running-an-agent-on-another-harness) run from the repository root and these `<flags>`:

```sh
--cyber-access-program standard <sandbox> -m gpt-6.3-astra -c model_reasoning_effort=xhigh
```

- `--cyber-access-program standard` is passed every time, because without it Codex uses the account's default program, which may not be `standard`, and the run then fails or runs where the founder did not choose.
- `<sandbox>` depends on the reviewer. `pr-reviewer` gets `--dangerously-bypass-approvals-and-sandbox`, because it needs the network for `git fetch`, `gh` and installing locked dependencies, which the sandbox blocks. `prompt-reviewer` only reads the checkout and writes its verdict, so it gets `-s workspace-write`.

A review states its route with its verdict line. A session cannot always see its own runtime settings, so say which values were requested and which were confirmed.

## Stop and ask

If the work fits no row, or its route cannot be applied (model unavailable, rejected or out of quota, or the access program refused), ask the founder and wait rather than substitute another model, effort or program, because a substitute makes results incomparable and may send code where the founder did not approve it.
