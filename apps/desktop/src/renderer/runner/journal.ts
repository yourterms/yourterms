// The journal of sends: per chat, and per runner store, the latest send the runner has not
// confirmed, with its frozen request, saved before it leaves, so it survives a restart. Part of the
// sends (sends.ts), on the runner store's state.
import { type createDrafts, replyDraftId, threadDraftsKey } from "../drafts.ts";
import type { Submission } from "./sends.ts";
import type { RunnerState } from "./store.ts";

/**
 * The journal in `storage` (the window's `localStorage`), on the store's state: `get` reads it and
 * `update` changes it.
 */
export function createJournal(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
  get: () => RunnerState,
  update: (change: Partial<RunnerState>) => void,
) {
  // The journal of sends: per chat, and per runner store, the latest send the runner has not
  // confirmed, with its frozen request, saved before it leaves.
  const journalKey = (runnerId: string) => `submissions:${runnerId}`;

  // Throws when the window's storage refuses the write, such as when it is full.
  function saveJournal(submissions: Record<string, Submission>): void {
    // Sends begin once the runner has answered, so its ID is known.
    const key = journalKey(get().runnerId ?? "");
    const journal = Object.values(submissions).filter(
      ({ status }) => status.state !== "accepted",
    );
    if (journal.length === 0) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify(journal));
  }

  // A send already on its way goes on when its change does not fit: the journal keeps its last
  // saved state, which a restart reads as an unanswered send to check.
  function setSubmissions(submissions: Record<string, Submission>): void {
    const kept = released(submissions);
    update({ submissions: kept });
    try {
      saveJournal(kept);
    } catch {}
  }

  // After a restart nothing is sent by itself: a send that was on its way is unanswered, and
  // settles once its turn shows up, by Retry delivery, or by a Stop that withdraws it.
  function savedSubmissions(
    runnerId: string,
    drafts: ReturnType<typeof createDrafts>,
  ): Record<string, Submission> {
    const saved: Submission[] = JSON.parse(
      storage.getItem(journalKey(runnerId)) ?? "[]",
    );
    for (const submission of saved) restoreStart(runnerId, drafts, submission);
    return Object.fromEntries(
      saved.map((submission) => [
        submission.id,
        submission.status.state === "sending"
          ? { ...submission, status: { state: "uncertain" } }
          : submission,
      ]),
    );
  }

  return { saveJournal, setSubmissions, savedSubmissions };
}

// Once the window shows a send's turn, it is settled and goes, by its own ID, so the window keeps
// no frozen text it will not show again. Every other send stays, with its ID and payload for Retry,
// until it settles or the member sends again in its chat (`submit`).
function released(
  submissions: Record<string, Submission>,
): Record<string, Submission> {
  const kept = Object.entries(submissions).filter(
    ([, { status }]) => !(status.state === "accepted" && !status.starting),
  );
  return kept.length === Object.keys(submissions).length
    ? submissions
    : Object.fromEntries(kept);
}

// A first send used to live at the message it replied to, or in the chat for /thread.
// Add only local routing information. Retry must send the original ID and exact params.
function restoreStart(
  runnerId: string,
  drafts: ReturnType<typeof createDrafts>,
  { id, request }: Submission,
) {
  if (request.method !== "thread/start" || request.draftId) return;
  const { chat, parent } = request.params;
  const chatId = parent?.threadId ?? chat;
  if (!chatId) return;
  const draftId = parent ? replyDraftId(parent.itemId) : id;
  request.chatId = chatId;
  request.draftId = draftId;
  const key = threadDraftsKey(runnerId, chatId);
  if (drafts.localDrafts(key).some((entry) => entry.id === draftId)) return;
  drafts.remember(key, draftId, {
    id: draftId,
    chatId,
    parentRef: parent ?? null,
  });
}
