import {
  type AliasImpact,
  type ClientResult,
  MAX_ALIAS_IMPACT,
} from "@yourterms/protocol";
import { assert, expect, test } from "vitest";
import {
  firstDetails,
  nextDetails,
  type ReadPage,
  reviewAlias,
  totals,
} from "./aliasReview.ts";

const thread = (id: string): AliasImpact => ({
  kind: "thread",
  id,
  name: id,
  agentId: "a",
  agentName: "Accounts",
  inherited: false,
  archived: false,
  blocked: false,
  adaptAnswer: false,
});

function threads(prefix: string) {
  return Array.from({ length: MAX_ALIAS_IMPACT }, (_, i) => thread(prefix + i));
}

function page(
  revision: string,
  items: AliasImpact[],
  nextId?: string,
): ClientResult<"model/previewAlias"> {
  return {
    items,
    revision,
    providerChange: true,
    smallerContext: true,
    losesImages: true,
    next: nextId ? { source: "thread", id: nextId, skip: 0, revision } : null,
  };
}

const long = { ...thread("b0"), archived: true, adaptAnswer: true };
const blocked: AliasImpact = {
  ...thread("a"),
  name: "Accounts",
  kind: "agent",
  blocked: true,
  adaptAnswer: true,
};
const inherited: AliasImpact = {
  ...blocked,
  kind: "routine",
  id: "r",
  name: "Overdue invoices",
  inherited: true,
  adaptAnswer: false,
};
const first = page("1".repeat(64), threads("a"), "b0");
const second = page("2".repeat(64), [long, ...threads("b").slice(1)], "c0");
const third = page("3".repeat(64), threads("c"), "d");
const last = page("4".repeat(64), [blocked, inherited]);

// A cursor includes the chain of revisions through the preceding page.
const read: ReadPage = async (after) => {
  if (!after) return first;
  if (after.revision === first.revision && after.id === "b0") return second;
  if (after.revision === second.revision && after.id === "c0") return third;
  if (after.revision === third.revision && after.id === "d") return last;
  throw new Error("Wrong preview cursor");
};

test("one review counts late exceptions once and names them even when threads are left out", async () => {
  const review = await reviewAlias(read);
  assert(review && typeof review !== "string");
  expect(review.revision).toBe(last.revision);
  expect(review.counts).toEqual({
    agent: { total: 1, blocked: 1, adapted: 0 },
    routine: { total: 1, blocked: 1, adapted: 0 },
    thread: { total: MAX_ALIAS_IMPACT * 3, blocked: 0, adapted: 1 },
  });
  const exceptions = firstDetails(review, true, true);
  expect(exceptions).toMatchObject({ items: [long], total: 3 });
  expect(await nextDetails(read, review, exceptions, true)).toMatchObject({
    items: [blocked, inherited],
    offset: 1,
    total: 3,
  });
  expect(totals(review, false)).toMatchObject({ blocked: 2, adapted: 0 });
  expect(firstDetails(review, false, true)).toMatchObject({
    items: [blocked, inherited],
    offset: 0,
    total: 2,
  });
});

test("a failed page or changed disclosure cannot produce a partial confirmation", async () => {
  expect(
    await reviewAlias(async (after) => (after ? "alias.changed" : first)),
  ).toBe("alias.changed");
  expect(
    await reviewAlias(async (after) =>
      after ? { ...last, providerChange: false } : first,
    ),
  ).toBe("alias.reviewAgain");
});

test("a different final page while browsing needs a new review, even with the same counts", async () => {
  const review = await reviewAlias(async (after) => (after ? last : first));
  assert(review && typeof review !== "string");
  const changed = page("5".repeat(64), [
    blocked,
    { ...inherited, name: "Weekly" },
  ]);
  const details = firstDetails(review, true, false);
  expect(await nextDetails(async () => changed, review, details, true)).toBe(
    "alias.reviewAgain",
  );
});
