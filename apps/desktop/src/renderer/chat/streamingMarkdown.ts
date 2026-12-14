// While a reply streams, its last line is still being written. Markdown in that line that has
// opened but not yet closed (a code span, emphasis, a link, a bare URL) is held back from its mark
// on until it closes, as Claude's desktop app does, so no raw `**` or backtick shows and turns
// into something else, and a half-written link is never clickable. Constructs that have closed render at once. An open code fence is
// left alone: it renders as a code block while it streams. A list item or a table row still being
// written is held back until its line ends (a row of a table with or without its pipes, and a list
// item's indented next line too), and a table's head until its delimiter row has come, as Slack asks
// of streamed lists and tables ("Avoid streaming structured data … that looks broken until
// complete"). Only what is unfinished
// is held: a complete table shows, quoted or not, and a line with one pipe is text. A line of block
// markers alone (`1`, `#`, `-`, `===`) is held back too until more of it comes or it ends, since it
// may still start a list or a heading or turn the line above into one, and shown as text it would
// vanish a moment later.

import { lexer, type Token } from "marked";

const fence = /^ {0,3}(`{3,}|~{3,})/;
// What starts a line's block (quote, list item, task box, heading), kept so the line stays in it.
const blockPrefix =
  /^[ \t]*(?:>[ \t]?)*[ \t]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?(?:\[[ xX]\][ \t]+)?(?:#{1,6}[ \t]+)?/;
// A line that could still start a list or a heading, become a rule or turn the line above into a
// heading.
const blockMarkerOnly = /^[ \t]*(?:=+|-+|\*+|_+|#+|\d{1,9}[.)]?)[ \t]*$/;
// The start of a list item, or of a table row; a quote's markers before either.
const listItem = /^[ \t]*(?:>[ \t]?)*[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+/;
const tableRow = /^[ \t]*(?:>[ \t]?)*[ \t]*\|/;
const quoteMarkers = /^[ \t]*(?:>[ \t]?)*/;
// A table's delimiter row, `|---|:--:|` or `--|--`, once its quote markers are gone.
const tableDelimiter =
  /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
// A line indented under the one above, as a list item's next line is.
const indented = /^[ \t]+\S/;
// A list marker with nothing after it yet, which may still turn out to be text.
const bareListMarker = /^[ \t]*(?:>[ \t]?)*[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]*$/;
// A line that starts a block of its own, which ends a table above it.
const newBlock = /^[ \t]{0,3}(?:#{1,6}(?:[ \t]|$)|>)/;

/** The Markdown to render for a reply's text while it is still streaming. */
export function settleStreamingMarkdown(text: string): string {
  const lineStart = text.lastIndexOf("\n") + 1;
  const line = text.slice(lineStart);
  const head = text.slice(0, lineStart);
  if (insideFence(head) || fence.test(line)) return text;
  const block = lastBlock(head);
  // The line an indented line goes on from: the last one in the block that is not indented.
  const owner = block.findLast((each) => !indented.test(each)) ?? "";
  const unfinished =
    listItem.test(line) ||
    bareListMarker.test(line) ||
    blockMarkerOnly.test(line) ||
    tableRow.test(line) ||
    (isTable(block) && !newBlock.test(line)) ||
    (indented.test(line) && listItem.test(owner));
  if (line === "" || unfinished) return withoutTableHead(head);
  const prefix = blockPrefix.exec(line)?.[0] ?? "";
  const rest = line.slice(prefix.length);
  const open = firstUnclosed(rest);
  if (open === null) return text;
  return head + prefix + rest.slice(0, open);
}

/** The complete lines `head` ends with since its last blank line. */
function lastBlock(head: string): string[] {
  const lines = head.split("\n").slice(0, -1);
  const blank = lines.findLastIndex((line) => line.trim() === "");
  return lines.slice(blank + 1);
}

/** A table's delimiter row, quoted or not, with at least one pipe. */
function isDelimiter(line: string): boolean {
  const row = line.replace(quoteMarkers, "");
  return row.includes("|") && tableDelimiter.test(row);
}

/** Whether a block is a table: a head row, then its delimiter row; its rows follow to its end. */
function isTable(block: string[]): boolean {
  return block.findIndex(isDelimiter) > 0;
}

/**
 * The complete lines `head`, without a table's head at their end whose delimiter row has not come
 * yet (pipe rows, the first with at least two pipes), which would show as a paragraph and then jump
 * into a table.
 */
function withoutTableHead(head: string): string {
  const lines = head.split("\n");
  // `head` ends with its line break, so its last entry is empty.
  let start = lines.length - 1;
  while (start > 0 && tableRow.test(lines[start - 1] ?? "")) start--;
  const rows = lines.slice(start, -1);
  const [first] = rows;
  if (
    first === undefined ||
    first.split("|").length < 3 ||
    isTable(lastBlock(head))
  )
    return head;
  return lines.slice(0, start).join("\n") + (start > 0 ? "\n" : "");
}

function insideFence(completeLines: string): boolean {
  let opener: string | null = null;
  for (const line of completeLines.split("\n")) {
    const marker = fence.exec(line)?.[1];
    if (!marker) continue;
    if (opener === null) opener = marker;
    else if (closesFence(line, marker, opener)) opener = null;
  }
  return opener !== null;
}

/** Whether `line`, whose fence marker is `marker`, closes the fence `opener` opened. */
function closesFence(line: string, marker: string, opener: string): boolean {
  return (
    marker[0] === opener[0] &&
    marker.length >= opener.length &&
    line.trim() === marker
  );
}

/** Where the earliest construct that is still open starts in `text`, or null if none is. */
function firstUnclosed(text: string): number | null {
  // Escaped characters and the inside of closed code spans are literal: blank them out first.
  let plain = text.replace(/\\./g, "  ");
  const code = unclosedCodeSpan(plain);
  plain = code.plain;
  const starts = [
    code.open,
    unclosedEmphasis(plain),
    // A link: `[` with no `]` yet, `[...]` at the end (its `(` may follow), or `[...](` without `)`.
    /\[(?:[^\]]*|[^\]]*\]|[^\]]*\]\([^)]*)$/.exec(plain)?.index,
    // What may still become a tag, a comment or an autolink (`<b`, `</`, `<!-- note`,
    // `<https://exa`, `<me@exa`, and `<` alone); a comparison such as `2 < 3` or `x<y is true`
    // can no longer, once a space follows the word after `<`.
    /<(?:\/?[A-Za-z][\w+.-]*(?::[^\s<>]*)?|[^\s<>@]+@[^\s<>]*|!(?:--(?:(?!-->)[\s\S])*|[^\s>]*)|\/)?$/.exec(
      plain,
    )?.index,
    /(?:https?:\/\/|www\.)\S*$/.exec(plain)?.index,
  ].filter((start) => start !== undefined);
  return starts.length === 0 ? null : Math.min(...starts);
}

