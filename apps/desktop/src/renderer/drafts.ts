// The composer's drafts: one per chat, kept in the window's storage so
// they survive switching chats and restarting the app. Typing is saved at most 250 ms later, and
// switching chats, sending and closing the window save at once. Next to each draft it keeps the
// recovery copies: each draft a recovered prompt replaced, newest first, until the user brings it
// back or dismisses it. A copy is kept only once the storage took it: what would replace a draft
// does nothing when the storage refuses its copy (it is full), so no draft is ever displaced
// without a saved copy. The newest copy sits in a key of its own (the slot), so keeping one and
// bringing it back writes that one text, not the list of the older ones, which a copy joins once
// a newer one takes the slot. Each draft has a revision, which tells two moments of it apart by
// identity, never by their words.

import type { MessageRef, ModelSelection } from "@yourterms/protocol";

/** A thread before its first send. Keep references here and fetch the source when reopening. */
export type ThreadDraft = {
  id: string;
  chatId: string;
  parentRef: MessageRef | null;
  selection?: ModelSelection;
};

export function threadDraftsKey(runnerId: string, chatId: string) {
  return `thread-drafts:${runnerId}:${chatId}`;
}

// Before a message could have several threads, its ID identified the pane's draft.
export function replyDraftId(itemId: string) {
  return `reply:${itemId}`;
}

const SAVE_DELAY_MS = 250;

/** The key of a chat's draft: it belongs to the runner (`runnerId`) that holds the chat. */
export function draftKey(runnerId: string, threadId: string) {
  return `draft:${runnerId}:${threadId}`;
}

// A JSON list of the copies older than the slot's, newest first.
const recoveryKey = (key: string) => `recovery-copies:${key}`;
// The newest copy, as JSON, since a draft of files alone keeps an empty one.
const slotKey = (key: string) => `recovery-copy:${key}`;

/**
 * How many recovery copies each draft keeps at most, the newest; keeping one more drops the
 * oldest, so reading or rewriting the list costs the same however long the window is used.
 */
export const MAX_RECOVERY_COPIES = 20;

/** What became of the draft an action replaced: kept as the newest copy, not kept, or `full`. */
export type Kept = "kept" | "none" | "full";

