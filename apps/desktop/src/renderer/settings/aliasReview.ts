import type { AliasImpact, ClientResult } from "@yourterms/protocol";
import type { MessageKey } from "../messages.ts";

type Page = ClientResult<"model/previewAlias">;
// A cancelled read returns null. Never follow a late cursor on a closed review.
export type ReadPage = (
  after: Page["next"],
) => Promise<Page | MessageKey | null>;

export const kinds = ["agent", "routine", "thread"] as const;
type Counts = { total: number; blocked: number; adapted: number };
export type Summary = {
  counts: Record<AliasImpact["kind"], Counts>;
  first: Page;
  firstException: Page | null;
  firstNonThreadException: Page | null;
  revision: string;
};

function sameWarnings(a: Page, b: Page) {
  return (
    a.providerChange === b.providerChange &&
    a.smallerContext === b.smallerContext &&
    a.losesImages === b.losesImages
  );
}

function exception(item: AliasImpact, includeThreads: boolean) {
  return (
    (includeThreads || item.kind !== "thread") &&
    (item.blocked || item.adaptAnswer)
  );
}

/** Keep only the first page of each view, including exceptions with threads turned off. */
export async function reviewAlias(
  read: ReadPage,
): Promise<Summary | MessageKey | null> {
  const first = await read(null);
  if (!first || typeof first === "string") return first;
  const summary: Summary = {
    counts: {
      agent: { total: 0, blocked: 0, adapted: 0 },
      routine: { total: 0, blocked: 0, adapted: 0 },
      thread: { total: 0, blocked: 0, adapted: 0 },
    },
    first,
    firstException: null,
    firstNonThreadException: null,
    revision: first.revision,
  };
  let page = first;
  for (;;) {
    countPage(summary, page);
    if (!page.next) return summary;
    const next = await read(page.next);
    if (!next || typeof next === "string") return next;
    if (!sameWarnings(first, next)) return "alias.reviewAgain";
    page = next;
  }
}

function countPage(summary: Summary, page: Page) {
  summary.revision = page.revision;
  for (const item of page.items) {
    const row = summary.counts[item.kind];
    row.total++;
    if (!exception(item, true)) continue;
    summary.firstException ??= page;
    if (item.kind !== "thread") summary.firstNonThreadException ??= page;
    // A conversation that can't switch never sends its answer to the new model.
    if (item.blocked) row.blocked++;
    else row.adapted++;
  }
}

export function totals({ counts }: Summary, includeThreads: boolean) {
  let total = 0;
  let blocked = 0;
  let adapted = 0;
  for (const kind of kinds) {
    const row = counts[kind];
    total += row.total;
    if (kind === "thread" && !includeThreads) continue;
    blocked += row.blocked;
    adapted += row.adapted;
  }
  return { total, blocked, adapted };
}

export type Details = {
  exceptions: boolean;
  offset: number;
  total: number;
  items: AliasImpact[];
  next: Page["next"];
};

export function firstDetails(
  summary: Summary,
  includeThreads: boolean,
  exceptions: boolean,
): Details {
  const { total, blocked, adapted } = totals(summary, includeThreads);
  const page = exceptions
    ? includeThreads
      ? summary.firstException
      : summary.firstNonThreadException
    : summary.first;
  if (!page) throw new Error("No exceptions to show");
  return {
    exceptions,
    offset: 0,
    total: exceptions ? blocked + adapted : total,
    items: exceptions
      ? page.items.filter((item) => exception(item, includeThreads))
      : page.items,
    next: page.next,
  };
}

/** Browsing can't replace the revision that the member reviewed. The host checks it again at Apply. */
export async function nextDetails(
  read: ReadPage,
  summary: Summary,
  current: Details,
  includeThreads: boolean,
): Promise<Details | MessageKey | null> {
  const offset = current.offset + current.items.length;
  let after = current.next;
  while (after) {
    const page = await read(after);
    if (!page || typeof page === "string") return page;
    const items = current.exceptions
      ? page.items.filter((item) => exception(item, includeThreads))
      : page.items;
    const end = offset + items.length;
    if (
      !sameWarnings(summary.first, page) ||
      end > current.total ||
      (!page.next &&
        (page.revision !== summary.revision || end !== current.total)) ||
      (!current.exceptions && page.next && end === current.total)
    )
      return "alias.reviewAgain";
    if (items.length) return { ...current, offset, items, next: page.next };
    after = page.next;
  }
  return "alias.reviewAgain";
}
