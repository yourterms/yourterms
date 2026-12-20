import { lexer, type Token, type Tokens } from "marked";
import { memo, type ReactNode } from "react";
import { t } from "../messages.ts";
import { CopyButton } from "./CopyButton.tsx";

// Assistant text is Markdown written by a model, so it is untrusted: marked only splits it into
// tokens, and each token becomes a React element, never HTML. Raw HTML shows as text, images as
// their description, and only http and https links are links; any other link is its text.
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return <MarkdownTokens tokens={lexer(text)} />;
});

/** Markdown lexed already, as a reply's blocks are (`ReplyMarkdown` in Turn.tsx). */
export const MarkdownTokens = memo(function MarkdownTokens({
  tokens,
}: {
  tokens: Token[];
}) {
  return (
    <div className="message-text grid select-text gap-2 [overflow-wrap:anywhere]">
      {blocks(tokens)}
    </div>
  );
});

function blocks(tokens: Token[]): ReactNode[] {
  return tokens.map((token, index) => block(token as Tokens.Generic, index));
}

function block(token: Tokens.Generic, key: number): ReactNode {
  switch (token.type) {
    case "space":
    case "def":
      return null;
    case "heading":
      return heading(token as Tokens.Heading, key);
    case "paragraph":
      return <p key={key}>{inline((token as Tokens.Paragraph).tokens)}</p>;
    case "text":
      return <p key={key}>{inlineOf(token as Tokens.Text)}</p>;
    case "code":
      return <CodeBlock key={key} {...(token as Tokens.Code)} />;
    case "blockquote":
      return (
        <blockquote
          key={key}
          className="grid gap-2 border-line-strong border-s-2 ps-3 text-fg-2"
        >
          {blocks((token as Tokens.Blockquote).tokens)}
        </blockquote>
      );
    case "list":
      return list(token as Tokens.List, key);
    case "table":
      return table(token as Tokens.Table, key);
    case "hr":
      return <hr key={key} className="border-line" />;
    default:
      return (
        <p key={key} className="whitespace-pre-wrap">
          {token.raw}
        </p>
      );
  }
}

const headingSize = ["text-h1", "text-h2", "text-h3"];

function heading(token: Tokens.Heading, key: number): ReactNode {
  const Tag = `h${Math.min(token.depth, 6)}` as "h1";
  return (
    <Tag
      key={key}
      className={`mt-1 font-semibold ${headingSize[token.depth - 1] ?? "text-body"}`}
    >
      {inline(token.tokens)}
    </Tag>
  );
}

function list(token: Tokens.List, key: number): ReactNode {
  const items = token.items.map((item, index) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: a parsed item's place is its identity; Markdown gives it no other
    <li key={index}>
      {item.loose ? (
        <div className="grid gap-2">{blocks(item.tokens)}</div>
      ) : (
        item.tokens.map((child, i) =>
          child.type === "text" || child.type === "checkbox"
            ? inlineToken(child, i)
            : block(child as Tokens.Generic, i),
        )
      )}
    </li>
  ));
  return token.ordered ? (
    <ol
      key={key}
      start={token.start === "" ? undefined : token.start}
      className="grid list-decimal ps-6 marker:font-semibold marker:text-fg-2"
    >
      {items}
    </ol>
  ) : (
    <ul key={key} className="grid list-disc ps-5">
      {items}
    </ul>
  );
}

function table(token: Tokens.Table, key: number): ReactNode {
  const align = (index: number) => token.align[index] ?? undefined;
  return (
    <div key={key} className="my-1 overflow-x-auto">
      <table className="border-collapse text-body tabular-nums [overflow-wrap:normal] @max-[441px]:text-ui">
        <thead>
          <tr className="border-line border-b">
            {token.header.map((cell, index) => (
              <th
                // biome-ignore lint/suspicious/noArrayIndexKey: a parsed cell's place is its identity; Markdown gives it no other
                key={index}
                style={{ textAlign: align(index) }}
                className="h-8 py-1 pe-6 text-start align-baseline font-semibold text-fg-2 text-small last:pe-0 @max-[641px]:pe-3"
              >
                {inline(cell.tokens)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {token.rows.map((row, rowIndex) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a parsed row's place is its identity; Markdown gives it no other
            <tr key={rowIndex} className="border-line border-b last:border-b-0">
              {row.map((cell, index) => (
                <td
                  // biome-ignore lint/suspicious/noArrayIndexKey: a parsed cell's place is its identity; Markdown gives it no other
                  key={index}
                  style={{ textAlign: align(index) }}
                  className="h-8 py-1 pe-6 align-baseline last:pe-0 @max-[641px]:pe-3"
                >
                  {inline(cell.tokens)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CodeBlock({ text, lang }: Tokens.Code) {
  const language = lang?.split(/\s/)[0];
  return (
    <div className="min-w-0 overflow-hidden rounded-xl border border-line-strong bg-sunk">
      <div className="flex h-8 select-none items-center justify-between ps-3 pe-1 text-fg-2 text-small">
        <span className="font-mono">{language}</span>
        {/* Its tooltip goes left, into the header, off the code's first line. */}
        <CopyButton label={t("chat.copyCode")} text={text} side="left" />
      </div>
      <pre className="overflow-x-auto px-3 pb-3 font-mono text-ui leading-relaxed">
        <code>{text}</code>
      </pre>
    </div>
  );
}

function inline(tokens: Token[] | undefined): ReactNode[] {
  return (tokens ?? []).map((token, index) => inlineToken(token, index));
}

function inlineOf(token: Tokens.Text): ReactNode {
  return token.tokens ? inline(token.tokens) : token.text;
}

function inlineToken(token: Token, key: number): ReactNode {
  const generic = token as Tokens.Generic;
  switch (generic.type) {
    case "text":
      return <span key={key}>{inlineOf(token as Tokens.Text)}</span>;
    case "escape":
    case "html":
      return (token as Tokens.Escape).text;
    case "strong":
      return (
        <strong key={key} className="font-semibold">
          {inline(generic.tokens)}
        </strong>
      );
    case "em":
      return <em key={key}>{inline(generic.tokens)}</em>;
    case "del":
      return <del key={key}>{inline(generic.tokens)}</del>;
    case "codespan":
      return (
        <code
          key={key}
          className="rounded border border-line bg-sunk px-1 font-mono text-[0.9em]"
        >
          {(token as Tokens.Codespan).text}
        </code>
      );
    case "br":
      return <br key={key} />;
    case "link":
      return link(token as Tokens.Link, key);
    case "image":
      return (token as Tokens.Image).text;
    case "checkbox":
      return (
        <input
          key={key}
          type="checkbox"
          checked={(token as Tokens.Checkbox).checked}
          disabled
          className="me-2 align-middle"
        />
      );
    default:
      return generic.raw;
  }
}

function link(token: Tokens.Link, key: number): ReactNode {
  if (!/^https?:\/\//i.test(token.href))
    return <span key={key}>{inline(token.tokens)}</span>;
  return (
    <a
      key={key}
      href={token.href}
      target="_blank"
      rel="noreferrer"
      className="font-medium text-cue underline underline-offset-3 hover:decoration-2"
    >
      {inline(token.tokens)}
    </a>
  );
}