/** `storage` is the window's `localStorage`. */
export function createDrafts(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
) {
  // Drafts the storage has not taken yet: typed, or refused (it is full) until a save takes them.
  const unsaved = new Map<string, string>();
  // The newest recovery copy of each draft as last read, so the window, which asks on every render
  // and every keystroke, does not read and parse it each time; cleared on each change.
  const newest = new Map<string, string | null>();
  // Report a failed write where the draft is now, even when Send opened another pane.
  const refused = new Map<string, "draft" | "send">();
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Each draft's revision, from one counter, set anew by each change to it, so a revision is never
  // seen twice, also across drafts.
  const revisions = new Map<string, number>();
  let counter = 0;

  function changed(key: string): void {
    refused.delete(key);
    counter += 1;
    revisions.set(key, counter);
  }

  function notify(): void {
    for (const listener of listeners) listener();
  }

  function write(key: string, text: string): void {
    if (text === "") storage.removeItem(key);
    else storage.setItem(key, text);
  }

  // Writes every unsaved draft; one the storage refuses stays in memory, which the window shows,
  // for the next save, so a save never throws to the cleanup or the send that asked for it.
  function save(): void {
    clearTimeout(timer);
    timer = undefined;
    for (const [key, text] of unsaved)
      try {
        write(key, text);
        unsaved.delete(key);
      } catch {
        // Full: kept in memory, as said above.
      }
  }

  // Writes `changes` in order, all or none: when the storage refuses one (it is full), those
  // written go back as they were, which takes no more room than they took, and it returns false.
  function writeAll(changes: [key: string, text: string][]): boolean {
    const written: [string, string][] = [];
    try {
      for (const [key, text] of changes) {
        const before = storage.getItem(key) ?? "";
        write(key, text);
        written.unshift([key, before]);
      }
      return true;
    } catch {
      for (const [key, text] of written) write(key, text);
      return false;
    }
  }

  function get(key: string): string {
    return unsaved.get(key) ?? storage.getItem(key) ?? "";
  }

  function localDrafts(key: string): ThreadDraft[] {
    return JSON.parse(get(key) || "[]");
  }

  function has(key: string): boolean {
    return (
      get(key) !== "" ||
      get(slotKey(key)) !== "" ||
      get(recoveryKey(key)) !== ""
    );
  }

  function set(key: string, text: string): void {
    unsaved.set(key, text);
    changed(key);
    timer ??= setTimeout(save, SAVE_DELAY_MS);
    notify();
  }

  function slot(key: string): string | null {
    const saved = storage.getItem(slotKey(key));
    return saved === null ? null : JSON.parse(saved);
  }

  function older(key: string): string[] {
    return JSON.parse(storage.getItem(recoveryKey(key)) || "[]");
  }

  // The change that keeps `list` as the older copies of `key`: the newest of them, beside the
  // slot's, up to `MAX_RECOVERY_COPIES` in all.
  function keepOlder(key: string, list: string[]): [string, string] {
    const kept = list.slice(0, MAX_RECOVERY_COPIES - 1);
    return [recoveryKey(key), kept.length > 0 ? JSON.stringify(kept) : ""];
  }

  // The changes that put `text` in the slot, the copy there moving to the older ones first.
  function keepNewest(key: string, text: string): [string, string][] {
    const previous = slot(key);
    return [
      ...(previous === null ? [] : [keepOlder(key, [previous, ...older(key)])]),
      [slotKey(key), JSON.stringify(text)],
    ];
  }

  // The changes that keep the draft `text` before a restore takes the newest copy (`inSlot`, or
  // the first older one): in the slot when that is empty, else first among the older ones.
  function keepFirst(
    key: string,
    text: string,
    inSlot: string | null,
  ): [string, string][] {
    return inSlot === null
      ? keepNewest(key, text)
      : [keepOlder(key, [text, ...older(key)])];
  }

  // Applies an action's changes to the draft `key` and its copies, written all or none, the draft
  // among them; `full` when the storage refuses one, and nothing changes but `notKept`.
  function apply(
    key: string,
    changes: [string, string][],
    kept: boolean,
  ): Kept {
    if (!writeAll(changes)) {
      refused.set(key, "draft");
      notify();
      return "full";
    }
    unsaved.delete(key);
    newest.clear();
    changed(key);
    notify();
    return kept ? "kept" : "none";
  }

  return {
    get,
    set,
    has,
    localDrafts,
    // Keep only the references needed to resume a draft, never the source text.
    remember(key: string, id: string, draft?: ThreadDraft) {
      const list = localDrafts(key);
      const kept = list.filter((entry) => entry.id !== id);
      if (!draft && list.length === kept.length) return;
      if (draft) kept.unshift(draft);
      set(key, kept.length ? JSON.stringify(kept) : "");
      save();
    },
    /**
     * Puts `text` in the draft, keeping the draft it replaces as the newest recovery copy, unless
     * that is empty or the same words; with `always` it is kept anyway: one with files, which go
     * with it, or one Up puts aside to bring back. `full` when the storage refused the copy, and
     * the draft stays as it was.
     */
    replace(key: string, text: string, always = false): Kept {
      const previous = get(key);
      const kept = always || (previous.trim() !== "" && previous !== text);
      return apply(
        key,
        [...(kept ? keepNewest(key, previous) : []), [key, text]],
        kept,
      );
    },
    /** The newest draft a `replace` put aside, or null. */
    recoveryCopy(key: string): string | null {
      if (!newest.has(key)) newest.set(key, slot(key) ?? older(key)[0] ?? null);
      return newest.get(key) ?? null;
    },
    /**
     * Brings the newest recovery copy back as the draft; a draft it replaces becomes the newest
     * copy, unless empty or the same words (`changed`). `always` keeps it anyway, as one with
     * files; `never` drops it, as Down past the newest drops the earlier message Up showed, which
     * then writes only the draft and the slot. `full` when the storage refused the draft's copy,
     * and both stay as they were.
     */
    restoreRecoveryCopy(
      key: string,
      keep: "changed" | "always" | "never" = "changed",
    ): Kept {
      const inSlot = slot(key);
      const copy = inSlot ?? older(key)[0];
      if (copy === undefined) return "none";
      const current = get(key);
      const kept =
        keep === "always" ||
        (keep === "changed" && current.trim() !== "" && current !== copy);
      // The draft kept first, then the copy's old place freed, which makes room for it as the
      // draft; Down past the newest so writes the slot and the draft alone.
      return apply(
        key,
        [
          ...(kept ? keepFirst(key, current, inSlot) : []),
          inSlot === null
            ? keepOlder(key, older(key).slice(1))
            : [slotKey(key), ""],
          [key, copy],
        ],
        kept,
      );
    },
    /** Drops the newest recovery copy; the next one, if any, shows in its place. */
    dismissRecoveryCopy(key: string): void {
      writeAll(
        slot(key) === null
          ? [keepOlder(key, older(key).slice(1))]
          : [[slotKey(key), ""]],
      );
      newest.clear();
      notify();
    },
    /** A moved draft must be reachable in Drafts after a restart. Its old copies stay behind. */
    move(
      from: string,
      runnerId: string,
      target: ThreadDraft,
      text: string,
    ): string | null {
      const to = draftKey(runnerId, target.id);
      const index = threadDraftsKey(runnerId, target.chatId);
      const list = localDrafts(index);
      if (
        !writeAll([
          [from, ""],
          [to, text],
          [index, JSON.stringify([target, ...list])],
        ])
      ) {
        refused.set(from, "draft");
        notify();
        return null;
      }
      unsaved.delete(from);
      unsaved.delete(index);
      changed(from);
      changed(to);
      notify();
      return to;
    },
    /** Move a draft and all its copies together, only into an empty conversation. */
    bind(from: string, to: string): boolean {
      if (has(to)) return false;
      const changes: [string, string][] = [];
      for (const part of [(key: string) => key, slotKey, recoveryKey]) {
        const old = part(from);
        changes.push([old, ""], [part(to), get(old)]);
      }
      if (!writeAll(changes)) return false;
      unsaved.delete(from);
      unsaved.delete(to);
      newest.clear();
      changed(from);
      changed(to);
      notify();
      return true;
    },
    /** Drops the draft `key` and its recovery copies, as its thread is deleted. */
    remove(key: string): void {
      unsaved.delete(key);
      writeAll([
        [key, ""],
        [slotKey(key), ""],
        [recoveryKey(key), ""],
      ]);
      changed(key);
      newest.clear();
      notify();
    },
    /** Whether the draft's last replacing action did nothing, its copy refused, until it changes. */
    notKept(key: string): boolean {
      return refused.get(key) === "draft";
    },
    sendFailed(key: string): void {
      refused.set(key, "send");
      notify();
    },
    notSent(key: string): boolean {
      return refused.get(key) === "send";
    },
    /** The draft's revision now: a new one after each change, also to the same words. */
    revision(key: string): number {
      return revisions.get(key) ?? 0;
    },
    /** Writes every unsaved draft now. */
    save,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
