// A reply as plain text for a line in a list, as Slack, Grok Bot and Claude show a message's text
// without its formatting: tokenised by marked as the app's `chat/Markdown.tsx` does, each token's
// text kept and its marks dropped, from the whole Markdown. The runner flattens a thread's last
// message and an Activity row with it before cutting them (`lastMessage` in its store.ts); the app,
// a posted result's line and the parent a reply names.
import { lexer, type Token, type Tokens } from "marked";

/**
 * The text of `markdown` on one line: headings, emphasis, strikethrough and links without their
 * marks (a link keeps its text), inline code without backticks, a code block as its first line,
 * list items and a table's cells apart by spaces, an image as its description, raw HTML as its
 * text; runs of white space as one space.
 */
export function plainText(markdown: string): string {
  return blocks(lexer(markdown)).replace(/\s+/g, " ").trim();
}

/** Blocks, such as paragraphs and list items, apart by a space. */
function blocks(tokens: Token[] | undefined): string {
  return (tokens ?? []).map(tokenText).join(" ");
}

/** The pieces of one line, such as emphasis inside a sentence, run together. */
function inline(tokens: Token[] | undefined): string {
  return (tokens ?? []).map(tokenText).join("");
}

function tokenText(token: Token): string {
  const generic = token as Tokens.Generic;
  switch (generic.type) {
    case "space":
    case "def":
    case "hr":
    case "br":
    case "checkbox":
      return " ";
    case "code":
      return (token as Tokens.Code).text.split("\n")[0] ?? "";
    case "html":
      return (token as Tokens.HTML).text.replace(/<[^>]*>/g, " ");
    case "blockquote":
      return blocks(generic.tokens);
    case "list":
      return (token as Tokens.List).items
        .map((item) => blocks(item.tokens))
        .join(" ");
    case "table": {
      const { header, rows } = token as Tokens.Table;
      return [header, ...rows]
        .flat()
        .map((cell) => inline(cell.tokens))
        .join(" ");
    }
    case "image":
    case "codespan":
    case "escape":
      return generic.text ?? "";
    default:
      return generic.tokens ? inline(generic.tokens) : (generic.text ?? "");
  }
}
