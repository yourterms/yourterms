import { type PDFDocumentProxy, TextLayer } from "pdfjs-dist";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Spinner } from "../icons.tsx";
import { t } from "../messages.ts";
import { useStable } from "../useStable.ts";
import {
  clearFindMarks,
  FindBar,
  FindButton,
  findRanges,
  markRanges,
  matchOffsets,
  type PreviewProps,
  StateMessage,
  step,
  Toolbar,
  ToolbarDivider,
  useFind,
  useFocusOnShow,
  useGroundClick,
  useWheelZoom,
  ZoomControl,
  zoomKey,
} from "./parts.tsx";
import { openPdf, type PdfProblem } from "./pdf.ts";
import "./viewer.css";

// A PDF as Slack's PDF viewer shows one: pages one under another on the sunk ground, fitted to
// the width (at most 100 %, so an A4 page shows at its size), drawn as they come near the view with
// PDF.js's text layer over each, so the text can be selected, found and read aloud; page thumbnails
// on the left where the viewer is wide enough; zoom with + − 0, Ctrl and the wheel, or the zoom
// control; Find (Ctrl+F) with Enter and Shift+Enter between matches. A click on the grey between
// pages closes the viewer.

const ZOOMS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
/** The pages shown of a longer PDF, saying so, as Slack's viewer stops at 150. */
const MAX_PAGES = 500;
/** The most pixels one page's drawing holds; a larger page is drawn at a lower resolution. */
const MAX_CANVAS_PIXELS = 16 * 1024 * 1024;
const GAP = 16;

type Size = { width: number; height: number };
type Match = { page: number; index: number };

export function PdfView(props: PreviewProps) {
  const { bytes, fallback } = props;
  const [doc, setDoc] = useState<PDFDocumentProxy | PdfProblem | null>(null);
  useEffect(() => {
    let current: PDFDocumentProxy | null = null;
    let gone = false;
    void openPdf(bytes).then((opened) => {
      if (typeof opened !== "string") current = opened;
      if (gone) void current?.loadingTask.destroy();
      else setDoc(opened);
    });
    return () => {
      gone = true;
      void current?.loadingTask.destroy();
    };
  }, [bytes]);
  if (doc === null)
    return (
      <div className="grid flex-1 place-items-center">
        <Spinner />
      </div>
    );
  if (typeof doc === "string")
    return (
      <StateMessage
        problem={doc === "invalid"}
        title={t(
          doc === "password" ? "viewer.pdfPassword" : "viewer.pdfInvalid",
        )}
      >
        {fallback}
      </StateMessage>
    );
  return <Pages {...props} doc={doc} />;
}

