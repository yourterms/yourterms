# Secrets

API keys and tokens live on each machine in the `secrets/` folder of the per-machine folder, outside every checkout, one file per secret. The per-machine folder is `~/.yourterms`, or the absolute path in `YOURTERMS_HOME` when that is set. This folder holds the small helper behind `just secret`, which lets a command use a secret without anyone seeing its value.

## Adding a secret

You write the file by hand; there is no command that stores a value, so a value never passes through an agent. Secret `<name>` is the file `secrets/<name>` in that folder. A name uses lowercase letters, digits, `-` and `_`, with `/` between a scope and a name, such as `openai/api_key`.

```sh
d="${YOURTERMS_HOME:-$HOME/.yourterms}/secrets"
mkdir -p "$d/openai" && chmod 700 "$d"
pbpaste > "$d/openai/api_key"   # macOS; on Linux `wl-paste`, or paste into an editor
chmod 600 "$d/openai/api_key"
```

`chmod 600` keeps the file readable by your user only. Paste rather than `echo <value> >`, so the value does not land in your shell history. The value is the file's content without one trailing line break.

## Commands

```sh
just secret check                                  # every secret, each as ok, empty or missing
just secret check openai/api_key [<name> ...]      # exits 1 if one of these is missing or empty
just secret exec --env OPENAI_API_KEY=openai/api_key [--env VAR=<name> ...] -- <command> [args]
```

- `check` never prints a value; it reads at most the first three bytes of a file to know it is not empty.
- `exec` runs the command with each value only in that environment variable and prints, logs and writes nothing itself. The command must not echo its environment either (no `env`, `printenv`, `set -x` or debug output that dumps it). It refuses a missing or empty secret before running anything.
- There is no command that prints a secret value.

## How agents use it

Agents follow the secrets rule in the root [AGENTS.md](../../AGENTS.md#safety-rules).

## Later

Planned as of 26 Nov 2026 (may be stale; updating this line is optional): once the YourTerms AWS account exists, the values move to AWS SSM Parameter Store behind the same two commands.
