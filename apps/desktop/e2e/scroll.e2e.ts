// Where the transcript's view goes: a send goes to the end once and the view, attached there,
// follows the reply, also in a chat shorter than the view and in the thread pane; a scroll up
// detaches it and nothing moves after that, until the member comes back down to the end or presses
// Jump to newest message; a message from another device shows at the end only while the view is
// attached; a selection in the reply survives its end, and the ended reply is read as one document.
// A change of width keeps the reader at the end, and Load earlier messages keeps the member's
// place, with only the rows near the view mounted. In a long chat, each place is held as rows in
// view change size later, until the view is moved.
import type { Locator, Page } from "@playwright/test";
import {
  agentRow,
  expect,
  firstAgent,
  type Profile,
  parts,
  sendFrom,
  test,
  threadFrom,
} from "./app.ts";

const heading = "Plan for the week";
const closing = "Closing words";
/**
 * A reply taller than the window: a heading, a reference link whose definition comes last, raw
 * HTML across a blank line, a paragraph per line, then a closing paragraph whose setext underline
 * makes it a heading as the reply streams.
 */
const reply = `# ${heading}\n\nSee [the docs][docs] for more.\n\n<pre>\nfirst\n\nsecond\n</pre>\n\n${Array.from(
  { length: 34 },
  (_, n) => `Line ${n + 1} of the plan, with a few words.`,
).join(
  "\n\n",
)}\n\n${closing} ${Array.from({ length: 40 }, () => "and more").join(" ")}.\n---\n\n[docs]: https://example.com`;

/** How far the transcript's content reaches below its view. */
const below = (transcript: Locator) =>
  transcript.evaluate(
    (element) =>
      element.scrollHeight - element.scrollTop - element.clientHeight,
  );