function Pages({
  doc,
  keys,
  onEscape,
  onGroundClick,
  fallback,
}: PreviewProps & { doc: PDFDocumentProxy }) {
  const scroller = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const pages = Math.min(doc.numPages, MAX_PAGES);
  const [sizes, setSizes] = useState<Size[] | null>(null);
  const [broken, setBroken] = useState(false);
  const [frameWidth, setFrameWidth] = useState(0);
  const [width, setWidth] = useState(0);
  const [zoom, setZoom] = useState<number | "fit">("fit");
  const [page, setPage] = useState(1);
  const [near, setNear] = useState<ReadonlySet<number>>(new Set());
  const {
    find,
    setFind,
    open: openFind,
    close: closeFind,
    onKey: findKey,
  } = useFind(onEscape);
  const [matches, setMatches] = useState<Match[]>([]);
  const pageText = useRef(new Map<number, string>());
  useFocusOnShow(scroller);

  // Each page's size at 100 %, read once.
  useEffect(() => {
    let gone = false;
    void Promise.all(
      Array.from({ length: pages }, (_, i) =>
        doc.getPage(i + 1).then((p) => {
          const { width, height } = p.getViewport({ scale: 1 });
          return { width, height };
        }),
      ),
    ).then(
      (all) => !gone && setSizes(all),
      () => !gone && setBroken(true),
    );
    return () => {
      gone = true;
    };
  }, [doc, pages]);

  useLayoutEffect(() => {
    const element = scroller.current;
    const outer = frame.current;
    if (!element || !outer) return;
    const measure = () => {
      setWidth(element.clientWidth);
      setFrameWidth(outer.clientWidth);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    observer.observe(outer);
    measure();
    return () => observer.disconnect();
  }, []);

  const widest = Math.max(1, ...(sizes ?? []).map((size) => size.width));
  const fit = Math.min(1, Math.max(0.25, (width - 2 * GAP - 8) / widest));
  const scale = zoom === "fit" ? fit : zoom;
  // Where each page starts, and where the last one ends.
  const offsets: number[] = [];
  let bottom = GAP;
  for (const size of sizes ?? []) {
    offsets.push(bottom);
    bottom += size.height * scale + GAP;
  }

  const goTo = useStable((number: number) => {
    const top = offsets[number - 1];
    if (top === undefined || !scroller.current) return;
    scroller.current.scrollTop = top - GAP;
  });

  // Which pages are near the view, to draw, and which one is current.
  const onScroll = () => {
    const element = scroller.current;
    if (!element || !sizes) return;
    const view = pagesInView(element, sizes, offsets, scale);
    setNear((was) =>
      was.size === view.near.size && [...view.near].every((n) => was.has(n))
        ? was
        : view.near,
    );
    setPage(view.current);
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: measures the pages in view again as their sizes, the zoom or the view's width change
  useEffect(onScroll, [sizes, scale, width]);

  // The point at the middle of the view stays there as the zoom changes.
  const zoomTo = (to: "in" | "out" | "reset") => {
    const next = to === "reset" ? "fit" : step(ZOOMS, scale, to === "in");
    const element = scroller.current;
    const ratio = element
      ? (element.scrollTop + element.clientHeight / 2) / element.scrollHeight
      : 0;
    setZoom(next);
    requestAnimationFrame(() => {
      if (element)
        element.scrollTop =
          ratio * element.scrollHeight - element.clientHeight / 2;
    });
  };
  useWheelZoom(scroller, (up) => zoomTo(up ? "in" : "out"));

  // Find reads each page's text as it first needs it; a slower search for an earlier query is
  // dropped.
  const query = find?.query ?? "";
  useEffect(() => {
    let gone = false;
    void (async () => {
      const found: Match[] = [];
      for (let n = 1; n <= pages && query !== ""; n++) {
        let text = pageText.current.get(n);
        if (text === undefined) {
          const content = await (await doc.getPage(n)).getTextContent();
          text = content.items
            .map((item) => ("str" in item ? item.str : ""))
            .join("");
          pageText.current.set(n, text);
        }
        const count = matchOffsets(text, query).length;
        for (let index = 0; index < count; index++)
          found.push({ page: n, index });
      }
      if (!gone) setMatches(found);
    })();
    return () => {
      gone = true;
    };
  }, [query, doc, pages]);
  const current = find ? matches[find.current] : undefined;
  // Each match chosen, also a new query's first one at the page and place of the one before, is
  // centred by its page once that page is drawn (`PdfPage`); a page not drawn is gone to first, so
  // it draws, and one drawn is left to centre it, as going to its top would move the match away.
  const drawn = useRef(near);
  drawn.current = near;
  useEffect(() => {
    if (current && !drawn.current.has(current.page)) goTo(current.page);
  }, [current, goTo]);

  keys.current = (event) => {
    if (findKey(event)) return true;
    const to = zoomKey(event);
    if (to) zoomTo(to);
    return to !== null;
  };

  const ground = useGroundClick(
    onGroundClick,
    (target) => target === scroller.current || "ground" in target.dataset,
  );
  // Decided on the body's width, which the strip does not change, so it never flickers.
  const thumbnails = pages > 1 && frameWidth >= 720;
  if (broken)
    return (
      <StateMessage problem title={t("viewer.pdfInvalid")}>
        {fallback}
      </StateMessage>
    );
  return (
    <div ref={frame} className="relative flex min-h-0 flex-1">
      {thumbnails && sizes && (
        <Thumbnails doc={doc} sizes={sizes} page={page} onPick={goTo} />
      )}
      <div className="relative min-w-0 flex-1">
        <div
          ref={scroller}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the pages scroll by keyboard, as a document does
          tabIndex={0}
          role="document"
          aria-label={t("viewer.pages")}
          onScroll={onScroll}
          {...ground}
          className="h-full overflow-auto focus-visible:-outline-offset-2"
        >
          <div
            data-ground=""
            className="relative mx-auto"
            style={{ width: widest * scale + 2 * GAP, height: bottom + 64 }}
          >
            {sizes?.map((size, i) => (
              <PdfPage
                // biome-ignore lint/suspicious/noArrayIndexKey: page `i + 1` of the document is always the same page
                key={i}
                doc={doc}
                number={i + 1}
                size={size}
                scale={scale}
                top={offsets[i] ?? 0}
                left={GAP + ((widest - size.width) * scale) / 2}
                drawn={near.has(i + 1)}
                find={find && { query: find.query, current }}
              />
            ))}
            {doc.numPages > pages && (
              <p
                className="absolute inset-x-0 text-center text-fg-2 text-small"
                style={{ top: bottom }}
              >
                {t("viewer.pdfFirstPages", { pages, total: doc.numPages })}
              </p>
            )}
          </div>
        </div>
        {find && (
          <FindBar
            find={find}
            count={matches.length}
            onChange={(next) => {
              if (next.query !== find.query) clearFindMarks();
              setFind(next);
            }}
            onClose={closeFind}
          />
        )}
        <Toolbar>
          <ZoomControl percent={scale} onZoom={zoomTo} />
          <ToolbarDivider />
          <FindButton onOpen={openFind} />
        </Toolbar>
      </div>
    </div>
  );
}

function PdfPage({
  doc,
  number,
  size,
  scale,
  top,
  left,
  drawn,
  find,
}: {
  doc: PDFDocumentProxy;
  number: number;
  size: Size;
  scale: number;
  top: number;
  left: number;
  drawn: boolean;
  find: { query: string; current: Match | undefined } | null;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const text = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);

  // Drawn while near the view; once far, its drawing and text are let go of.
  useEffect(() => {
    const element = canvas.current;
    const layer = text.current;
    if (!drawn || !element || !layer) return;
    let cancelled = false;
    let cancel = () => {};
    void doc
      .getPage(number)
      .then(async (page) => {
        if (cancelled) return;
        const viewport = page.getViewport({ scale });
        const ratio = Math.min(
          window.devicePixelRatio || 1,
          Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height)),
        );
        element.width = Math.floor(viewport.width * ratio);
        element.height = Math.floor(viewport.height * ratio);
        const task = page.render({
          canvas: element,
          viewport,
          transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0],
        });
        layer.replaceChildren();
        layer.style.setProperty("--total-scale-factor", String(scale));
        const textLayer = new TextLayer({
          textContentSource: page.streamTextContent(),
          container: layer,
          viewport,
        });
        cancel = () => {
          task.cancel();
          textLayer.cancel();
        };
        await Promise.all([task.promise, textLayer.render()]);
        if (!cancelled) setReady(true);
      })
      .catch((error: Error) => {
        if (!cancelled && error.name !== "RenderingCancelledException")
          setFailed(true);
      });
    return () => {
      cancelled = true;
      cancel();
      setReady(false);
      element.width = 0;
      element.height = 0;
      layer.replaceChildren();
    };
  }, [doc, number, scale, drawn]);

  // Find's marks on this page, once its text layer is there, beside the other pages' marks.
  // biome-ignore lint/correctness/useExhaustiveDependencies: marks again as the query or the current match changes, not as `find` is made anew each render
  useEffect(() => {
    const layer = text.current;
    if (!ready || !layer || !find || find.query === "") return;
    const ranges = findRanges(layer, find.query);
    const others = CSS.highlights.get("viewer-find") as Set<Range> | undefined;
    markRanges("viewer-find", [
      ...[...(others ?? [])].filter((r) => !layer.contains(r.startContainer)),
      ...ranges,
    ]);
    if (find.current?.page !== number) return;
    const range = ranges[find.current.index];
    markRanges("viewer-find-current", range ? [range] : []);
    range?.startContainer.parentElement?.scrollIntoView({ block: "center" });
  }, [ready, find?.query, find?.current, number]);

  return (
    // A group, not an image, so its text layer is read aloud; the drawing is not.
    // biome-ignore lint/a11y/useSemanticElements: a page of a document, which a fieldset is not
    <div
      data-page={number}
      aria-label={t("viewer.page", { page: number })}
      role="group"
      className="absolute bg-[#fff] shadow-[0_1px_3px_rgb(0_0_0/0.18)]"
      style={{
        top,
        left,
        width: size.width * scale,
        height: size.height * scale,
      }}
    >
      <canvas ref={canvas} className="absolute inset-0 size-full" />
      <div ref={text} className="textLayer" />
      {failed && (
        <p className="absolute inset-x-0 top-1/3 text-center text-[#63635c] text-ui">
          {t("viewer.pageFailed")}
        </p>
      )}
    </div>
  );
}

