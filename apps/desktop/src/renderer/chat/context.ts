// What the context meter and its panel show for a thread's `context` (packages/protocol, "Context
// and compaction") and its agent's `compactAt`, after Claude Code's Context card: every figure
// is of the model's whole window, so no two figures count against different bases, and the rows
// add up to it: Used, Free until it compacts, Past this agent's limit while its threshold is below
// the model's, Room for the reply (Reply and provider reserve where the provider keeps more than
// our output cap, none where the window holds the input alone) and Safety margin. The count is the
// runner's estimate, so every figure is whole thousands of tokens, the total and the tokens line
// included, and percentages one decimal.
import type { Thread } from "@yourterms/protocol";

export type Context = NonNullable<Thread["context"]>;

export type ContextRowKey =
  | "used"
  | "free"
  | "past"
  | "reply"
  | "replyReserve"
  | "margin";

type ContextRow = {
  key: ContextRowKey;
  /** Whole thousands of tokens. */
  thousands: number;
  /** Tenths of a percent of the window. */
  tenths: number;
};

export type ContextView = {
  /** How full the window is, in whole percent, the Used row's rounded: the headline and the ring. */
  percent: number;
  /** The tokens used, in whole thousands, as the Used row. */
  used: number;
  /** The model's whole window in whole thousands, which the rows add up to. */
  total: number;
  /** The agent's threshold in whole thousands, where it is below the model's limit. */
  threshold: number | null;
  /** Within 10% of where the chat compacts, or past it, when the ring and bar darken. */
  near: boolean;
  /** Where the bar's parts end, as shares of the window. */
  bar: { used: number; point: number; limit: number; reply: number };
  /** The rows in the panel's order; they add up to `total` and to 100.0%. */
  rows: ContextRow[];
};

export function contextView(
  context: Context,
  compactAt: number | null,
): ContextView {
  const { window, limit, reply } = context;
  const threshold = compactAt !== null && compactAt < limit ? compactAt : null;
  const point = threshold ?? limit;
  const used = Math.min(context.tokens, window);
  // Each part's end along the window; after a compaction that failed, Used covers the parts it
  // has grown into, which shrink by as much.
  const ends: [ContextRowKey, number][] = [
    ["used", used],
    ["free", Math.max(point, used)],
  ];
  if (threshold !== null) ends.push(["past", Math.max(limit, used)]);
  ends.push(["margin", Math.max(window - reply, used)]);
  if (reply > 0)
    ends.push([reply > context.output ? "replyReserve" : "reply", window]);
  // Rounding each end rather than each part makes the rows sum to the total exactly, Free taking
  // what the others' rounding leaves, and keeps every row at 0 or more.
  const thousands = (tokens: number) => Math.round(tokens / 1000);
  const tenths = (tokens: number) => Math.round((tokens * 1000) / window);
  let start = 0;
  const rows = ends.map(([key, end]): ContextRow => {
    const row = {
      key,
      thousands: thousands(end) - thousands(start),
      tenths: tenths(end) - tenths(start),
    };
    start = end;
    return row;
  });
  // The panel lists the reply's room before the margin, as the bar's end shows the reply last.
  if (reply > 0) rows.push(...rows.splice(-2, 1));
  return {
    percent: Math.round((rows[0]?.tenths ?? 0) / 10),
    used: thousands(used),
    total: thousands(window),
    threshold: threshold === null ? null : thousands(threshold),
    near: context.tokens >= point * 0.9,
    bar: {
      used: used / window,
      point: point / window,
      limit: limit / window,
      reply: reply / window,
    },
    rows,
  };
}

const decimals = new Intl.NumberFormat("en", { maximumFractionDigits: 3 });

/**
 * Whole thousands of tokens as the panel writes every figure: 17K, 879K, 1.05M and 1.049M (a
 * million and more as millions, to the thousand), and 0.
 */
export function tokensLabel(thousands: number): string {
  if (thousands === 0) return "0";
  return thousands < 1000
    ? `${thousands}K`
    : `${decimals.format(thousands / 1000)}M`;
}

/** Tenths of a percent as the panel's rows write them: 1.6%, 100.0%. */
export function percentLabel(tenths: number): string {
  return `${(tenths / 10).toFixed(1)}%`;
}

const short = new Intl.NumberFormat("en", {
  notation: "compact",
  maximumSignificantDigits: 3,
});

/** Tokens in short form, as VS Code, Zed and Claude Code write them: 27K, 154K, 1.05M. */
export function shortTokens(tokens: number): string {
  return short.format(tokens);
}

/**
 * A model's window as it is marketed, the label people know: 1M for GPT-6.2 Sol's 1,050,000, as
 * OpenRouter, Copilot and Codex's docs write it; 256K for 262,144, 128K for 131,072.
 */
export function windowLabel(tokens: number): string {
  if (tokens >= 1_000_000) return `${Math.round(tokens / 1_000_000)}M`;
  // Binary sizes (multiples of 16 × 1024) are marketed by their KiB: 262,144 is 256K, not 262K.
  return `${tokens % 16_384 === 0 ? tokens / 1024 : Math.round(tokens / 1000)}K`;
}
