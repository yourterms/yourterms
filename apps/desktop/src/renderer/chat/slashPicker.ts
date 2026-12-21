// The `/` menu's text rules, after Claude Code's commands: a `/` at the start of the message opens
// it, the rest of that word filters the commands and then the agent's skills by name and
// description, choosing a command runs it and takes the word out, and choosing a skill puts
// `/name` in the word's place.

/** The word that opens the menu: where it ends in the text, and what follows `/`. */
type SlashToken = { end: number; query: string };

/** The `/` word that starts the text, when the caret is in it; otherwise null. */
export function slashToken(text: string, caret: number): SlashToken | null {
  if (text[0] !== "/") return null;
  const end = text.search(/\s|$/);
  if (caret > end) return null;
  return { end, query: text.slice(1, end) };
}

/** An entry of the menu: a command's or a skill's name and what it does. */
export type SlashEntry = { name: string; description: string };

/** The entries whose name or description holds the query, ignoring case; names that start with it first. */
export function matchEntries<T extends SlashEntry>(
  entries: T[],
  query: string,
): T[] {
  const needle = query.toLowerCase();
  if (!needle) return entries;
  const first: T[] = [];
  const rest: T[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(needle)) first.push(entry);
    else if (
      entry.name.includes(needle) ||
      entry.description.toLowerCase().includes(needle)
    )
      rest.push(entry);
  }
  return [...first, ...rest];
}

/** The text with `/name ` in the token's place, and the caret after it. */
export function insertSkill(
  text: string,
  token: SlashToken,
  name: string,
): { text: string; caret: number } {
  const inserted = `/${name} `;
  const after = text.slice(token.end).replace(/^ /, "");
  return { text: inserted + after, caret: inserted.length };
}

/** The text without the token and the space after it, as a command leaves it. */
export function removeToken(text: string, token: SlashToken): string {
  return text.slice(token.end).replace(/^ /, "");
}

/** The `/` command that sends the rest of the message as the start of a thread. */
export const THREAD_COMMAND = "thread";

/**
 * The message after a leading `/thread` and the one space or line break after it, kept exactly
 * as written, or null when it does not start so; `/thread ` before a message gives it back whole.
 */
export function threadMessage(text: string): string | null {
  const match = /^\/thread(?:\s|$)/.exec(text);
  return match ? text.slice(match[0].length) : null;
}
