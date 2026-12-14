// Where the transcript's view goes, in the real window's layout: a send goes to the end once and
// the view, attached there, follows the reply; a scroll up detaches it and nothing moves after
// that, until the member presses End or Jump to newest message; a selection in the reply survives
// its end, and the wheel waits for the app only while a stop can come. In a long chat, with only the
// rows near the view mounted, its end is held as rows in view change size later, its place is kept
// across another chat, and ↑, ↓ and a selection reach the rows not mounted. A reply's text the agent
// moved on from shows whole while its turn still runs, and a new thread's reply leaves no room
// under it once its words took its placeholder's place.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import {
  agentRow,
  expect,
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
// and survives its end; Jump to newest message and End attach the view again, and it follows the
// rest of the reply.
test("a send attaches the view to the reply, a turn of the wheel up detaches it so nothing moves, and Jump to newest message attaches it again", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push({ text: tall("Alpha") }, { text: reply });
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
  await window.mouse.wheel(0, -300);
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
  const atEnd = await transcript.evaluate((element) => element.scrollTop);
  profile.model.paused = false;
  await window.mouse.wheel(0, -300);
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
});

// A reply the member detached from by the wheel while it is held: Jump to newest message goes to
// the newest text there is, leaves focus in the message box, and follows the rest to its end.
test("Jump to newest message goes to the newest text of a reply still streaming, stopped by the wheel on its way, and leaves focus in the message box", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push({ text: tall("Alpha") }, { text: tall("Gamma") });
  const window = await profile.launch({ host });
  await window.setViewportSize({ width: 1280, height: 800 });
  const { editor, transcript, stop } = parts(window);
  const jump = window.getByRole("button", { name: jumpName });
  await exchange(window, "First", "Alpha line 30");
  await expect.poll(() => below(transcript)).toBeLessThan(1);
  await settled(transcript);

  // The pointer rests on the first reply, where the wheel turns.
  const box = await transcript.boundingBox();
  if (box === null) throw new Error("no transcript");
  const pointer = { x: box.x + 120, y: box.y + box.height / 2 };
  await window.mouse.move(pointer.x, pointer.y);
  profile.model.msPerWord = 15;
  profile.model.bursts = true;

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

// A stopped view that nothing moved after kept the wheel waiting for the app once the gesture
// ended; and End, scrolling nothing at the end, did not let the wheel stop the view again.
test("once a wheel gesture that stopped a reply has ended, the wheel no longer waits for the app, and End lets it stop the reply again", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push({ text: tall("Beta") });
  const window = await profile.launch({ host, msPerWord: 300 });
  const { editor, transcript, stop } = parts(window);
  await editor.fill("Go on");
  await editor.press("Enter");
  // Held once its first words show, so nothing changes on screen after.
  await expect(transcript.getByText(/^Beta/)).toBeAttached();
  profile.model.paused = true;
  await expect(transcript.getByText("Working…")).toHaveCount(0);
  await expect(stop).toBeVisible();
  await transcript.hover();

  expect(await turnUp(window)).toEqual({ cancelable: true, prevented: true });
  // The gesture ends 200 ms after its last turn.
  await expect
    .poll(() => turnUp(window))
    .toEqual({ cancelable: false, prevented: false });
  await transcript.focus();
  await window.keyboard.press("End");
  expect(await turnUp(window)).toEqual({ cancelable: true, prevented: true });
});