// The pages as thumbnails at the left, the current one ringed; a click or the arrow keys go to a
// page.
function Thumbnails({
  doc,
  sizes,
  page,
  onPick,
}: {
  doc: PDFDocumentProxy;
  sizes: Size[];
  page: number;
  onPick: (page: number) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current
      ?.querySelector(`[data-thumb="${page}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [page]);
  return (
    <div
      ref={list}
      role="listbox"
      aria-label={t("viewer.thumbnails")}
      aria-activedescendant={`thumb-${page}`}
      tabIndex={0}
      onKeyDown={(event) => {
        const next =
          event.key === "ArrowDown" || event.key === "ArrowRight"
            ? page + 1
            : event.key === "ArrowUp" || event.key === "ArrowLeft"
              ? page - 1
              : null;
        if (next === null || next < 1 || next > sizes.length) return;
        event.preventDefault();
        onPick(next);
      }}
      className="flex w-36 flex-none flex-col items-center gap-4 overflow-y-auto border-line border-e bg-card py-4 focus-visible:-outline-offset-2"
    >
      {sizes.map((size, i) => (
        <Thumbnail
          // biome-ignore lint/suspicious/noArrayIndexKey: page `i + 1` of the document is always the same page
          key={i}
          doc={doc}
          number={i + 1}
          size={size}
          current={page === i + 1}
          onPick={onPick}
        />
      ))}
    </div>
  );
}

function Thumbnail({
  doc,
  number,
  size,
  current,
  onPick,
}: {
  doc: PDFDocumentProxy;
  number: number;
  size: Size;
  current: boolean;
  onPick: (page: number) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  // At most 96 px wide and 128 px high, whatever the page's shape.
  const scale = Math.min(96 / size.width, 128 / size.height);
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    let task: { cancel: () => void } | null = null;
    // Drawn while in view, at twice its size for sharp screens; out of it, let go of.
    const release = () => {
      task?.cancel();
      task = null;
      element.width = 0;
      element.height = 0;
    };
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return release();
        if (task) return;
        const drawing = { cancel: () => {} };
        task = drawing;
        void doc
          .getPage(number)
          .then((page) => {
            if (task !== drawing) return;
            const viewport = page.getViewport({ scale: scale * 2 });
            element.width = viewport.width;
            element.height = viewport.height;
            const render = page.render({ canvas: element, viewport });
            drawing.cancel = () => render.cancel();
            return render.promise;
          })
          .catch(() => {});
      },
      { rootMargin: "400px 0px" },
    );
    observer.observe(element);
    return () => {
      observer.disconnect();
      release();
    };
  }, [doc, number, scale]);
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the listbox moves by keyboard
    <div
      id={`thumb-${number}`}
      data-thumb={number}
      role="option"
      tabIndex={-1}
      aria-selected={current}
      aria-label={t("viewer.page", { page: number })}
      onClick={() => onPick(number)}
      className="group grid justify-items-center gap-1.5 text-fg-2 text-small"
    >
      <canvas
        ref={canvas}
        className={`rounded-xs bg-[#fff] shadow-[0_1px_2px_rgb(0_0_0/0.2)] outline-2 outline-offset-3 transition-[outline-color] duration-100 ${current ? "outline-fg" : "outline-transparent group-hover:outline-line-strong"}`}
        style={{ width: size.width * scale, height: size.height * scale }}
      />
      <span className={current ? "font-semibold text-fg" : ""}>{number}</span>
    </div>
  );
}

/** The pages within 800 px of the view, to draw, and the one at its middle, the current one. */
function pagesInView(
  element: HTMLElement,
  sizes: Size[],
  offsets: number[],
  scale: number,
): { near: Set<number>; current: number } {
  const top = element.scrollTop;
  const bottom = top + element.clientHeight;
  const near = new Set<number>();
  let current = 1;
  sizes.forEach((size, i) => {
    const start = offsets[i] ?? 0;
    const end = start + size.height * scale;
    if (end > top - 800 && start < bottom + 800) near.add(i + 1);
    if (start <= top + element.clientHeight / 2) current = i + 1;
  });
  // Scrolled to the end, the last page is the current one, however short.
  const atEnd = bottom >= element.scrollHeight - 2;
  return { near, current: atEnd ? sizes.length : current };
}