/** The transcript's scroll position once it has held for a few frames. */
function settled(transcript: Locator): Promise<number> {
  return transcript.evaluate(
    (element) =>
      new Promise<number>((resolve) => {
        let last = element.scrollTop;
        let held = 0;
        const step = () => {
          held = element.scrollTop === last ? held + 1 : 0;
          last = element.scrollTop;
          if (held === 5) resolve(last);
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
  );
}

/** A reply of 30 lines, each naming `name`, taller than the window. */
const tall = (name: string) =>
  Array.from(
    { length: 30 },
    (_, n) => `${name} line ${n + 1}, with a few words.`,
  ).join("\n\n");

/**
 * Presses `key` until the focused element's text has `text`, at most `most` times, each time
 * checking that focus stayed in the transcript; resolves the focused element's text at each press.
 */
async function pressUntil(
  window: Page,
  key: string,
  text: string,
  most: number,
): Promise<string[]> {
  const seen: string[] = [];
  for (let presses = 1; presses <= most; presses++) {
    const before = await window.evaluateHandle(() => document.activeElement);
    await window.keyboard.press(key);
    // A row not mounted yet takes focus a few frames later.
    await window.waitForFunction(
      (was) => document.activeElement !== was,
      before,
    );
    const focus = await window.evaluate(() => ({
      text: document.activeElement?.textContent ?? "",
      inside:
        document
          .querySelector('[aria-label="Conversation"]')
          ?.contains(document.activeElement) ?? false,
    }));
    expect(focus.inside).toBe(true);
    seen.push(focus.text);
    if (focus.text.includes(text)) return seen;
  }
  throw new Error(`${key} did not reach ${text}`);
}

/** Whether `seen` holds each of `texts`, in that order. */
const inOrder = (seen: string[], texts: string[]) =>
  texts.every((text, at) => {
    const found = seen.findIndex((each) => each.includes(text));
    const next = texts[at + 1];
    return (
      found !== -1 &&
      (next === undefined ||
        seen.findIndex((each) => each.includes(next)) > found)
    );
  });

/** Whether `locator` shows in the view of the transcript that holds it, now. */
async function inView(locator: Locator): Promise<boolean> {
  if ((await locator.count()) === 0) return false;
  return locator.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const view = element.closest("section")?.getBoundingClientRect();
    return view !== undefined && box.top < view.bottom && box.bottom > view.top;
  });
}

/**
 * Turns the wheel up by `deltaY` until `reached` holds: while the agent writes and the view is
 * attached, the first turn up only stops it, with turns less than 200 ms apart part of it.
 */
async function wheelUpUntil(
  window: Page,
  deltaY: number,
  reached: () => Promise<boolean>,
) {
  await expect
    .poll(async () => {
      await window.mouse.wheel(0, deltaY);
      return reached();
    })
    .toBe(true);
}

/** Sends `text` and waits for the reply that contains `answer`. */
async function exchange(window: Page, text: string, answer: string) {
  const { editor, transcript } = parts(window);
  await editor.fill(text);
  await editor.press("Enter");
  await expect(transcript).toContainText(answer);
}

/**
 * Watches, every frame from now, the screen top of each of `targets`; resolves a function that
 * stops and resolves how far any of them moved at most from where it was, and in how many frames
 * one moved. A target whose element is replaced counts as moved, as the old element leaves the
 * screen.
 */
async function watchStill(
  window: Page,
  targets: Locator[],
): Promise<() => Promise<{ moved: number; steps: number }>> {
  const elements = await Promise.all(
    targets.map((target) => target.elementHandle()),
  );
  await window.evaluate(
    (elements) =>
      new Promise<void>((started) => {
        const seen = window as unknown as {
          watched: { moved: number; steps: number; on: boolean };
        };
        const topsNow = () =>
          elements.map((element) =>
            element?.isConnected
              ? element.getBoundingClientRect().top
              : Number.POSITIVE_INFINITY,
          );
        // From the next frame painted on.
        let first: number[] | null = null;
        let last: number[] = [];
        seen.watched = { moved: 0, steps: 0, on: true };
        const step = () => {
          const tops = topsNow();
          const watched = seen.watched;
          if (first === null) {
            first = tops;
            started();
          } else if (
            tops.some((top, at) => Math.abs(top - (last[at] ?? 0)) > 0.5)
          )
            watched.steps++;
          const from = first;
          tops.forEach((top, at) => {
            watched.moved = Math.max(
              watched.moved,
              Math.abs(top - (from[at] ?? 0)),
            );
          });
          last = tops;
          if (watched.on) requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
    elements,
  );
  return () =>
    window.evaluate(() => {
      const seen = window as unknown as {
        watched: { moved: number; steps: number; on: boolean };
      };
      seen.watched.on = false;
      return { moved: seen.watched.moved, steps: seen.watched.steps };
    });
}

/** Resolves once `locator`'s text has stopped changing for a few frames. */
function steady(locator: Locator): Promise<void> {
  return locator.evaluate(
    (element) =>
      new Promise<void>((resolve) => {
        let last = element.textContent;
        let held = 0;
        const step = () => {
          held = element.textContent === last ? held + 1 : 0;
          last = element.textContent;
          if (held === 30) resolve();
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
  );
}

const jumpName = /jump to newest message/i;

// A send goes to the end once, in one frame, and the view, attached there, follows the reply; a
// turn of the wheel up detaches it and nothing moves after that, so a selection in the reply holds
// and survives its end; the send leaves no message looking pointed at; Jump to newest message
// attaches the view again, and it follows the rest of the reply.
test("a send attaches the view to the reply, a turn of the wheel up detaches it so nothing moves, and Jump to newest message attaches it again", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    { text: tall("Alpha") },
    { text: reply },
    { text: tall("Gamma") },
  );
  const window = await profile.launch({ host });
  await window.setViewportSize({ width: 1280, height: 700 });
  const { editor, transcript, stop } = parts(window);
  const jump = window.getByRole("button", { name: jumpName });
  const replyHeading = transcript.getByRole("heading", { name: heading });

  // An instant reply is followed to its end.
  await exchange(window, "First", "Alpha line 30");
  await expect(stop).toBeHidden();
  await expect.poll(() => below(transcript)).toBeLessThan(1);
  await expect(jump).toBeHidden();
  await settled(transcript);

  // The pointer rests on the first reply.
  const box = await transcript.boundingBox();
  if (box === null) throw new Error("no transcript");
  const pointer = { x: box.x + 120, y: box.y + box.height / 2 };
  await window.mouse.move(pointer.x, pointer.y);
  const underPointer = () =>
    window.evaluate(({ x, y }) => {
      const row = document.elementFromPoint(x, y)?.closest("[data-row]");
      return row
        ? getComputedStyle(row).backgroundColor !== "rgba(0, 0, 0, 0)"
        : null;
    }, pointer);
  const anyFilled = () =>
    transcript
      .getByRole("group")
      .evaluateAll((rows) =>
        rows.some(
          (row) =>
            row.matches("[data-row]:not(:focus-within)") &&
            getComputedStyle(row).backgroundColor !== "rgba(0, 0, 0, 0)",
        ),
      );

  // The words come in bursts, as from a real model, held until the send has landed. The send moves
  // the view once, in one frame.
  profile.model.msPerWord = 15;
  profile.model.bursts = true;
  profile.model.paused = true;
  const placed = await watchStill(window, [
    transcript.getByText("Alpha line 30,"),
  ]);
  await editor.fill("Plan my week");
  await editor.press("Enter");
  const sent = transcript.getByText("Plan my week", { exact: true });
  await expect(sent).toBeInViewport();
  await expect(
    transcript.getByText("Working…", { exact: true }),
  ).toBeInViewport();
  await settled(transcript);
  expect((await placed()).steps).toBe(1);

  // While only the placeholder says the agent is working, a turn of the wheel up scrolls as usual
  // without waiting for the app (a reported bug: it only stopped the view then), also after
  // a smaller window moved the view down to the end (the code review: that resize let the wheel
  // stop the view).
  await window.setViewportSize({ width: 1280, height: 600 });
  await settled(transcript);
  const atWorking = await transcript.evaluate((element) => element.scrollTop);
  const cancelable = window.evaluate(
    () =>
      new Promise<boolean>((resolve) =>
        addEventListener("wheel", (event) => resolve(event.cancelable), {
          once: true,
          passive: true,
        }),
      ),
  );
  await window.mouse.wheel(0, -300);
  expect(await cancelable).toBe(false);
  await settled(transcript);
  expect(
    atWorking - (await transcript.evaluate((element) => element.scrollTop)),
  ).toBeGreaterThan(100);
  // A window made taller that brings the detached view up to the end leaves it detached: the
  // reply's first words come below it and the button shows. From the keyboard, so the pointer
  // stays where it rests, the button attaches the view again.
  await window.setViewportSize({ width: 1280, height: 1150 });
  await settled(transcript);
  expect(await below(transcript)).toBeLessThan(1);
  profile.model.paused = false;
  await expect(jump).toBeVisible();
  await window.setViewportSize({ width: 1280, height: 800 });
  await jump.press("Enter");
  await expect(jump).toBeHidden();

  // Held partway, the view has followed the reply to its newest words.
  await expect(transcript).toContainText("Line 12 of the plan");
  profile.model.paused = true;
  await steady(transcript.locator("[data-turn]").last());
  await expect.poll(() => below(transcript)).toBeLessThan(1);
  await expect(sent).not.toBeInViewport();
  await expect(jump).toBeHidden();

  // While the agent writes, a turn of the wheel up only stops the view, a pixel up, so the words
  // being read stay where they are (a reported bug: a flick to stop carried them out of
  // view). End attaches it again from there (the code review: the pixel was taken for the app's
  // own, and End did not attach), and the next turn stops it again.
  // So also when the app stalls for a second as the words go on coming and the wheel turns: the
  // turn is taken after the stall, before the view follows what came during it.
  const atEnd = await transcript.evaluate((element) => element.scrollTop);
  profile.model.paused = false;
  const stall = window.evaluate(() => {
    const until = performance.now() + 1000;
    while (performance.now() < until);
  });
  await window.mouse.wheel(0, -300);
  await stall;
  profile.model.paused = true;
  await settled(transcript);
  expect(
    atEnd - (await transcript.evaluate((element) => element.scrollTop)),
  ).toBeLessThanOrEqual(1);
  await transcript.focus();
  await window.keyboard.press("End");
  await settled(transcript);
  profile.model.paused = false;
  await expect(transcript).toContainText("Line 22 of the plan");
  profile.model.paused = true;
  await steady(transcript.locator("[data-turn]").last());
  await expect.poll(() => below(transcript)).toBeLessThan(1);
  await expect(jump).toBeHidden();

  // The stop shows the button that says the agent is working below in that same frame, and
  // nothing moves as the reply streams on.
  const following = await transcript.evaluate((element) => element.scrollTop);
  // Watched from the first scroll event on, before the wheel turns.
  await transcript.evaluate((element) => {
    (window as unknown as { pill: Promise<boolean> }).pill = new Promise(
      (resolve) =>
        element.addEventListener(
          "scroll",
          () =>
            requestAnimationFrame(() =>
              resolve(
                document.querySelector(
                  'button[aria-label^="Assistant is working"]',
                ) !== null,
              ),
            ),
          { once: true },
        ),
    );
  });
  await window.mouse.wheel(0, -300);
  expect(
    await window.evaluate(
      () => (window as unknown as { pill: Promise<boolean> }).pill,
    ),
  ).toBe(true);
  await settled(transcript);
  const top = await transcript.evaluate((element) => element.scrollTop);
  expect(following - top).toBeLessThanOrEqual(1);
  const stopped = await watchStill(window, [replyHeading]);
  profile.model.paused = false;

  // A selection from the heading into the closing paragraph holds as that paragraph becomes a
  // heading and the link above it finds its definition at the reply's end.
  const closingText = transcript.getByText(new RegExp(`^${closing}`));
  await expect(closingText).toBeAttached();
  // Both ends found as the range is made, as either may be made anew as the reply streams.
  await transcript.evaluate(
    (root, { start, end }) => {
      const blocks = [...root.querySelectorAll("h1, h2, p")];
      const from = blocks.find((block) => block.textContent === start);
      const to = blocks.find((block) => block.textContent?.startsWith(end));
      const text =
        to && document.createTreeWalker(to, NodeFilter.SHOW_TEXT).nextNode();
      if (!from || !text) throw new Error("no ends");
      const range = document.createRange();
      range.setStart(from, 0);
      range.setEnd(text, end.length);
      getSelection()?.removeAllRanges();
      getSelection()?.addRange(range);
    },
    { start: heading, end: closing },
  );
  await expect(
    transcript.getByRole("heading", { name: new RegExp(`^${closing}`) }),
  ).toBeAttached();
  await expect(stop).toBeHidden();
  expect((await stopped()).moved).toBeLessThanOrEqual(1);
  expect(await transcript.evaluate((element) => element.scrollTop)).toBe(top);
  const selected = await window.evaluate(() => getSelection()?.toString());
  expect(selected?.startsWith(heading)).toBe(true);
  expect(selected?.endsWith(closing)).toBe(true);
  // The ended reply is read whole: the reference link resolves, and the raw HTML stays one block
  // across its blank line.
  await expect(
    transcript.getByRole("link", { name: "the docs" }),
  ).toBeAttached();
  await expect(transcript.getByText(/^<pre>/)).toContainText("</pre>");

  // The pointer never moved, the wheel aside: the send left no message pointed at, and the one that
  // slid under the pointer takes none; the pointer's next move does.
  expect(await anyFilled()).toBe(false);
  await window.mouse.move(pointer.x + 2, pointer.y);
  await expect.poll(underPointer).toBe(true);

  // The next reply, detached from by the wheel while it is held: Jump to newest message goes to the
  // newest text there is, leaves focus in the message box, and follows the rest to its end.
  await window.evaluate(() => getSelection()?.removeAllRanges());
  await editor.fill("And the week after");
  await editor.press("Enter");
  await expect(transcript.getByText("Gamma line 3,")).toBeAttached();
  profile.model.paused = true;
  const gamma = transcript.locator("[data-turn]").last();
  await steady(gamma);
  const newestLine = gamma.locator("p").last();
  // The turn that stops the view, then one that scrolls as usual.
  await wheelUpUntil(window, -600, async () => !(await inView(newestLine)));
  await settled(transcript);
  await expect(newestLine).not.toBeInViewport();
  // Jump to newest message glides there, attached, and a turn of the wheel up on the way only stops
  // the view, as the agent writes.
  const from = await transcript.evaluate((element) => element.scrollTop);
  await jump.click();
  await window.mouse.move(pointer.x, pointer.y);
  await window.mouse.wheel(0, -1000);
  await settled(transcript);
  expect(
    await transcript.evaluate((element) => element.scrollTop),
  ).toBeGreaterThanOrEqual(from - 1);
  await jump.click();
  await expect(newestLine).toBeInViewport();
  await expect(editor).toBeFocused();
  profile.model.paused = false;
  await expect(stop).toBeHidden();
  await expect.poll(() => below(transcript)).toBeLessThan(1);
  await expect(jump).toBeHidden();
});

// A chat shorter than the view holds its rows at the top from the send on, so the reply grows down
// from the sent message into the view; the view then follows it once it reaches the view's foot.
test("in a chat shorter than the view, the sent message goes to the top, the reply grows down from it and is followed past the view's foot", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push({ text: reply });
  const window = await profile.launch({ host });
  const { editor, transcript, stop } = parts(window);
  profile.model.msPerWord = 15;
  profile.model.bursts = true;
  // Until the reply's first words, its status stands where they will appear.
  profile.model.paused = true;
  await editor.fill("Plan my week");
  await editor.press("Enter");
  const sent = transcript.getByText("Plan my week", { exact: true });
  const working = transcript.getByText("Working…", { exact: true });
  await expect(working).toBeInViewport();
  const placeholderTop = (await working.boundingBox())?.y ?? 0;
  profile.model.paused = false;
  const replyHeading = transcript.getByRole("heading", { name: heading });
  await expect(replyHeading).toBeInViewport();
  await expect(working).toHaveCount(0);
  // The first words take its place: the heading starts where the placeholder did.
  const headingTop = (await replyHeading.boundingBox())?.y ?? 0;
  expect(Math.abs(headingTop - placeholderTop)).toBeLessThan(12);
  const box = await transcript.boundingBox();
  const at = await sent.boundingBox();
  expect((at?.y ?? 0) - (box?.y ?? 0)).toBeLessThan(120);
  await expect(stop).toBeHidden();
  await expect.poll(() => below(transcript)).toBeLessThan(1);
});

// A turn that gets no reply leaves no blank space at the chat's end, only what its placeholder
// took while it showed.
test("a turn that gets no reply leaves no blank space behind", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push({ text: tall("Alpha") }, { text: "" });
  const window = await profile.launch({ host });
  const { editor, transcript, stop } = parts(window);
  await exchange(window, "First", "Alpha line 30");
  await expect(stop).toBeHidden();
  profile.model.msPerWord = 15;
  await editor.fill("ok");
  await editor.press("Enter");
  await expect(stop).toBeHidden();
  await expect(transcript.getByText("Working…")).toHaveCount(0);
  // Below the member's message, at most the placeholder's one line remains.
  const sent = await transcript.getByText("ok", { exact: true }).boundingBox();
  const end = await transcript.evaluate(
    (element) =>
      element.getBoundingClientRect().top +
      element.scrollHeight -
      element.scrollTop,
  );
  expect(end - ((sent?.y ?? 0) + (sent?.height ?? 0))).toBeLessThan(80);
});

// A member who scrolled up and comes back down to the end by the wheel is attached again, and the
// view follows the reply, also as a message sent during it waits above the composer.
test("scrolling back down to the end attaches the view again, and it follows the reply as a message waits above the composer", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push({ text: tall("Alpha") }, { text: reply });
  const window = await profile.launch({ host });
  const { editor, transcript, stop } = parts(window);
  await exchange(window, "First", "Alpha line 30");
  profile.model.msPerWord = 20;
  profile.model.bursts = true;
  await editor.fill("Plan my week");
  await editor.press("Enter");
  await expect(transcript).toContainText("Line 3 of the plan");
  const jump = window.getByRole("button", { name: /^Assistant is working/ });

  // Up by the wheel, the view is detached; down to the newest text, attached again.
  await transcript.hover();
  await window.mouse.wheel(0, -400);
  await expect(jump).toBeVisible();
  await window.mouse.wheel(0, 100_000);
  await expect(jump).toBeHidden();
  // A message sent during the reply waits above the composer, and the view follows the reply to
  // its end.
  await editor.fill("Also next month");
  await editor.press("Enter");
  await expect(window.getByText("Also next month")).toBeVisible();
  await expect(stop).toBeHidden();
  await expect.poll(() => below(transcript)).toBeLessThan(1);
  await expect(
    transcript.getByText(new RegExp(`^${closing}`)),
  ).toBeInViewport();
});

// A reply that ended while a mouse button was held in the transcript left the attached view short
// of its end once the button was let go; and the centred button stood over the transcript without
// passing it the wheel.
test("following goes on as a held mouse button is let go, and the wheel over Jump to newest message scrolls the transcript", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push({ text: tall("Alpha") }, { text: reply });
  const window = await profile.launch({ host });
  const { editor, transcript, stop } = parts(window);
  const jump = window.getByRole("button", { name: jumpName });
  await exchange(window, "First", "Alpha line 30");
  profile.model.msPerWord = 15;
  profile.model.bursts = true;
  profile.model.paused = true;
  await editor.fill("Plan my week");
  await editor.press("Enter");
  await expect(transcript.getByText("Working…", { exact: true })).toBeVisible();
  const box = await transcript.boundingBox();
  if (box === null) throw new Error("no transcript");
  await window.mouse.move(box.x + 120, box.y + 60);
  await window.mouse.down();
  profile.model.paused = false;
  await expect(stop).toBeHidden();
  await window.mouse.up();
  await expect.poll(() => below(transcript)).toBeLessThan(1);

  await window.mouse.wheel(0, -600);
  await expect(jump).toBeVisible();
  const from = await transcript.evaluate((element) => element.scrollTop);
  await jump.hover();
  await window.mouse.wheel(0, -200);
  await expect
    .poll(() => transcript.evaluate((element) => element.scrollTop))
    .toBeLessThan(from - 100);
});

// A send in the thread pane moved its parent message five times as the pane settled; a thread is
// shorter than its pane, so the send holds its rows at the top, once. The pane then follows the
// reply past its foot, as the chat does.
test("a send in the thread pane moves its rows once, and the pane follows the reply", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push({ text: "Here is the plan." }, { text: reply });
  const window = await profile.launch({ host });
  await exchange(window, "Plan my week", "Here is the plan.");
  const { transcript, pane, paneTranscript, paneEditor } = parts(window);
  await transcript
    .getByRole("button", { name: "Reply in thread", exact: true })
    .press("Enter");
  const parent = paneTranscript.getByText("Here is the plan.");
  await expect(parent).toBeVisible();
  profile.model.msPerWord = 15;
  profile.model.bursts = true;
  const topOf = () =>
    parent.evaluate((element) => element.getBoundingClientRect().top);
  const tops = [await topOf()];
  await paneEditor.fill("Make it shorter");
  await paneEditor.press("Enter");
  // Sampled until the reply's first words; the pane's list is made anew as the thread gets its ID.
  const stop = pane.getByRole("button", { name: "Stop", exact: true });
  await expect(stop).toBeVisible();
  const replyHeading = paneTranscript.getByRole("heading", { name: heading });
  await expect
    .poll(
      async () => {
        tops.push(await topOf());
        return replyHeading.count();
      },
      { intervals: [0] },
    )
    .toBeGreaterThan(0);
  const moves = tops.filter((top, at) => at > 0 && top !== tops[at - 1]);
  expect(moves.length).toBeLessThanOrEqual(1);
  await expect(stop).toBeHidden();
  await expect.poll(() => below(paneTranscript)).toBeLessThan(1);
});

