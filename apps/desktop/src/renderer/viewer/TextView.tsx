import { useEffect, useMemo, useRef, useState } from "react";
import { CopyButton } from "../chat/CopyButton.tsx";
import { Markdown } from "../chat/Markdown.tsx";
import { t } from "../messages.ts";
import { decodeText } from "./kinds.ts";
import {
  FindBar,
  FindButton,
  findRanges,
  markRanges,
  type PreviewProps,
  Toolbar,
  ToolbarDivider,
  useFind,
  useFocusOnShow,
} from "./parts.tsx";
import "./viewer.css";

// Text as it was written, in the mono face, its lines wrapped: plain text, code, logs and XML (CODA
// statements, CAMT.053, XBRL); HTML and SVG as their source, never rendered. Markdown is rendered
// only, as Slack shows it, with the chat's safe renderer (raw HTML stays text, only http and https
// links are links), with Copy text, which copies it as written. Find (Ctrl+F) marks the words where
// they show. A text longer than the limit shows its start and says so.

/** The most characters shown, so a long log stays quick to show and to search. */
const SHOWN = 1_000_000;

export function TextView({
  name,
  bytes,
  markdown,
  keys,
  onEscape,
}: PreviewProps & { markdown: boolean }) {
  const text = useMemo(() => decodeText(bytes), [bytes]);
  const shown = text.length > SHOWN ? text.slice(0, SHOWN) : text;
  // Markdown would read the closing --- as a heading underline, joining the fields on one line.
  const header =
    name === "SKILL.md"
      ? /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(shown)?.[0]
      : undefined;
  const body = useRef<HTMLDivElement>(null);
  const {
    find,
    setFind,
    open: openFind,
    close: closeFind,
    onKey,
  } = useFind(onEscape);
  const [ranges, setRanges] = useState<Range[]>([]);
  useFocusOnShow(body);

  // The matches, marked as the query changes; the current one marked apart and brought into view.
  const query = find?.query ?? "";
  useEffect(() => {
    const found = body.current ? findRanges(body.current, query) : [];
    markRanges("viewer-find", found);
    setRanges(found);
  }, [query]);
  const current = find ? ranges[find.current] : undefined;
  useEffect(() => {
    markRanges("viewer-find-current", current ? [current] : []);
    const element = body.current;
    if (!current || !element) return;
    // Into the middle of the view when it is out of it.
    const { top } = current.getBoundingClientRect();
    const view = element.getBoundingClientRect();
    if (top < view.top + 40 || top > view.bottom - 80)
      element.scrollTop += top - view.top - element.clientHeight / 2;
  }, [current]);

  keys.current = onKey;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={body}
        role="document"
        aria-label={t("viewer.text")}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the text scrolls by keyboard, as a document does
        tabIndex={0}
        className="min-h-0 flex-1 overflow-auto bg-card focus-visible:-outline-offset-2"
      >
        {/* Room under the text for the toolbar. */}
        <div className="reading-column pt-6 pb-24 [--column-pad:24px] max-[640px]:[--column-pad:16px] max-[440px]:[--column-pad:12px]">
          {markdown ? (
            <div className="select-text text-prose">
              {header && (
                <pre className="mb-4 whitespace-pre-wrap border-line border-b pb-3 font-mono text-fg-2 text-ui [overflow-wrap:anywhere]">
                  {header}
                </pre>
              )}
              <Markdown text={header ? shown.slice(header.length) : shown} />
            </div>
          ) : (
            <pre className="select-text whitespace-pre-wrap font-mono text-ui [overflow-wrap:anywhere]">
              {shown}
            </pre>
          )}
          {shown !== text && (
            <p className="pt-6 text-center text-fg-2 text-small">
              {t("viewer.textCut")}
            </p>
          )}
        </div>
      </div>
      {find && (
        <FindBar
          find={find}
          count={ranges.length}
          onChange={setFind}
          onClose={closeFind}
        />
      )}
      <Toolbar>
        <FindButton onOpen={openFind} />
        {markdown && (
          <>
            <ToolbarDivider />
            <CopyButton label={t("viewer.copyText")} text={text} toolbar />
          </>
        )}
      </Toolbar>
    </div>
  );
}
