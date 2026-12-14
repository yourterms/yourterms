// How much of a tool's output the runner keeps, as it streams in and once it ended, in a module of
// its own so tools.ts and the modules it imports can all use it.

/**
 * The most of a tool's output that streams into its item while it runs: its first this many
 * characters, which fit one `thread/delta` (16 Ki characters).
 */
const OUTPUT_END = 16 * 1024;

/**
 * The most of each end of a tool's output the runner keeps, so a verbose command cannot fill the
 * host's memory: an output kept whole is at most twice this, about 9 MB of UTF-8 at most, within
 * the 10 MiB a file can have.
 */
export const OUTPUT_KEPT = 1_500_000;

/**
 * A text as it streams in, kept as its first and last `end` characters, with a line between that
 * says how many were left out. `push` returns the part of its text that went into the start.
 */
export function ends(end = OUTPUT_END) {
  let head = "";
  // The text after the head, in chunks, joined and cut back to `end` once it holds twice that, so
  // a long stream costs time in proportion to its length.
  let rest: string[] = [];
  let restLength = 0;
  let length = 0;
  const tailOf = () => rest.join("").slice(-end);
  return {
    push(text: string): string {
      length += text.length;
      const start = text.slice(0, end - head.length);
      head += start;
      const after = text.slice(start.length);
      if (after !== "") {
        rest.push(after);
        restLength += after.length;
        if (restLength > 2 * end) {
          rest = [tailOf()];
          restLength = end;
        }
      }
      return start;
    },
    /** Whether part of the text was left out. */
    cut(): boolean {
      return length > head.length + tailOf().length;
    },
    text(): string {
      const tail = tailOf();
      const left = length - head.length - tail.length;
      return left > 0
        ? `${head}\n\n[… ${left} characters left out …]\n\n${tail}`
        : head + tail;
    },
  };
}

/** A whole text cut as `ends` cuts a stream. */
export function cut(text: string, end = OUTPUT_END): string {
  const kept = ends(end);
  kept.push(text);
  return kept.text();
}