/** Blanks out closed code spans and finds where an unclosed one starts. */
function unclosedCodeSpan(text: string): {
  plain: string;
  open: number | undefined;
} {
  let plain = text;
  for (const run of text.matchAll(/`+/g)) {
    const close = plain.indexOf(run[0], run.index + run[0].length);
    if (plain[run.index] !== "`") continue; // inside a span closed earlier
    if (close === -1) return { plain, open: run.index };
    plain =
      plain.slice(0, run.index) +
      " ".repeat(close + run[0].length - run.index) +
      plain.slice(close + run[0].length);
  }
  return { plain, open: undefined };
}

/**
 * Pairs runs of `*`, `_` and `~` like brackets; returns where the earliest unpaired one starts.
 * Whether a run opens or closes follows CommonMark's flanking rules: it opens before a character
 * that is not a space, and not before punctuation unless a space or punctuation precedes it; it
 * closes the other way round; `_` inside a word does neither. A run inside a word, as in `2*3`,
 * which CommonMark lets `*` open, is not held: held, it would hide arithmetic until the line
 * ends, and the rare emphasis it opens shows once closed. A run at the end may still open.
 */
function unclosedEmphasis(text: string): number | undefined {
  const open: RegExpExecArray[] = [];
  for (const run of text.matchAll(/\*+|_+|~+/g)) {
    const before = text[run.index - 1] ?? " ";
    const after = text[run.index + run[0].length];
    const left = after === undefined || flanks(after, before);
    const right = flanks(before, after ?? " ");
    const closes =
      right && !(run[0][0] === "_" && left && !punctuation.test(after ?? ""));
    const opens = left && !right;
    if (closes && open.at(-1)?.[0] === run[0]) open.pop();
    else if (opens) open.push(run);
  }
  return open[0]?.index;
}

const space = /\s/u;
const punctuation = /[\p{P}\p{S}]/u;

/** Whether a run flanks toward `next`, coming from `previous`, in CommonMark's sense. */
function flanks(next: string, previous: string): boolean {
  return (
    !space.test(next) &&
    (!punctuation.test(next) ||
      space.test(previous) ||
      punctuation.test(previous))
  );
}

// A line that starts a block of its own after a blank line: not indented (a list item's next
// paragraph or indented code) and not a list item (which may continue the list above).
const startsBlock = /^(?![-+*](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$))\S/;

/**
 * Where a streaming reply splits into blocks that can no longer change, from `from` (the start
 * of a block) on: the start of each complete line that follows a blank line outside a code fence
 * and starts a block of its own. Each block then renders as it would in the whole text, so the
 * window renders the settled blocks once and only the rest again as text arrives.
 */
export function settledBreaks(text: string, from: number): number[] {
  const breaks: number[] = [];
  let opener: string | null = null;
  let afterBlank = false;
  for (
    let start = from, end = text.indexOf("\n", start);
    end !== -1;
    start = end + 1, end = text.indexOf("\n", start)
  ) {
    const line = text.slice(start, end);
    if (afterBlank && startsBlock.test(line)) breaks.push(start);
    const marker = fence.exec(line)?.[1];
    if (marker && opener === null) opener = marker;
    else if (marker && opener !== null && closesFence(line, marker, opener))
      opener = null;
    afterBlank = opener === null && line.trim() === "";
  }
  return breaks;
}

/**
 * An ended reply's tokens, lexed whole so what one block needs from another holds (a reference
 * link and its definition, raw HTML across a blank line), put back on the blocks the reply streamed
 * as (`blocks`, which together are `text`): each block's tokens, by where they start, or null for a
 * block whose text went into a token of the block before, or that shows nothing. Line breaks count
 * as marked counts them, `\r\n` and `\r` as one `\n`.
 */
export function blockTokens(
  text: string,
  blocks: string[],
): (Token[] | null)[] {
  const length = (block: string) => block.replace(/\r\n|\r/g, "\n").length;
  const grouped: Token[][] = blocks.map(() => []);
  let index = 0;
  let blockEnd = length(blocks[0] ?? "");
  let at = 0;
  for (const token of lexer(text)) {
    while (index < blocks.length - 1 && at >= blockEnd) {
      index++;
      blockEnd += length(blocks[index] as string);
    }
    grouped[index]?.push(token);
    at += token.raw.length;
  }
  return grouped.map((group) =>
    group.some(({ type }) => type !== "space" && type !== "def") ? group : null,
  );
}
