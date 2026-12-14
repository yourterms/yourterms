// The composer's drafts: one per chat, kept in the window's storage so
// they survive switching chats and restarting the app. Typing is saved at most 250 ms later, and
// switching chats, sending and closing the window save at once. Next to each draft it keeps the
// recovery copies: each draft a recovered prompt replaced, newest first, until the user brings it
// back or dismisses it.

const SAVE_DELAY_MS = 250;

/** The key of a chat's draft: it belongs to the runner (`runnerId`) that holds the chat. */
export function draftKey(runnerId: string, threadId: string) {
  return `draft:${runnerId}:${threadId}`;
}

// A JSON list of the copies, newest first.
const recoveryKey = (key: string) => `recovery-copies:${key}`;

/** `storage` is the window's `localStorage`. */
export function createDrafts(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
) {
  const unsaved = new Map<string, string>();
  // The newest recovery copy of each draft as last read, so the window, which asks on every
  // render and every keystroke, does not parse the whole list each time; cleared on each change.
  const newest = new Map<string, string | null>();
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function save(): void {
    clearTimeout(timer);
    timer = undefined;
    for (const [key, text] of unsaved) {
      if (text === "") storage.removeItem(key);
      else storage.setItem(key, text);
    }
    unsaved.clear();
  }

  function get(key: string): string {
    return unsaved.get(key) ?? storage.getItem(key) ?? "";
  }

  function copies(key: string): string[] {
    return JSON.parse(get(recoveryKey(key)) || "[]");
  }

  // The change that keeps `list` as the copies of `key`.
  function keepCopies(key: string, list: string[]): [string, string] {
    return [recoveryKey(key), list.length > 0 ? JSON.stringify(list) : ""];
  }

  // Changes take effect at once and are written now.
  function saveNow(changes: [key: string, text: string][]): void {
    newest.clear();
    for (const [key, text] of changes) unsaved.set(key, text);
    save();
    for (const listener of listeners) listener();
  }

  return {
    get,
    set(key: string, text: string): void {
      unsaved.set(key, text);
      timer ??= setTimeout(save, SAVE_DELAY_MS);
      for (const listener of listeners) listener();
    },
    /**
     * Puts `text` in the draft, keeping the draft it replaces as the newest recovery copy, also an
     * empty one when it has files (`withFiles`), which go with it. Returns whether it kept one.
     */
    replace(key: string, text: string, withFiles = false): boolean {
      const previous = get(key);
      const changes: [string, string][] = [[key, text]];
      const kept = (previous.trim() !== "" || withFiles) && previous !== text;
      if (kept) changes.push(keepCopies(key, [previous, ...copies(key)]));
      saveNow(changes);
      return kept;
    },
    /** The newest draft a `replace` put aside, or null. */
    recoveryCopy(key: string): string | null {
      if (!newest.has(key)) newest.set(key, copies(key)[0] ?? null);
      return newest.get(key) ?? null;
    },
    /**
     * Brings the newest recovery copy back as the draft; a draft it replaces becomes the newest
     * copy, so no text is lost.
     */
    restoreRecoveryCopy(key: string): void {
      const [copy, ...older] = copies(key);
      if (copy === undefined) return;
      const current = get(key);
      const kept =
        current.trim() !== "" && current !== copy ? [current, ...older] : older;
      saveNow([[key, copy], keepCopies(key, kept)]);
    },
    /** Drops the newest recovery copy; the next one, if any, shows in its place. */
    dismissRecoveryCopy(key: string): void {
      saveNow([keepCopies(key, copies(key).slice(1))]);
    },
    /** Drops the draft `key` and its recovery copies, as its thread is deleted. */
    remove(key: string): void {
      saveNow([
        [key, ""],
        [recoveryKey(key), ""],
      ]);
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