// Jump to newest message stayed in a thread pane whose newest message showed whole. What the button
// says is measured from what the view shows each time the rows, the view or the scroll change,
// never remembered from what happened before.
test("Jump to newest message shows only while the newest message reaches below the view, in the thread pane too", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  await client.request("agent/create", { name: "Researcher" });
  await client.close();
  profile.model.replies.push(
    { text: "Here is the plan." },
    { text: tall("Thread") },
  );
  const window = await profile.launch({ host });
  await exchange(window, "Plan my week", "Here is the plan.");
  const { transcript, pane, paneTranscript, paneEditor } = parts(window);
  await transcript
    .getByRole("button", { name: "Reply in thread", exact: true })
    .press("Enter");
  const paneJump = pane.getByRole("button", { name: jumpName });
  const chatJump = window
    .getByRole("main")
    .getByRole("button", { name: jumpName });
  profile.model.msPerWord = 15;
  profile.model.bursts = true;
  await paneEditor.fill("Make it shorter");
  await paneEditor.press("Enter");
  const stop = pane.getByRole("button", { name: "Stop", exact: true });
  await expect(stop).toBeVisible();
  // Detached by the wheel, the reply runs on below the pane's view, which says so; the member
  // scrolls down to its end as it ends, and nothing then lies below.
  await expect(pane.getByText("Thread line 3,")).toBeAttached();
  await paneTranscript.hover();
  await window.mouse.wheel(0, -300);
  await expect(paneJump).toBeVisible();
  await expect(stop).toBeHidden();
  await window.mouse.wheel(0, 100_000);
  await expect(pane.getByText("Thread line 30,")).toBeInViewport();
  await expect(paneJump).toBeHidden();
  await expect(chatJump).toBeHidden();
  // Nor after the window changes size, nor after another agent's chat and back.
  await window.setViewportSize({ width: 1400, height: 800 });
  await expect(paneJump).toBeHidden();
  await agentRow(window, "Researcher").click();
  await agentRow(window, "Assistant").click();
  await expect(chatJump).toBeHidden();
});