test("↑ and ↓ move focus through every message past the mounted rows, and a selection from the first message into the message box copies every reply between", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    { text: tall("Alpha") },
    { text: tall("Beta") },
    { text: tall("Gamma") },
  );
  const window = await profile.launch({ host });
  await window.setViewportSize({ width: 1280, height: 700 });
  const { editor, transcript } = parts(window);
  await exchange(window, "First", "Alpha line 30");
  await exchange(window, "Second", "Beta line 30");
  await exchange(window, "Third", "Gamma line 30");
  const message = (text: string) =>
    transcript
      .getByRole("group", { name: /^Message from / })
      .filter({ hasText: text });
  const middle = transcript.getByText("Beta line 30");
  await expect(middle).toHaveCount(0);

  // ↑ from the newest message reaches the first through every message between, as in Slack.
  await message("Gamma line 30").focus();
  for (const text of [
    "Third",
    "Beta line 30",
    "Second",
    "Alpha line 30",
    "First",
  ]) {
    await window.keyboard.press("ArrowUp");
    await expect(message(text)).toBeFocused();
  }

  // A selection from there into the message box keeps every row between mounted.
  await expect(middle).toHaveCount(0);
  const start = await transcript
    .getByText("First", { exact: true })
    .elementHandle();
  const end = await editor.elementHandle();
  await window.evaluate(
    ([start, end]) =>
      getSelection()?.setBaseAndExtent(start as Node, 0, end as Node, 0),
    [start, end],
  );
  await expect
    .poll(() => window.evaluate(() => getSelection()?.toString()))
    .toMatch(/Alpha line 30.*Beta line 30.*Gamma line 30/s);

  // ↓ goes back the same way.
  await window.evaluate(() => getSelection()?.removeAllRanges());
  await message("First").focus();
  for (const text of [
    "Alpha line 30",
    "Second",
    "Beta line 30",
    "Third",
    "Gamma line 30",
  ]) {
    await window.keyboard.press("ArrowDown");
    await expect(message(text)).toBeFocused();
  }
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
  profile.model.paused = true;
  await expect(stop).toBeVisible();
  await expect(transcript.getByText("The answer is 42.")).toBeVisible();
});

// Found by review: a thread that got its ID with its first reply kept watching the list it had
// before it, so its reply's placeholder, gone as the words came, was still counted as the room it
// took when the turn ended, and the thread scrolled on past its last message.
test("a new thread's reply leaves no room under it once its placeholder has given way to its words", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const go = join(profile.root, "go");
  const client = await profile.hostClient();
  const [agent] = (await client.request("agent/list", {})).agents;
  if (agent === undefined) throw new Error("no first agent");
  await client.request("thread/subscribe", {
    threadId: agent.chatId,
    afterSeq: null,
  });
  profile.model.replies.push({ text: "Noted." });
  await sendFrom(client, agent.chatId, "Plan the move");
  await client.close();
  profile.model.replies.push(
    {
      toolCalls: [
        {
          name: "shell",
          arguments: {
            command: `until [ -e '${go}' ]; do sleep 0.1; done`,
            description: "Check the figures",
          },
        },
      ],
    },
    // Written word by word, with no placeholder under it.
    { text: "Done: the figures add up, and the movers come on Friday." },
  );
  const window = await profile.launch({ host, msPerWord: 30 });
  const { chat, pane, paneEditor, paneTranscript } = parts(window);
  await chat
    .getByRole("button", { name: "Reply in thread", exact: true })
    .press("Enter");
  await paneEditor.fill("Book the movers");
  await paneEditor.press("Enter");
  await expect(paneTranscript).toContainText("Check the figures");
  writeFileSync(go, "");
  const last = paneTranscript.getByText(/Friday\.$/);
  await expect(last).toBeVisible();
  await expect(pane.getByRole("button", { name: "Stop" })).toBeHidden();
  // A window short enough that the thread scrolls, to its end, where only the end's own padding
  // (35 px) is under the last words, not the placeholder's room besides (64 px with it).
  await window.setViewportSize({ width: 1280, height: 480 });
  await paneTranscript.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect
    .poll(async () => {
      const view = await paneTranscript.boundingBox();
      const words = await last.boundingBox();
      return (
        (view?.y ?? 0) +
        (view?.height ?? 0) -
        ((words?.y ?? 0) + (words?.height ?? 0))
      );
    })
    .toBeLessThan(50);
});
