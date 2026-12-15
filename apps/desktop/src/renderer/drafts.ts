// The composer's drafts: one per chat, kept in the window's storage so
// they survive switching chats and restarting the app. Typing is saved at most 250 ms later, and
// switching chats, sending and closing the window save at once. Next to each draft it keeps the
// recovery copies: each draft a recovered prompt replaced, newest first, until the user brings it
// back or dismisses it. The newest sits in a key of its own (the slot), so keeping one draft and
// bringing it back, as Up and Down past the newest do, writes that one text and not the list of the
// older ones, which a copy joins only once a newer one takes the slot. Each draft has a revision,
// which tells two moments of it apart by identity, never by their words.

const SAVE_DELAY_MS = 250;

/** The key of a chat's draft: it belongs to the runner (`runnerId`) that holds the chat. */
export function draftKey(runnerId: string, threadId: string) {
  return `draft:${runnerId}:${threadId}`;
}

// A JSON list of the copies older than the slot's, newest first.
const recoveryKey = (key: string) => `recovery-copies:${key}`;
// The newest copy, as JSON, since a draft of files alone keeps an empty one.
const slotKey = (key: string) => `recovery-copy:${key}`;

/** `storage` is the window's `localStorage`. */
export function createDrafts(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
) {
  // What is not written yet, in the order to write it: each change writes a text's new place before
  // its old place goes, so a write the storage refuses (it is full) loses no saved text.
  const unsaved = new Map<string, string>();
  // The newest recovery copy of each draft as last read, so the window, which asks on every render
  // and every keystroke, does not read and parse it each time; cleared on each change.
  const newest = new Map<string, string | null>();
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Each draft's revision, from one counter, set anew by each change to it, so a revision is never
  // seen twice, also across drafts.
  const revisions = new Map<string, number>();
  let counter = 0;

  function changed(key: string): void {
    counter += 1;
    revisions.set(key, counter);
  }

  function notify(): void {
    for (const listener of listeners) listener();
  }

  // Writes what is unsaved, in order; a refusal throws, and it and what follows stay unsaved.
  function save(): void {
    clearTimeout(timer);
    timer = undefined;
    for (const [key, text] of unsaved) {
      if (text === "") storage.removeItem(key);
      else storage.setItem(key, text);
      unsaved.delete(key);
    }
  }

  function pend(key: string, text: string): void {
    unsaved.delete(key);
    unsaved.set(key, text);
  }

  function get(key: string): string {
    return unsaved.get(key) ?? storage.getItem(key) ?? "";
  }

  function slot(key: string): string | null {
    const saved = get(slotKey(key));
    return saved === "" ? null : JSON.parse(saved);
  }

  function older(key: string): string[] {
    return JSON.parse(get(recoveryKey(key)) || "[]");
  }

  // The change that keeps `list` as the older copies of `key`.
  function keepOlder(key: string, list: string[]): [string, string] {
    return [recoveryKey(key), list.length > 0 ? JSON.stringify(list) : ""];
  }

  // The changes that put `text` in the slot, the copy there moving to the older ones first.
  function keepNewest(key: string, text: string): [string, string][] {
    const previous = slot(key);
    return [
      ...(previous === null ? [] : [keepOlder(key, [previous, ...older(key)])]),
      [slotKey(key), JSON.stringify(text)],
    ];
  }

  // Changes take effect at once and are written now, in order. A write the storage refuses leaves
  // it and the rest in memory, which the window shows, to write with the next save; what is
  // written by then loses no text, by their order.
  function saveNow(changes: [key: string, text: string][]): void {
    newest.clear();
    for (const [key, text] of changes) {
      pend(key, text);
      changed(key);
    }
    try {
      save();
    } catch {
      // The storage is full: what it refused stays in memory, as said above.
    }
    notify();
  }

  return {
    get,
    set(key: string, text: string): void {
      pend(key, text);
      changed(key);
      timer ??= setTimeout(save, SAVE_DELAY_MS);
      notify();
    },
    /**
     * Puts `text` in the draft, keeping the draft it replaces as the newest recovery copy, unless
     * that is empty or the same words; with `always` it is kept anyway: one with files, which go
     * with it, or one Up puts aside to bring back. Returns whether it kept one.
     */
    replace(key: string, text: string, always = false): boolean {
      const previous = get(key);
      const kept = always || (previous.trim() !== "" && previous !== text);
      saveNow([...(kept ? keepNewest(key, previous) : []), [key, text]]);
      return kept;
    },
    /** The newest draft a `replace` put aside, or null. */
    recoveryCopy(key: string): string | null {
      if (!newest.has(key)) newest.set(key, slot(key) ?? older(key)[0] ?? null);
      return newest.get(key) ?? null;
    },
    /**
     * Brings the newest recovery copy back as the draft; a draft it replaces becomes the newest
     * copy, so no text is lost, unless empty or the same words (`changed`). `always` keeps it
     * anyway, as one with files; `never` drops it, as Down past the newest drops the earlier
     * message Up showed, which then writes only the draft and the slot. Returns whether it kept
     * the draft.
     */
    restoreRecoveryCopy(
      key: string,
      keep: "changed" | "always" | "never" = "changed",
    ): boolean {
      // The older copies are read only when the slot is empty or the draft joins them, so Down
      // past the newest reads and writes the draft and the slot alone.
      const inSlot = slot(key);
      const copy = inSlot ?? older(key)[0];
      if (copy === undefined) return false;
      const current = get(key);
      const kept =
        keep === "always" ||
        (keep === "changed" && current.trim() !== "" && current !== copy);
      // The draft kept where it takes no copy's place, then the copy brought back, then its old
      // place emptied.
      saveNow(
        inSlot === null
          ? [
              ...(kept ? keepNewest(key, current) : []),
              [key, copy],
              keepOlder(key, older(key).slice(1)),
            ]
          : [
              ...(kept ? [keepOlder(key, [current, ...older(key)])] : []),
              [key, copy],
              [slotKey(key), ""],
            ],
      );
      return kept;
    },
    /** Drops the newest recovery copy; the next one, if any, shows in its place. */
    dismissRecoveryCopy(key: string): void {
      saveNow(
        slot(key) === null
          ? [keepOlder(key, older(key).slice(1))]
          : [[slotKey(key), ""]],
      );
    },
    /** Drops the draft `key` and its recovery copies, as its thread is deleted. */
    remove(key: string): void {
      saveNow([
        [key, ""],
        [slotKey(key), ""],
        [recoveryKey(key), ""],
      ]);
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