// The place in a chat holds when the member opens another and comes back, also while its reply
// still streams.
test("coming back to a chat mid-reply shows the place the member left", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  await client.request("agent/create", { name: "Researcher" });
  await client.close();
  profile.model.replies.push({ text: tall("Alpha") }, { text: tall("Beta") });
  const window = await profile.launch({ host });
  const { editor, transcript, stop } = parts(window);
  await exchange(window, "First", "Alpha line 30");
  profile.model.msPerWord = 30;
  await editor.fill("Second");
  await editor.press("Enter");
  await expect(transcript).toContainText("Beta line 2,");

  // The member scrolls up into the first reply, opens another agent, and comes back.
  await transcript.hover();
  const reading = transcript.getByText("Alpha line 12,");
  await wheelUpUntil(window, -600, () => inView(reading));
  await settled(transcript);
  await expect(reading).toBeInViewport();
  const before = await reading.boundingBox();
  await agentRow(window, "Researcher").click();
  await expect(parts(window).title).toContainText("Researcher");
  await agentRow(window, "Assistant").click();
  await expect(stop).toBeVisible();
  await expect(reading).toBeInViewport();
  await settled(transcript);
  const after = await reading.boundingBox();
  expect(Math.abs((after?.y ?? 0) - (before?.y ?? 0))).toBeLessThan(2);
});

