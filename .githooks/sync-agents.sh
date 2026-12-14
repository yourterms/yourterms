# Shared by post-checkout, post-commit and post-merge: regenerate harness agent files and the root
# AGENTS.md index (docs/harness-compatibility.md). Never blocks or fails the git command.
# On the checkout that ran the hook (YOURTERMS_TREE), its own sync script, or the one beside these
# hooks for a repository that uses them from another checkout. `git worktree add` runs
# post-checkout from the checkout it was given, so the one beside the hooks can be another
# checkout's.
tree="$(git rev-parse --show-toplevel 2>/dev/null)" || exit 0
script="$tree/scripts/sync-agents.py"
[ -f "$script" ] || script="$(dirname "$0")/../scripts/sync-agents.py"
if [ -f "$script" ] && command -v python3 >/dev/null 2>&1; then
  YOURTERMS_TREE="$tree" python3 "$script" --quiet || true
fi
exit 0
