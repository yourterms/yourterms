import {
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

// A streamed reply is revealed at an even pace, as whole words, about half a second behind the
// model, each step fading in briefly, as Claude's desktop app paces it: the network delivers
// bursts, and shown as they come the text jumps by several lines and waits. A slow stream is never held back: a short backlog
// shows a word a frame, and a pause shows what has come. What a reply already holds when it first
// shows, a backlog too long to pace, and the rest once its text is complete show at once; with
// reduced motion nothing is paced or faded.

/** How far behind the model the reveal aims to run. */
const LAG_MS = 550;
/** The shortest and longest wait between two steps. */
const MIN_STEP_MS = 25;
const MAX_STEP_MS = 150;
/** A backlog this short catches up at the shortest wait, so a short reply never lags. */
const SHORT_CHARS = 60;
/** After this long without new text, all of it shows, the word being written too. */
const PAUSE_MS = 250;
/** A backlog longer than this shows at once, as after a long pause. */
const JUMP_CHARS = 1500;
/**
 * How long a step takes to fade in, in the stages `fadeStages` names, from nearly readable: a
 * stronger fade got in the way of reading the newest words.
 */
const FADE_MS = 200;
const fadeStages = Array.from({ length: 4 }, (_, n) => `reveal-${n + 1}`);

// Word boundaries in every script, also those written without spaces, such as Chinese or Japanese.
const words = new Intl.Segmenter(undefined, { granularity: "word" });

/**
 * How much of `text` shows once `elapsed` ms have passed since `shown` characters were revealed,
 * `idle` ms after the text last grew: the next whole words once their time is due, more of them a
 * step the larger the backlog, so the reveal keeps about `LAG_MS` behind however fast text comes.
 * The last word may still be being written, so it waits for the text after it or a pause.
 */
export function nextReveal(
  text: string,
  shown: number,
  elapsed: number,
  idle: number,
): number {
  const backlog = text.length - shown;
  if (backlog <= 0 || backlog > JUMP_CHARS || idle >= PAUSE_MS)
    return text.length;
  const at = shown + Math.ceil((backlog * MIN_STEP_MS) / LAG_MS);
  let end = shown;
  for (const { index, segment } of words.segment(text.slice(shown))) {
    const after = shown + index + segment.length;
    if (after === text.length) break;
    end = after;
    if (end >= at) break;
  }
  if (end <= shown) return shown;
  const wait =
    backlog <= SHORT_CHARS
      ? MIN_STEP_MS
      : Math.min(
          MAX_STEP_MS,
          Math.max(MIN_STEP_MS, (LAG_MS * (end - shown)) / backlog),
        );
  return elapsed >= wait ? end : shown;
}

const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * The part of a reply's `text` to show: paced while `live` (its text still being written), all of
 * it otherwise. It runs frames only while text waits to show.
 */
export function usePacedText(text: string, live: boolean): string {
  const [shown, setShown] = useState(text.length);
  const paced = live && !still();
  const state = useRef({ text, shown, paced, grew: 0, frame: 0 });
  if (state.current.text !== text) state.current.grew = performance.now();
  state.current.text = text;
  state.current.shown = shown;
  state.current.paced = paced;
  // biome-ignore lint/correctness/useExhaustiveDependencies: paces again as the text grows; each frame reads it from `state`
  useEffect(() => {
    const now = state.current;
    if (!paced || now.frame || now.shown >= now.text.length) return;
    let since = performance.now();
    const step = (time: number) => {
      const next = nextReveal(
        now.text,
        now.shown,
        time - since,
        time - now.grew,
      );
      if (next !== now.shown) {
        since = time;
        now.shown = next;
        setShown(next);
      }
      now.frame =
        now.paced && now.shown < now.text.length
          ? requestAnimationFrame(step)
          : 0;
    };
    now.frame = requestAnimationFrame(step);
  }, [paced, text]);
  useEffect(
    () => () => {
      cancelAnimationFrame(state.current.frame);
      state.current.frame = 0;
    },
    [],
  );
  return paced ? text.slice(0, shown) : text;
}

/**
 * Fades in the text each step of a paced reply adds to `box`, through the window's highlights
 * (`reveal-1` to `reveal-4` in theme.css), so the rendered elements stay as React made them. A step
 * is the characters its render added to the box's text (`shown` changes with each), read from the
 * block that was last on, so the settled blocks before it are never read, and counted back from the
 * box's end, so Markdown's marks and the lines it holds back never fade text that already shows. A step's fade starts in the render that shows it, so its text never shows whole first.
 * Frames run only while a step fades, and stop once the text is complete.
 */
export function useRevealFade(
  box: RefObject<HTMLElement | null>,
  shown: number,
  live: boolean,
) {
  // The recent steps, newest last: how many characters each added and when it showed.
  const steps = useRef<{ size: number; at: number }[]>([]);
  // The box's last block when last rendered, and its text's length then.
  const last = useRef<{ block: Element | null; length: number } | null>(null);
  const frame = useRef(0);
  const mine = useRef<Range[]>([]);
  const stop = () => {
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    clear(mine.current);
    mine.current = [];
    steps.current = [];
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs after each render that shows more text (`shown`); `stop` reads only refs
  useLayoutEffect(() => {
    // What the render added: the text from the block that was last on, less what it held then. The
    // blocks before it are settled, rendered once, and not read.
    const element = box.current;
    const was = last.current;
    const from = was?.block?.parentElement === element ? was?.block : null;
    let length = 0;
    for (let at = from; at; at = at.nextElementSibling)
      length += at.textContent?.length ?? 0;
    const size = from && was ? length - was.length : 0;
    const end = element?.lastElementChild ?? null;
    last.current = { block: end, length: end?.textContent?.length ?? 0 };
    // A text that is complete stops fading, so no step lands on what it then shows at once.
    if (!live) return stop();
    if (still() || size <= 0) return;
    steps.current.push({ size, at: performance.now() });
    cancelAnimationFrame(frame.current);
    const step = (now: number) => {
      clear(mine.current);
      mine.current = [];
      steps.current = steps.current.filter(({ at }) => now - at < FADE_MS);
      const element = box.current;
      if (element && steps.current.length > 0) {
        const ranges = rangesFromEnd(
          element,
          steps.current.map(({ size }) => size),
        );
        steps.current.forEach(({ at }, index) => {
          const range = ranges[index];
          const name =
            fadeStages[Math.floor(((now - at) / FADE_MS) * fadeStages.length)];
          if (!range || !name) return;
          highlight(name).add(range);
          mine.current.push(range);
        });
      }
      frame.current =
        steps.current.length > 0 ? requestAnimationFrame(step) : 0;
    };
    // At once, so the new text is never painted whole before it fades in.
    step(performance.now());
  }, [box, shown, live]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: stops the frames as the box goes; `stop` reads only refs
  useEffect(() => stop, []);
}

function highlight(name: string): Highlight {
  let shared = CSS.highlights.get(name);
  if (!shared) {
    shared = new Highlight();
    CSS.highlights.set(name, shared);
  }
  return shared;
}

function clear(ranges: Range[]) {
  for (const name of fadeStages)
    for (const range of ranges) CSS.highlights.get(name)?.delete(range);
}

/**
 * The ranges of the last characters of `element`'s text, `sizes` long each in order, the last one
 * ending at the text's end: walked back from the end only as far as they reach.
 */
function rangesFromEnd(element: Element, sizes: number[]): (Range | null)[] {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const ranges: (Range | null)[] = sizes.map(() => null);
  let node = walker.lastChild() as Text | null;
  // Where the current step ends: in `node`, `end` characters from its start.
  let end = node?.length ?? 0;
  let ends: [Node, number] | null = node && [node, end];
  let index = sizes.length - 1;
  let need = sizes[index] ?? 0;
  while (node && ends && index >= 0) {
    if (need <= end) {
      const range = document.createRange();
      range.setStart(node, end - need);
      range.setEnd(...ends);
      ranges[index] = range;
      end -= need;
      ends = [node, end];
      index--;
      need = sizes[index] ?? 0;
    } else {
      need -= end;
      node = walker.previousNode() as Text | null;
      end = node?.length ?? 0;
    }
  }
  return ranges;
}