/** Turns the wheel up 300 px; resolves whether that turn could wait for the app, and whether it did. */
async function turnUp(window: Page) {
  const turn = window.evaluate(
    () =>
      new Promise<{ cancelable: boolean; prevented: boolean }>((resolve) =>
        addEventListener(
          "wheel",
          (event) =>
            resolve({
              cancelable: event.cancelable,
              prevented: event.defaultPrevented,
            }),
          { once: true, passive: true },
        ),
      ),
  );
  await window.mouse.wheel(0, -300);
  return turn;
}

// The reply's first words took its placeholder's line at the same height, so the first turn of the
// wheel up scrolled them out of view instead of stopping it; a stopped view that nothing moved
// after kept the wheel waiting for the app once the gesture ended; and End, scrolling nothing at
// the end, did not let the wheel stop the view again.
test("the first turn of the wheel up stops a reply held on its first line, the next gesture scrolls at once, and End lets the wheel stop it again", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push({ text: tall("Alpha") }, { text: tall("Beta") });
  const window = await profile.launch({ host });
  await window.setViewportSize({ width: 1280, height: 700 });
  const { editor, transcript, stop } = parts(window);
  await exchange(window, "First", "Alpha line 30");
  await expect(stop).toBeHidden();
  // A word every 300 ms, held once the first shows, so the reply stays on its first line.
  profile.model.msPerWord = 300;
  await editor.fill("Second");
  await editor.press("Enter");
  await expect(transcript.getByText(/^Beta/)).toBeAttached();
  profile.model.paused = true;
  await expect(transcript.getByText("Working…")).toHaveCount(0);
  await expect(stop).toBeVisible();
  await expect.poll(() => below(transcript)).toBeLessThan(1);
  const atEnd = await settled(transcript);
  await transcript.hover();
  // The window's timers on Playwright's clock, so the gesture's end comes when the test says.
  await window.clock.install();

  expect(await turnUp(window)).toEqual({ cancelable: true, prevented: true });
  expect(atEnd - (await settled(transcript))).toBeLessThanOrEqual(1);
  // The gesture ends 200 ms after its last turn, by time alone.
  await window.clock.runFor(300);
  expect(await turnUp(window)).toEqual({ cancelable: false, prevented: false });
  expect(atEnd - (await settled(transcript))).toBeGreaterThan(100);
  // A window made taller brings the detached view up to the end; End there attaches it.
  await window.setViewportSize({ width: 1280, height: 1150 });
  await settled(transcript);
  expect(await below(transcript)).toBeLessThan(1);
  await transcript.focus();
  await window.keyboard.press("End");
  expect(await turnUp(window)).toEqual({ cancelable: true, prevented: true });
});

// A turn that starts without a send from this window goes to the end while the member is there,
// and moves nothing while they read earlier.
test("a message sent from another device shows at the end while the member is there, and moves nothing while they read earlier", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    { text: tall("Alpha") },
    { text: "Noted." },
    { text: "Noted again." },
  );
  const window = await profile.launch({ host });
  const { transcript } = parts(window);
  const jump = window.getByRole("button", { name: jumpName });
  await exchange(window, "First", "Alpha line 30");
  await expect.poll(() => below(transcript)).toBeLessThan(1);
  const client = await profile.hostClient();
  const agent = await firstAgent(client);
  const elsewhere = (text: string) =>
    client.request("turn/start", {
      submissionId: crypto.randomUUID(),
      threadId: agent.chatId,
      text,
    });

  await elsewhere("From my phone");
  await expect(transcript.getByText("From my phone")).toBeInViewport();
  await expect(transcript.getByText("Noted.")).toBeAttached();

  await transcript.hover();
  const first = transcript.getByText("Alpha line 1,");
  await wheelUpUntil(window, -100_000, () => inView(first));
  const still = await watchStill(window, [first]);
  await elsewhere("From my laptop");
  await expect(transcript.getByText("Noted again.")).toBeAttached();
  await expect(jump).toBeVisible();
  expect((await still()).moved).toBeLessThanOrEqual(1);
  await client.close();
});

test("the view stays at the newest message as the conversation's width changes", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push({ text: reply });
  const window = await profile.launch({ host });
  await window.setViewportSize({ width: 1280, height: 700 });
  const { transcript } = parts(window);
  await exchange(window, "Plan my week", "Line 34 of the plan");
  await expect.poll(() => below(transcript)).toBeLessThan(1);

  // Narrower, the rows grow taller; wider again, they shrink: the reader stays at the bottom.
  await window.setViewportSize({ width: 640, height: 700 });
  await expect.poll(() => below(transcript)).toBeLessThan(1);
  await window.setViewportSize({ width: 1600, height: 700 });
  await expect.poll(() => below(transcript)).toBeLessThan(1);
  await expect(window.getByRole("button", { name: jumpName })).toBeHidden();
});

