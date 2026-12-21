import { expect, test } from "vitest";
import { createPager, type PagerState } from "./pager.ts";

/** A pager over pages the test answers by hand, with each read it made. */
function fakePager() {
  const reads: {
    after: string | null;
    answer: (
      page: { rows: string[]; next: string | null } | "host.error",
    ) => void;
  }[] = [];
  let state: PagerState<string> = {
    rows: null,
    next: null,
    loading: false,
    error: null,
  };
  const pager = createPager<string>(
    (after) =>
      new Promise((answer) => {
        reads.push({ after, answer });
      }),
    (next) => {
      state = next;
    },
  );
  return { pager, reads, state: () => state };
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

test("pages join in order after the first, and a failed page keeps its cursor for another try", async () => {
  const { pager, reads, state } = fakePager();
  void pager.refresh();
  reads[0]?.answer({ rows: ["a", "b"], next: "b" });
  await settle();
  expect(state()).toEqual({
    rows: ["a", "b"],
    next: "b",
    loading: false,
    error: null,
  });
  void pager.more();
  // Show more stays in place but cannot read the same page twice.
  expect(state()).toMatchObject({ next: "b", loading: true });
  void pager.more();
  expect(reads).toHaveLength(2);
  reads[1]?.answer("host.error");
  await settle();
  expect(state()).toEqual({
    rows: ["a", "b"],
    next: "b",
    loading: false,
    error: "host.error",
  });
  void pager.more();
  reads[2]?.answer({ rows: ["c"], next: null });
  await settle();
  expect(state()).toEqual({
    rows: ["a", "b", "c"],
    next: null,
    loading: false,
    error: null,
  });
});

// Code review of the tabs: with 51 failures and 50 read, a new failure refreshed the first page
// while Show more read after the old cursor; the old page joined the new one and a row was lost.
test("a refresh blocks the old cursor and drops a page that comes back for it", async () => {
  const { pager, reads, state } = fakePager();
  void pager.refresh();
  reads[0]?.answer({ rows: ["f50", "f49"], next: "f49" });
  await settle();
  void pager.more();
  void pager.refresh();
  expect(state()).toMatchObject({ next: "f49", loading: true });
  void pager.more();
  expect(reads).toHaveLength(3);
  // The page after the old cursor comes back first: dropped.
  reads[1]?.answer({ rows: ["f48"], next: null });
  await settle();
  expect(state().rows).toEqual(["f50", "f49"]);
  reads[2]?.answer({ rows: ["f51", "f50"], next: "f50" });
  await settle();
  expect(state()).toEqual({
    rows: ["f51", "f50"],
    next: "f50",
    loading: false,
    error: null,
  });
  // An older refresh that answers late is dropped too.
  void pager.refresh();
  void pager.refresh();
  reads[4]?.answer({ rows: ["new"], next: null });
  reads[3]?.answer({ rows: ["old"], next: "old" });
  await settle();
  expect(state()).toEqual({
    rows: ["new"],
    next: null,
    loading: false,
    error: null,
  });
});

// Re-review of the Threads tab: a busy row whose turn ended silently while the first page loaded
// lost its header, as `patch` had no rows to change, and the page, which no longer held the now
// idle thread, dropped the row.
test("a change made while a page is on its way applies to that page as it arrives", async () => {
  const { pager, reads, state } = fakePager();
  void pager.refresh();
  pager.patch((rows) => [...rows, "busy"]);
  reads[0]?.answer({ rows: ["new"], next: "new" });
  await settle();
  expect(state().rows).toEqual(["new", "busy"]);
  // Also over the rows shown, while a Ready reads the first page again or Show more the next.
  void pager.refresh();
  pager.patch((rows) => rows.map((row) => (row === "new" ? "renamed" : row)));
  expect(state().rows).toEqual(["renamed", "busy"]);
  reads[1]?.answer({ rows: ["new"], next: "new" });
  await settle();
  expect(state().rows).toEqual(["renamed"]);
  void pager.more();
  pager.patch((rows) => rows.map((row) => (row === "old" ? "older" : row)));
  reads[2]?.answer({ rows: ["old"], next: null });
  await settle();
  expect(state().rows).toEqual(["renamed", "older"]);
  // A change after the page came applies once, to the rows shown.
  pager.patch((rows) => [...rows, "late"]);
  void pager.refresh();
  reads[3]?.answer({ rows: ["first"], next: null });
  await settle();
  expect(state().rows).toEqual(["first"]);
});
