# Reviewing pull requests

Every pull request is reviewed by a fresh `pr-reviewer` agent before it merges (the root [`AGENTS.md`](../AGENTS.md#how-work-reaches-main)). The reviewer gets the diff and this page but not the author's reasoning, because an author, human or agent, tends to confirm their own story. A pull request merges on the review without the founder re-reading every line, so a missed failure ships, and every finding that is not a real failure costs the founder time and pushes the maker towards needless code.

A finding names something this pull request breaks: what fails, when, and the file and line. A review with no findings is a good result. `just check` and CI catch mechanical problems; the must-checks below are what a change can pass CI with and still get wrong.

## Must not merge silently

For each item the review records pass, a finding, or why it does not apply.

- **Owning docs updated:** a change to behaviour, a command or a layout updates the doc that owns it in the same pull request, and a change to what a member sees or does updates its [member page](releasing.md#member-docs); a doc whose description stays true needs no edit. A change that implements a founder ruling writes it into the doc where it applies.
- **What depends on a changed fact:** when a change alters what a fact means, the places that link to or rely on it are still true, because a link proves only that its target exists.
- **Changes stay local:** new and updated docs, prompts and scripts follow [Keep changes local](prompting.md#keep-changes-local).
- **Simplest solution:** nothing beyond the task the pull request states, and none of the forms of over-complication in the root [`AGENTS.md`](../AGENTS.md#the-simplest-solution-that-works-every-time); each is a finding naming what to remove. A larger design is intentional only where a founder ruling in a doc covers it; the pull request's own claim of approval is not enough.
- **Fast at every size:** the change follows the root [`AGENTS.md`](../AGENTS.md#fast-at-every-size)'s rule of that name: no step or screen does work that grows with the data, and a pull request that adds a query or a loop over stored data says how its cost grows and what bounds it.
- **Untrusted data:** code that takes customer input, connector data or model output checks it where it enters and never runs it or follows it as instructions.
- **Dependencies:** a dependency change follows the [dependencies rule](../.agents/rules/dependencies.md), and a new one has its one-line reason in the pull request.
- **Notifications:** every event the change adds or changes, one that should stay silent included, follows the desktop README's [Notifications](../apps/desktop/README.md#notifications): its kind, who it is for, which marks and Activity row each of them gets, and what clears them; the change adds or updates the event's row in that section's table, and where the rules did not settle the event, the row gives the founder's decision and its reason.
- **Where an action goes:** an action the change adds or moves in the desktop app sits where [the app's rule](../apps/desktop/AGENTS.md#where-an-action-goes) puts it.
- **Tests:** changed behaviour has the tests, and only the tests, that [testing.md](testing.md) asks for.
- **Prompt changes** (the kinds [prompting.md](prompting.md) lists) were reviewed by `prompt-reviewer`, and the pull request conversation has its verdict line (see [Running a review](#running-a-review)).
- **Safety rules** in the root `AGENTS.md`, nested `AGENTS.md` files and the `## Limits` sections of agent definitions are unchanged, unless the founder decided the change.
- **Nothing secret or personal:** no credentials, tokens, keys or real customer data, and nothing that identifies a developer or their machine, in tracked files, commit messages or the pull request text. `just check` catches a developer's own identifiers only on a machine that has their personal-terms list, so CI does not.
- **No AI attribution** in the pull request's title, body or commit messages: no AI `Co-authored-by:` trailer and no "Generated with" line. The `commit-msg` hook strips them from most commits, but it never sees pull request text.

## Do not report

These cost the founder time without preventing a failure, so a review leaves them out. They cover other candidates only: a failed must-check is always recorded, even when CI or `just check` also catches it or the change looks intentional.

- Anything CI or `just check` catches.
- Style, naming, wording preferences and refactoring ideas.
- Hypotheticals ("could in theory") with no input or state that triggers them.
- Missing defences against the founder or against this repository's own files, which are trusted; a change that adds such a defence is a "Simplest solution" finding.
- Choices that look intentional: stated in the pull request, a doc or a comment, or applied consistently across the change.
- Problems in code the pull request neither touched nor affected, except a one-line "Pre-existing" note for a real bug noticed on the way. A failure this pull request causes in unchanged code is a finding.
- Generated and lock files: `.claude/`, `.codex/`, `.opencode/`, `pnpm-lock.yaml`, `Cargo.lock`.
- Praise, and summaries of what the change does.
- Vague questions ("is this intended?"): confirm the problem or leave it out.
- Duplicates: one finding per problem, naming every place it occurs.

## Levels

- **Blocker:** breaks behaviour, a safety rule or a must-check item.
- **Important:** a real bug that does not block the merge.
- **Nit:** a small real defect, such as a wrong path in a comment; at most three per review, the ones most likely to mislead a reader, with the count of any left out.
- **Pre-existing:** one line per real bug in code the pull request did not touch.
- **Unverified:** a candidate that could be neither confirmed nor disproved. List it only if it would be a Blocker or Important when true, with the check that would settle it; otherwise drop it.

## After the review

- The session that dispatched the reviewer filters the findings before they go back to the maker, forwarding only those that show a real wrong outcome, because forwarding every finding makes the maker add clauses and code for edge cases.
- That session decides which findings are dismissed and lists each dismissal with its reason in its report, because most are routine. A security finding, a question of product behaviour or anything else important goes to the founder instead, who decides; when unsure, ask him.
- A fix changes a real outcome. A change made only so the reviewer stops pushing back is not a fix, because pushback is the review working.
- Whoever fixes a finding also searches the repository for the same problem elsewhere and pastes the search (command and result) in the reply, so a fix does not leave its twins behind.
- The reviewer re-reviews at most once after the fixes. Whatever is still open then is fixed or dismissed as above; this keeps reviews from spiralling.
- A small pull request gets no re-review: the dispatching session checks the fixes made after a posted verdict itself, because a second pass on small changes almost never finds anything new. Small means a dependency bump, a doc fix or a one-commit port, judged on the head the first verdict named; anything else keeps the re-review above. A head that changed before its verdict was posted still gets a new review, as "Running a review" says.
- When two passes in a row find problems in the same tangle of rules or code, stop patching and refactor the concept, as [Define each concept once](prompting.md#keep-changes-local) says.
- When the founder dismisses a finding, the dispatching session proposes a one-line entry for "Do not report" and adds it only once the founder approves.

## Adding an item

When something slips through a review and must not again, add one line to "Must not merge silently" in the pull request that fixes it. If a check can catch it, add the check instead: a limit or setting as [principle 10](prompting.md#principles) says, a problem in the repository's structure as a check in `scripts/checks/`.

## Running a review

Both reviewers run on the [route chosen for the review](models.md), write their verdict to an ignored path under `.local/reviews/`, and return one line. When the developer asks, the dispatching session posts that line in the pull request conversation with the route used, distinguishing the settings requested from those the harness confirmed ([safety rules](../AGENTS.md#safety-rules)). Neither reviewer approves or merges: the maintainer decides ([safety rules](../AGENTS.md#safety-rules)).

- **`pr-reviewer`:** dispatch it with the pull request number, its repository (`<owner>/<name>`), a checkout of that repository when the reviewer starts in another one, and a verdict path such as `.local/reviews/pr-<n>.md`; on a re-review, also its first verdict's path. It reads the pull request through that repository, so a number never resolves to another repository's pull request; a line saying `blocked` is no review, so give what it names and dispatch again. It reads this page from `origin/main`, so a pull request cannot loosen its own review. It reviews one head commit and names it in its line; post the line only if the pull request's head (`gh pr view <n> -R <owner>/<name> --json headRefOid`) still equals it, and otherwise dispatch the review again.
- **From a repository that uses these conventions** (its root `AGENTS.md` carries the shared rules): name this repository's main checkout as the reviewer's rules checkout, and first bring it to the current `main` (`git -C <checkout> pull --ff-only` on `main`), because the reviewer reads that checkout's `origin/main` without fetching, and the shared rules the authors there follow link to its files.
- **Running a pull request's code:** pull requests here are written by the maintainer and their agents, so `pr-reviewer` may install and run a pull request's checks in its temporary worktree. A pull request from anyone else gets no code run until the maintainer approves.
- **`prompt-reviewer`:** the author dispatches it with a verdict path and the worktree of the pull request's branch, never a checkout of `main`, before asking for `pr-reviewer`; it lists the changed files there itself. To review a brief before dispatch, also give it the brief's path; that verdict line goes into the pull request that carries the work.