test("Load earlier messages puts the earlier turns above without moving what the member reads", async ({
  profile,
}) => {
  const host = await profile.startHost();
  // A control character JSON escapes as six bytes, so the last reply fills a page of turns on its
  // own (4 MiB) and the turns before it are on an earlier page.
  profile.model.replies.push(
    { text: tall("Alpha") },
    { text: tall("Beta") },
    { text: tall("Gamma") },
    { text: `Last reply.${"\u0001".repeat(700_000)}` },
  );
  let window = await profile.launch({ host });
  await exchange(window, "First", "Alpha line 30");
  await exchange(window, "Second", "Beta line 30");
  await exchange(window, "Third", "Gamma line 30");
  await exchange(window, "Fourth", "Last reply.");
  await expect(parts(window).send).toBeVisible();

  // Opened again, the chat shows its latest page.
  await profile.quit();
  window = await profile.launch({ host });
  const { transcript, userMessages } = parts(window);
  await expect(userMessages).toHaveCount(1);
  const earlier = window.getByRole("button", { name: "Load earlier messages" });

  // At the top of the chat, what the member reads stays where it is on screen as the three
  // earlier turns arrive above.
  await transcript.hover();
  await window.mouse.wheel(0, -200_000);
  await expect(earlier).toBeVisible();
  const fourth = transcript.getByText("Fourth", { exact: true });
  const topOf = () =>
    fourth.evaluate((element) => element.getBoundingClientRect().top);
  await settled(transcript);
  const before = await topOf();
  await earlier.click();
  await expect(transcript).toContainText("Gamma line 30");
  await settled(transcript);
  expect(Math.abs((await topOf()) - before)).toBeLessThan(1);

  // The first message is there to scroll up to, also right away.
  await transcript.hover();
  await window.mouse.wheel(0, -200_000);
  await expect(transcript.getByText("Alpha line 1,")).toBeVisible();
});

test("Jump to newest message shows for a reply streaming far below the view, and goes to it", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    { text: tall("Alpha") },
    { text: tall("Beta") },
    { text: tall("Gamma") },
  );
  const window = await profile.launch({ host });
  const { editor, transcript, stop } = parts(window);
  await exchange(window, "First", "Alpha line 30");
  await exchange(window, "Second", "Beta line 30");
  const jump = window.getByRole("button", { name: jumpName });

  // Scrolled to the top, the streaming reply's row is not mounted and grows no size the view sees.
  profile.model.msPerWord = 20;
  await editor.fill("Third");
  await editor.press("Enter");
  await expect(transcript).toContainText("Gamma line 1,");
  await transcript.hover();
  await wheelUpUntil(window, -100_000, () =>
    inView(transcript.getByText("Alpha line 1,")),
  );
  await expect(jump).toBeVisible();
  await expect(stop).toBeHidden();
  await jump.click();
  await expect(transcript.getByText("Gamma line 30")).toBeInViewport();
  await expect.poll(() => below(transcript)).toBeLessThan(1);
});

test("the keyboard moves through every message past the mounted rows, a selection out of the transcript copies all it covers, and an opened run stays open", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    {
      toolCalls: [
        {
          name: "shell",
          arguments: { command: "echo ready", description: "Get ready" },
        },
      ],
    },
    { text: tall("Alpha") },
    { text: tall("Beta") },
    // A reply that only works, with no message to focus.
    {
      toolCalls: [
        {
          name: "shell",
          arguments: { command: "echo done", description: "Finish up" },
        },
      ],
    },
    { text: "" },
    { text: tall("Gamma") },
    { text: tall("Delta") },
    { text: tall("Epsilon") },
  );
  const window = await profile.launch({ host });
  await window.setViewportSize({ width: 1280, height: 700 });
  const { editor, transcript } = parts(window);
  await exchange(window, "First", "Alpha line 30");
  await exchange(window, "Second", "Beta line 30");
  await exchange(window, "Quietly", "Quietly");
  await expect(parts(window).send).toBeVisible();
  await exchange(window, "Third", "Gamma line 30");
  await exchange(window, "Fourth", "Delta line 30");
  await exchange(window, "Fifth", "Epsilon line 30");

  // ↑ from the newest message reaches the first through every message between, as in Slack; ↓
  // goes back the same way.
  await window
    .getByRole("group", { name: /^Message from / })
    .last()
    .focus();
  const up = await pressUntil(window, "ArrowUp", "First", 30);
  expect(
    inOrder(up, [
      "Delta line 1,",
      "Fourth",
      "Third",
      "Quietly",
      "Beta line 1,",
      "Second",
      "First",
    ]),
  ).toBe(true);
  const down = await pressUntil(window, "ArrowDown", "Fifth", 30);
  expect(
    inOrder(down, ["Alpha line 1,", "Third", "Delta line 1,", "Fifth"]),
  ).toBe(true);
  // Tab from the top goes on into the rows below, never out of the transcript.
  await pressUntil(window, "ArrowUp", "First", 30);
  const tabbed = await pressUntil(window, "Tab", "Epsilon line 1,", 100);
  expect(inOrder(tabbed, ["Beta line 1,", "Third", "Delta line 1,"])).toBe(
    true,
  );

  // A run opened stays open after its row scrolls away and back.
  await editor.focus();
  await transcript.hover();
  await window.mouse.wheel(0, -100_000);
  const run = transcript.getByRole("button", { name: /^Worked for/ }).first();
  await run.click();
  await expect(run).toHaveAttribute("aria-expanded", "true");
  await editor.focus();
  await window.mouse.wheel(0, 100_000);
  await expect(transcript.getByText("Epsilon line 30")).toBeVisible();
  await window.mouse.wheel(0, -100_000);
  await expect(transcript.getByText("Alpha line 1,")).toBeVisible();
  await expect(run).toHaveAttribute("aria-expanded", "true");

  // A selection from the first message into the message box keeps every row between mounted, so
  // it copies them all.
  const first = await transcript
    .getByText("First", { exact: true })
    .elementHandle();
  const box = await editor.elementHandle();
  const selected = await window.evaluate(
    ([start, end]) => {
      getSelection()?.setBaseAndExtent(start as Node, 0, end as Node, 0);
      return new Promise<string>((resolve) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() =>
            resolve(getSelection()?.toString() ?? ""),
          ),
        ),
      );
    },
    [first, box],
  );
  for (const name of ["Alpha", "Beta", "Gamma", "Delta", "Epsilon"])
    expect(selected).toContain(`${name} line 30`);

  // So does a selection of the whole window, its ends given as offsets in the body.
  const all = await window.evaluate(
    () =>
      new Promise<string>((resolve) => {
        getSelection()?.setBaseAndExtent(
          document.body,
          0,
          document.body,
          document.body.childNodes.length,
        );
        requestAnimationFrame(() =>
          requestAnimationFrame(() =>
            resolve(getSelection()?.toString() ?? ""),
          ),
        );
      }),
  );
  for (const name of ["Alpha", "Beta", "Gamma", "Delta", "Epsilon"])
    expect(all).toContain(`${name} line 30`);
});

