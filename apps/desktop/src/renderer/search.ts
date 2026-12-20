// What the app's two searches share:
// the words of a query and where they are in a text, as the host's `message/search` matches them.
// The host finds a message when each word starts a word in it, ignoring case and accents; the app
// marks each such word, in a result's excerpt and in the chat.

import {
  type MessageMatch,
  MIN_SEARCH_WORD,
  type Thread,
} from "@yourterms/protocol";

const WORD = /[\p{L}\p{N}]+/gu;

/** A word in lower case without accents, as the host's index compares words. */
export function folded(word: string): string {
  return word.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/** The words of a query, folded: its runs of letters and digits, as the host splits it. */
export function searchWords(query: string): string[] {
  return [...new Set(Array.from(query.match(WORD) ?? [], folded))];
}

/** The words of a query the host looks for in messages: those of `MIN_SEARCH_WORD` or more. */
export function messageWords(query: string): string[] {
  return searchWords(query).filter((word) => word.length >= MIN_SEARCH_WORD);
}

/** Whether `text` has a word that each of `words` starts, as a match on the host does. */
export function matchesAll(text: string, words: string[]): boolean {
  const tokens = Array.from(text.match(WORD) ?? [], folded);
  return (
    words.length > 0 &&
    words.every((word) => tokens.some((token) => token.startsWith(word)))
  );
}

/** Where the words of `text` that one of `words` starts are: each word's start and end. */
export function matchRanges(
  text: string,
  words: string[],
): [start: number, end: number][] {
  if (words.length === 0) return [];
  return [...text.matchAll(WORD)].flatMap(({ 0: token, index }) =>
    words.some((word) => folded(token).startsWith(word))
      ? [[index, index + token.length] as [number, number]]
      : [],
  );
}

/** The DOM ranges of the matched words in the text under `root`, for a CSS highlight. */
export function domRanges(root: Node, words: string[]): Range[] {
  const ranges: Range[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode())
    for (const [start, end] of matchRanges(node.nodeValue ?? "", words)) {
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, end);
      ranges.push(range);
    }
  return ranges;
}

/**
 * An open title search's threads after the host sent `thread`'s header (`thread/updated`), so they
 * show each title as it is now, the matching done as the host's `thread/search` does it: a thread
 * shown takes the header, or leaves once its title lacks one of `words`; a thread on a message not
 * shown whose title now has them all joins at its place, newest thread first, when that place is
 * among the threads read (`next`, the cursor of the page after, is null on the last), else a later
 * page brings it. Any other header changes nothing, so a search holds only what it shows, however
 * many headers the window hears.
 */
export function titleResults(
  threads: Thread[],
  next: string | null,
  thread: Thread,
  words: string[],
): Thread[] {
  const matches =
    thread.ownerChatId !== undefined && matchesAll(thread.title, words);
  if (threads.some(({ id }) => id === thread.id))
    return matches
      ? threads.map((row) => (row.id === thread.id ? thread : row))
      : threads.filter(({ id }) => id !== thread.id);
  if (!matches) return threads;
  const at = threads.findIndex(({ createdAt }) => createdAt < thread.createdAt);
  if (at !== -1) return threads.toSpliced(at, 0, thread);
  return next === null ? [...threads, thread] : threads;
}

/**
 * Message matches after the host sent `thread`'s header: those in that thread show its title as it
 * is now; the same matches when none is in it.
 */
export function retitled(
  matches: MessageMatch[],
  thread: Thread,
): MessageMatch[] {
  const inIt = (match: MessageMatch) =>
    match.threadId === thread.id && match.thread !== null;
  if (!matches.some(inIt)) return matches;
  return matches.map((match) =>
    inIt(match) ? { ...match, thread: thread.title } : match,
  );
}
