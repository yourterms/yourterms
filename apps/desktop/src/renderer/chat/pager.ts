// The pages of a list read a page at a time with a cursor, as the Threads tab reads a chat's threads
// and its failed ones: `refresh` reads the first page again, `more` the page after the cursor. A
// refresh blocks the cursor it starts from, so a page read from an older cursor never joins the
// fresh first page (code review: a refresh racing Show more waiting threads skipped a row).
// `patch` changes the rows read, as a row's header changes while the list shows; a change made while
// a page is on its way also applies to that page as it arrives, since the page may have been read
// before it (re-review of the Threads tab: a busy row whose turn ended silently while the first page
// loaded was dropped, and the page, which no longer held it, lost it).
import type { MessageKey } from "../messages.ts";

export type PagerState<T> = {
  /** The rows read so far; null before the first page. */
  rows: T[] | null;
  /** Show more keeps its cursor while a page is on its way, so it can keep focus too. */
  next: string | null;
  loading: boolean;
  error: MessageKey | null;
};

type LoadPage<T> = (
  after: string | null,
) => Promise<{ rows: T[]; next: string | null } | MessageKey>;

export function createPager<T>(
  load: LoadPage<T>,
  onChange: (state: PagerState<T>) => void,
) {
  let state: PagerState<T> = {
    rows: null,
    next: null,
    loading: false,
    error: null,
  };
  // Rises with each refresh: a page that comes back for an older one is dropped.
  let generation = 0;
  // The reads on their way, and the changes made since the oldest of them began, for its page.
  let reading = 0;
  let held: ((rows: T[]) => T[])[] = [];
  function set(change: Partial<PagerState<T>>) {
    state = { ...state, ...change };
    onChange(state);
  }
  async function read(after: string | null) {
    if (after === null) generation++;
    const mine = generation;
    set({ loading: true, error: null });
    reading++;
    const page = await load(after);
    reading--;
    const changes = held;
    if (reading === 0) held = [];
    if (mine !== generation) return;
    if (typeof page === "string")
      return set({ error: page, next: after, loading: false });
    const rows = [...(after === null ? [] : (state.rows ?? [])), ...page.rows];
    set({
      rows: changes.reduce((each, change) => change(each), rows),
      next: page.next,
      loading: false,
    });
  }
  return {
    refresh: () => read(null),
    patch: (change: (rows: T[]) => T[]) => {
      if (reading > 0) held.push(change);
      if (state.rows !== null) set({ rows: change(state.rows) });
    },
    more: async () => {
      if (!state.loading && state.next !== null) await read(state.next);
    },
  };
}