test("a reply's text that the agent moved on from shows whole while the turn still runs", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    {
      // Its text is a list item alone, which a reply still being written holds back.
      text: "- The answer is 42.",
      toolCalls: [
        {
          name: "ask_user",
          arguments: {
            questions: [
              {
                header: "Question",
                question: "Which day?",
                options: ["Friday", "Monday"],
              },
            ],
          },
        },
      ],
    },
    { text: tall("Then") },
  );
  const window = await profile.launch({ host, msPerWord: 20 });
  const { editor, transcript, stop } = parts(window);
  await editor.fill("What is the answer?");
  await editor.press("Enter");
  await expect(transcript.getByText("Then line 1,")).toBeVisible();
  await expect(stop).toBeVisible();
  await expect(transcript.getByText("The answer is 42.")).toBeVisible();
});

test("Jump to newest message shows when a thread posts to the chat below a reply still streaming far below the view", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push({ text: tall("Alpha") }, { text: tall("Beta") });
  const window = await profile.launch({ host });
  const { editor, transcript, stop } = parts(window);
  await exchange(window, "First", "Alpha line 30");
  const client = await profile.hostClient();
  const agent = await firstAgent(client);
  const { snapshot } = await client.request("thread/subscribe", {
    threadId: agent.chatId,
    afterSeq: null,
  });
  const answer = snapshot?.turns[0]?.items.find(
    ({ type }) => type === "agentMessage",
  );
  if (answer === undefined) throw new Error("no answer");

  // While the chat's reply streams, a thread on the first answer sends a message to the chat as
  // well, which takes the last row; the reply goes on in the row before it.
  profile.model.msPerWord = 20;
  profile.model.replies.push({ text: "Noted in the thread." });
  await editor.fill("Second");
  await editor.press("Enter");
  await expect(transcript).toContainText("Beta line 1,");
  await client.request("thread/start", {
    submissionId: crypto.randomUUID(),
    projectId: null,
    agentId: agent.id,
    text: "Posted from the thread",
    parent: { threadId: agent.chatId, itemId: answer.id },
    alsoToChat: true,
  });
  await expect(transcript).toContainText("Posted from the thread");
  await client.close();

  // Scrolled to the top, the reply's row unmounts; its new text still shows Jump.
  await transcript.hover();
  await window.mouse.wheel(0, -100_000);
  await expect(transcript.getByText("Alpha line 1,").first()).toBeVisible();
  await expect(stop).toBeVisible();
  await expect(window.getByRole("button", { name: jumpName })).toBeVisible();
});

/**
 * Long answer `n`: a heading, paragraphs, a list and a table, so its row is many times the list's
 * estimate for a row it has not measured yet.
 */
const longAnswer = (n: number) =>
  [
    `## Answer ${n}`,
    ...[1, 2, 3].map(
      (paragraph) =>
        `Paragraph ${paragraph} of answer ${n}, ${"with words that run on across the line ".repeat(8)}.`,
    ),
    [1, 2, 3, 4]
      .map((point) => `- **Point ${point}:** ${"a few more words ".repeat(6)}`)
      .join("\n"),
    `| Item | Value |\n|---|---|\n${[1, 2, 3, 4, 5, 6, 7, 8]
      .map((row) => `| Row ${row} of answer ${n} | ${row * n} |`)
      .join("\n")}`,
  ].join("\n\n");

/**
 * The agent Researcher, with a chat shaped like the one in the bug report, sent through the
 * host: 60 short exchanges, the 2nd about okapis and the 58th about zebras, 14 questions with long answers, and 3 short
 * exchanges last. The host's reviews of the chat take scripted replies too, so a question may get
 * the stand-in model's own reply instead, and no test relies on which it got. Resolves a function
 * that starts a thread from another app on the member's message with the text given, which adds
 * its line under the message: a row's late change of size the flow controls.
 */
async function researcherWithLongChat(
  profile: Profile,
): Promise<(text: string) => Promise<void>> {
  const client = await profile.hostClient();
  const { agent } = await client.request("agent/create", {
    name: "Researcher",
  });
  await client.request("thread/subscribe", {
    threadId: agent.chatId,
    afterSeq: null,
  });
  const sent = new Map<string, string>();
  const ask = async (text: string, reply: string) => {
    profile.model.replies.push({ text: reply });
    sent.set(text, await sendFrom(client, agent.chatId, text));
  };
  for (let n = 1; n <= 60; n++)
    await ask(
      n === 2
        ? "Short question 2, about the okapi"
        : n === 58
          ? "Short question 58, about the zebra"
          : `Short question ${n}`,
      `Noted ${n}.`,
    );
  for (let n = 1; n <= 14; n++) await ask(`Long question ${n}`, longAnswer(n));
  for (let n = 1; n <= 3; n++) await ask(`Final question ${n}`, `Noted.`);
  await client.close();
  return async (text) => {
    profile.model.replies.push({ text: "Noted in the thread." });
    const other = await profile.hostClient();
    await threadFrom(other, agent, sent.get(text) ?? "", "About this one");
    await other.close();
  };
}

// A reported bug: a long chat opened at launch showed a message from its middle with Jump to
// newest message, as rows in view took their size after the place stopped being held.
test("a long chat opens at its end and holds it as a row in view grows later, and comes back to its start after one scroll there", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const threadOn = await researcherWithLongChat(profile);
  const window = await profile.launch({ host });
  const { transcript } = parts(window);

  await agentRow(window, "Researcher").click();
  await expect(transcript).toContainText("Final question 3");
  await settled(transcript);
  expect(await below(transcript)).toBeLessThan(1);
  await threadOn("Final question 2");
  await expect(transcript.getByRole("button", { name: /repl/ })).toBeVisible();
  await settled(transcript);
  expect(await below(transcript)).toBeLessThan(1);
  await expect(window.getByRole("button", { name: jumpName })).toBeHidden();

  // One turn of the wheel to the start, and another chat chosen as that one scroll comes, before
  // the rows there have rendered: the place it reached is the one the chat comes back to.
  const other = await agentRow(window, "Assistant").elementHandle();
  await transcript.evaluate((element, other) => {
    element.addEventListener(
      "scroll",
      () => other?.querySelector("button")?.click(),
      { once: true },
    );
  }, other);
  await transcript.hover();
  await window.mouse.wheel(0, -100_000);
  await expect(parts(window).title).toContainText("Assistant");
  const first = transcript.getByText("Short question 1", { exact: true });
  await agentRow(window, "Researcher").click();
  await expect(first).toBeAttached();
  await settled(transcript);
  await expect(first).toBeInViewport();
});

test("Jump to newest message glides to the end of a long chat, on to where the end goes as a row grows on the way, and holds it, and a scroll from elsewhere on the way lets go", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const threadOn = await researcherWithLongChat(profile);
  const window = await profile.launch({ host });
  const { transcript } = parts(window);
  const jump = window.getByRole("button", { name: jumpName });

  await agentRow(window, "Researcher").click();
  await expect(transcript).toContainText("Final question 3");
  await transcript.hover();
  await window.mouse.wheel(0, -800);
  await settled(transcript);
  await jump.click();
  // The view's position each frame until it holds for ten; as the glide first moves, a paragraph
  // in view grows by 300 px, as a message's content may, so the end moves on.
  const tops = await transcript.evaluate(
    (element) =>
      new Promise<number[]>((resolve) => {
        const tops = [element.scrollTop];
        let held = 0;
        const step = () => {
          const top = element.scrollTop;
          held = top === tops.at(-1) ? held + 1 : 0;
          if (top !== tops[0] && tops.every((each) => each === tops[0])) {
            const view = element.getBoundingClientRect();
            const shown = [...element.querySelectorAll("p")].find((each) => {
              const box = each.getBoundingClientRect();
              return box.top > view.top && box.bottom < view.bottom;
            });
            const block = document.createElement("div");
            block.style.height = "300px";
            shown?.after(block);
          }
          tops.push(top);
          if (held === 10) resolve(tops);
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
  );
  const moves = tops
    .slice(1)
    .map((top, at) => top - (tops[at] ?? top))
    .filter((move) => move !== 0);
  // It glides, and comes to the end as it has moved, with no jump at its last step.
  expect(moves.length).toBeGreaterThan(3);
  expect(Math.abs(moves.at(-1) ?? 0)).toBeLessThan(30);
  expect(await below(transcript)).toBeLessThan(1);
  await threadOn("Final question 2");
  await expect(transcript.getByRole("button", { name: /repl/ })).toBeVisible();
  await settled(transcript);
  expect(await below(transcript)).toBeLessThan(1);

  // A scroll on the way that the app did not make, as a screen reader's, between frames, is where
  // the view stays.
  await transcript.hover();
  await window.mouse.wheel(0, -800);
  await settled(transcript);
  await jump.click();
  const left = await transcript.evaluate(
    (element) =>
      new Promise<number>((resolve) => {
        const start = element.scrollTop;
        const step = () => {
          if (element.scrollTop === start) requestAnimationFrame(step);
          else
            setTimeout(() => {
              element.scrollTop -= 200;
              resolve(element.scrollTop);
            });
        };
        requestAnimationFrame(step);
      }),
  );
  expect(Math.abs((await settled(transcript)) - left)).toBeLessThan(1);
  await expect(jump).toBeVisible();
});

// The code review of the hold: a match near the chat's start, whose centre the view cannot reach
// while the rows above it are being measured, is centred once they have their size.
test("Find centres a match near the chat's start once a row above it has grown", async ({
  profile,
}) => {
  const host = await profile.startHost();
  await researcherWithLongChat(profile);
  const window = await profile.launch({ host });
  await window.setViewportSize({ width: 1280, height: 1000 });
  const { transcript } = parts(window);

  await agentRow(window, "Researcher").click();
  await expect(transcript).toContainText("Final question 3");
  await window.keyboard.press("Control+f");
  await window
    .getByRole("searchbox", { name: "Search chat and threads" })
    .fill("okapi");
  const match = transcript.getByText("Short question 2, about the okapi");
  await expect(match).toBeInViewport();
  await settled(transcript);
  // The first message grows by 400 px, as a message's content may, which leaves room above the
  // match to centre it.
  await transcript
    .getByText("Short question 1", { exact: true })
    .evaluate((element) => {
      const block = document.createElement("div");
      block.style.height = "400px";
      element.after(block);
    });
  await settled(transcript);
  const offCentre = await match.evaluate((element) => {
    const view = element.closest("section")?.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    return view
      ? box.top + box.height / 2 - (view.top + view.height / 2)
      : Number.NaN;
  });
  expect(Math.abs(offCentre)).toBeLessThan(2);
});

test("Find holds its match as a row above it grows, and closing it leaves the view on the message focus goes back to", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const threadOn = await researcherWithLongChat(profile);
  const window = await profile.launch({ host });
  const { transcript } = parts(window);

  await agentRow(window, "Researcher").click();
  await expect(transcript).toContainText("Final question 3");
  const newest = transcript
    .getByRole("group", { name: /^Message from / })
    .last();
  await newest.focus();
  await window.keyboard.press("Control+f");
  const field = window.getByRole("searchbox", {
    name: "Search chat and threads",
  });
  await field.fill("zebra");
  const match = transcript.getByText("Short question 58, about the zebra");
  await expect(match).toBeInViewport();
  await settled(transcript);
  const before = await match.boundingBox();
  await threadOn("Short question 57");
  await expect(transcript.getByRole("button", { name: /repl/ })).toBeVisible();
  await settled(transcript);
  const after = await match.boundingBox();
  expect(Math.abs((after?.y ?? 0) - (before?.y ?? 0))).toBeLessThan(1);

  // Escape gives focus back to the newest message, which then shows, also once the bar has closed
  // and as the window changes size.
  await field.press("Escape");
  await expect(newest).toBeFocused();
  await settled(transcript);
  await expect(newest).toBeInViewport();
  await window.setViewportSize({ width: 1280, height: 1000 });
  await settled(transcript);
  await expect(newest).toBeInViewport();
});

// The code review of the hold kept until the member moves: a view made taller than the content
// below it held the row where it then showed. An attached view now follows the reply on as the
// window grows.
test("a reply streaming as the view is made taller is followed to its end", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push({ text: tall("Alpha") }, { text: tall("Beta") });
  const window = await profile.launch({ host });
  await window.setViewportSize({ width: 1280, height: 600 });
  const { editor, transcript, stop } = parts(window);
  const jump = window.getByRole("button", { name: jumpName });

  await exchange(window, "First", "Alpha line 30");
  profile.model.msPerWord = 15;
  await editor.fill("Second");
  await editor.press("Enter");
  await expect(transcript.getByText("Beta line 2,")).toBeAttached();
  await window.setViewportSize({ width: 1280, height: 1000 });
  await expect(stop).toBeHidden();
  await expect.poll(() => below(transcript)).toBeLessThan(1);
  await expect(jump).toBeHidden();
});
