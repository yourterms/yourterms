// Focus the app moves for an action goes as the thing that held it disappears, in the same update,
// and never because the host's answer arrived (`focus.ts`): a dialog, row or pane can go on the
// host's event well before its answer. Each flow holds the answer, checks focus reached its
// destination as the thing went, before the answer; then has the member put focus elsewhere, by a
// click, a key or a script's focus call as assistive technology makes, and checks that survives
// the answer.
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { MAX_ROUTINE_RUNS, ROUTINE_RUNS_PAGE } from "@yourterms/protocol";
import { catalogue } from "../../runner/src/catalogue.ts";
import { Store } from "../../runner/src/store.ts";
import {
  agentRow,
  caughtUp,
  connected,
  expect,
  type Profile,
  parts,
  sendFrom,
  settled,
  test,
  threadFrom,
  toolbarOf,
  withPageFailure,
} from "./app.ts";

/**
 * Releases the host's held answer `release` once the member has put focus somewhere, and checks
 * that once the answer has reached the window focus is still there.
 */
async function choiceSurvives(window: Page, release: () => Promise<void>) {
  const choice = await window.evaluateHandle(() => document.activeElement);
  expect(await choice.evaluate((element) => element !== document.body)).toBe(
    true,
  );
  await release();
  await caughtUp(window);
  expect(
    await choice.evaluate((element) => element === document.activeElement),
    "focus is where the member put it",
  ).toBe(true);
}

/** Focuses `target` as assistive technology does, by the element's own focus call, not by input. */
async function focusByScript(target: Locator) {
  await target.evaluate((element) => (element as HTMLElement).focus());
}

/** The first agent's chat with the member's messages `texts` in it, and a client on the host. */
async function chatWith(profile: Profile, texts: string[]) {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  const [agent] = (await client.request("agent/list", {})).agents;
  if (agent === undefined) throw new Error("no first agent");
  await client.request("thread/subscribe", {
    threadId: agent.chatId,
    afterSeq: null,
  });
  const ids: string[] = [];
  for (const text of texts)
    ids.push(await sendFrom(client, agent.chatId, text));
  const window = await profile.launch({ host });
  await expect(parts(window).transcript).toContainText(texts.at(-1) ?? "");
  return { window, client, agent, ids };
}

test("Show more in Search highlights the first new result in its group on each page", async ({
  profile,
}) => {
  // Three pages of titles and of messages, counting the chat and its threads.
  const { window, client, agent, ids } = await chatWith(
    profile,
    Array.from({ length: 30 }, (_, i) => `Budget proposal ${i}`),
  );
  await Promise.all(
    ids
      .slice(0, 11)
      .map((id, i) => threadFrom(client, agent, id, `Budget review ${i}`)),
  );
  await client.close();
  await window.keyboard.press("Control+k");
  const search = window.getByRole("dialog", { name: "Search" });
  const field = search.getByRole("combobox");
  const threads = search.getByRole("button", { name: "Show more threads" });
  const messages = search.getByRole("button", { name: "Show more messages" });
  const options = (name: string) =>
    search.getByRole("group", { name }).getByRole("option");
  const nextPage = async (
    option: Locator,
    activate = () => window.keyboard.press("Enter"),
  ) => {
    // A screen reader gets the active option as the field takes focus.
    const announced = await field.evaluateHandle((input) => {
      const ids: (string | null)[] = [];
      input.addEventListener("focus", () =>
        ids.push(input.getAttribute("aria-activedescendant")),
      );
      return ids;
    });
    await activate();
    await expect(field).toBeFocused();
    expect(await announced.jsonValue()).toEqual([
      await option.evaluate((row) => row.id),
    ]);
    await expect(option).toBeInViewport();
  };
  await field.fill("budget");
  await expect(threads).toBeVisible();
  await expect(messages).toBeVisible();
  await field.press("Tab");
  await expect(threads).toBeFocused();
  const status = search.getByRole("status");
  await withPageFailure("searchTitles", async () => {
    await window.keyboard.press("Enter");
    await expect(status).toContainText("Couldn’t search threads.");
    await expect(threads).toBeFocused();
    await expect(threads).toBeInViewport({ ratio: 1 });
    await expect(status).toBeInViewport({ ratio: 1 });
  });
  await nextPage(options("Threads").nth(5));
  await withPageFailure("searchMessages", async () => {
    await messages.press("Enter");
    await expect(status).toContainText("Couldn’t search messages.");
    await expect(messages).toBeFocused();
    await expect(messages).toBeInViewport({ ratio: 1 });
    await expect(status).toBeInViewport({ ratio: 1 });
  });
  await nextPage(options("Messages").nth(20), () => messages.click());

  // Leave the messages button before the last page arrives.
  const page = await profile.holdReplies(["message/search"]);
  await messages.press("Enter");
  await expect(messages).toBeDisabled();
  await window.keyboard.press("Shift+Tab");
  await expect(threads).toBeFocused();
  await page.release();
  await expect(messages).toHaveCount(0);
  await expect(threads).toBeFocused();
  await expect(threads).toBeInViewport({ ratio: 1 });
  await nextPage(options("Threads").nth(10));
  await window.keyboard.press("Enter");
  await expect(parts(window).paneTranscript).toContainText("Budget review");

  await window.keyboard.press("Control+k");
  await field.fill("proposal");
  await expect(messages).toBeVisible();
  await field.press("Tab");
  await expect(messages).toBeFocused();
  await nextPage(options("Messages").nth(20));
});

test("a deleted message's transcript takes focus as the message goes, and the answer moves none", async ({
  profile,
}) => {
  const { window } = await chatWith(profile, [
    "First note",
    "Second note",
    "Third note",
  ]);
  const { editor, transcript } = parts(window);
  const confirmButton = window
    .getByRole("dialog", { name: "Delete this message?" })
    .getByRole("button", { name: "Delete message" });
  const ask = async (text: string) => {
    const mine = transcript
      .getByRole("group", { name: "Message from You" })
      .filter({ hasText: text });
    await (await toolbarOf(mine))
      .getByRole("button", { name: "More actions" })
      .click();
    await window.getByRole("menuitem", { name: "Delete message…" }).click();
  };

  // The message, and the dialog with it, go as the deletion's event arrives.
  let answer = await profile.holdReplies(["message/delete"]);
  await ask("First note");
  await confirmButton.click();
  await expect(transcript).not.toContainText("First note");
  await expect(transcript).toBeFocused();
  // Into the box as a screen reader puts it, then typing there.
  await focusByScript(editor);
  await window.keyboard.type("draft");
  await choiceSurvives(window, answer.release);
  await window.keyboard.type("X");
  await expect(editor).toHaveValue("draftX");

  // Enter, then two quick Tabs, before the second answer.
  answer = await profile.holdReplies(["message/delete"]);
  await ask("Second note");
  await confirmButton.press("Enter");
  await expect(transcript).not.toContainText("Second note");
  await window.keyboard.press("Tab");
  await window.keyboard.press("Tab");
  await choiceSurvives(window, answer.release);

  // Tab to Cancel while the dialog is busy: focus is still in the dialog as it goes.
  const send = await profile.holdSends("message/delete");
  await ask("Third note");
  await confirmButton.press("Enter");
  await window.keyboard.press("Tab");
  await expect(
    window.getByRole("dialog").getByRole("button", { name: "Cancel" }),
  ).toBeFocused();
  await send();
  await expect(transcript).not.toContainText("Third note");
  await expect(transcript).toBeFocused();
});

test("a thread deleted from the Threads page gives focus to the row next to it as its row goes", async ({
  profile,
}) => {
  const { window, client, agent, ids } = await chatWith(profile, [
    "Plan the move",
    "Pack the books",
    "Pack the plates",
  ]);
  const [move, books, plates] = ids as [string, string, string];
  const titles = ["Book the movers", "Buy boxes", "Label the boxes"];
  await threadFrom(client, agent, move, "Book the movers");
  await threadFrom(client, agent, books, "Buy boxes");
  await threadFrom(client, agent, plates, "Label the boxes");
  const { chat } = parts(window);
  const tab = chat.getByRole("tab", { name: /^Threads/ });
  await tab.click();
  const page = chat.getByRole("region", { name: "Threads" });
  const row = (title: string) =>
    page.getByRole("button", { name: new RegExp(`^${title},`) });
  const remove = async (title: string) => {
    await page.getByRole("button", { name: `Actions for ${title}` }).click();
    await window.getByRole("menuitem", { name: "Delete thread…" }).click();
    await window
      .getByRole("dialog", { name: /^Delete/ })
      .getByRole("button", { name: "Delete thread" })
      .click();
    await expect(row(title)).toHaveCount(0);
  };
  await expect(row("Book the movers")).toBeVisible();
  // The rows as the page lists them.
  const [first, second, last] = (await page
    .getByRole("button", {
      name: /^(Book the movers|Buy boxes|Label the boxes),/,
    })
    .evaluateAll(
      (buttons, titles) =>
        buttons.map((button) =>
          titles.find((title) =>
            button.getAttribute("aria-label")?.startsWith(title),
          ),
        ),
      titles,
    )) as [string, string, string];

  // The last row's destination is the row just before it.
  await remove(last);
  await expect(row(second)).toBeFocused();

  // With the answer held: the row after the one deleted, as its row goes.
  let answer = await profile.holdReplies(["thread/delete"]);
  await remove(first);
  await expect(row(second)).toBeFocused();
  await answer.release();

  // The last row's destination is the tab; the member's Shift+Tab after it is theirs.
  answer = await profile.holdReplies(["thread/delete"]);
  await remove(second);
  await expect(tab).toBeFocused();
  await window.keyboard.press("Shift+Tab");
  await choiceSurvives(window, answer.release);
});

test("in a narrow window's sidebar, an agent deleted or archived gives focus to New agent as its row goes", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  for (const name of ["Bea", "Cy", "Dee"])
    await client.request("agent/create", { name });
  const window = await profile.launch({ host });
  await window.setViewportSize({ width: 700, height: 800 });
  await window.getByRole("button", { name: "Open sidebar" }).click();
  const drawer = window.getByRole("dialog", { name: "Agents" });
  const newAgent = drawer.getByRole("button", { name: "New agent" });
  // Use the keyboard so focus follows the row as it disappears.
  const act = async (name: string, item: string, confirm: string) => {
    await drawer
      .getByRole("button", { name: `Actions for ${name}` })
      .press("Enter");
    await window.getByRole("menuitem", { name: item }).press("Enter");
    await window
      .getByRole("button", { name: confirm, exact: true })
      .press("Enter");
    await expect(agentRow(window, name)).toHaveCount(0);
  };

  await act("Bea", "Delete agent…", "Delete agent");
  await expect(newAgent).toBeFocused();
  // Before there is an Archived group, New agent ends the drawer. Both keys wrap inside it.
  await window.keyboard.press("Tab");
  await expect(
    drawer.getByRole("button", { name: "Close", exact: true }),
  ).toBeFocused();
  await window.keyboard.press("Shift+Tab");
  await expect(newAgent).toBeFocused();

  const archive = await profile.holdReplies(["agent/update"]);
  await act("Cy", "Archive agent…", "Archive agent");
  await expect(newAgent).toBeFocused();
  await window.keyboard.press("Shift+Tab");
  await choiceSurvives(window, archive.release);

  const remove = await profile.holdReplies(["agent/delete"]);
  await act("Dee", "Delete agent…", "Delete agent");
  await expect(newAgent).toBeFocused();
  await window.keyboard.press("Shift+Tab");
  await expect(
    drawer.getByRole("button", { name: "Actions for Assistant" }),
  ).toBeFocused();
  await choiceSurvives(window, remove.release);
});

test("Reset chat and Delete agent in the chat's header give focus to the chat that follows as the old one goes, and Archive back to More", async ({
  profile,
}) => {
  const { window, client } = await chatWith(profile, ["Plan the move"]);
  for (const name of ["Bea", "Cy"])
    await client.request("agent/create", { name });
  const { chat, editor, title, transcript } = parts(window);
  const more = chat.getByRole("button", { name: "More", exact: true });
  const act = async (item: string, confirm: string) => {
    await more.click();
    await window.getByRole("menuitem", { name: item }).click();
    await window.getByRole("button", { name: confirm, exact: true }).click();
  };

  const reset = await profile.holdReplies(["agent/resetChat"]);
  await act("Reset chat…", "Reset chat");
  await expect(transcript).not.toContainText("Plan the move");
  await expect(editor).toBeFocused();
  await window.keyboard.press("Tab");
  await choiceSurvives(window, reset.release);

  // Archive keeps the chat and its More, as Hide does.
  await agentRow(window, "Bea").getByRole("button").first().click();
  await expect(title).toHaveText("Bea");
  await act("Archive agent…", "Archive agent");
  await expect(
    chat.getByRole("button", { name: "Restore agent" }),
  ).toBeVisible();
  await expect(more).toBeFocused();

  await agentRow(window, "Cy").getByRole("button").first().click();
  await expect(title).toHaveText("Cy");
  const remove = await profile.holdReplies(["agent/delete"]);
  await act("Delete agent…", "Delete agent");
  await expect(title).toHaveText("Assistant");
  await expect(title).toBeFocused();
  await window.keyboard.press("Tab");
  await choiceSurvives(window, remove.release);
});

test("Hide from list gives focus to New agent as the row or tile goes", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  await client.request("agent/create", { name: "Bea" });
  await client.request("agent/create", { name: "Cy" });
  const window = await profile.launch({ host });
  const { sidebar, editor } = parts(window);
  const newAgent = sidebar.getByRole("button", { name: "New agent" });
  const answer = await profile.holdReplies(["agent/update"]);
  await sidebar.getByRole("button", { name: "Actions for Bea" }).click();
  await window.getByRole("menuitem", { name: "Hide from list" }).click();
  await expect(agentRow(window, "Bea")).toHaveCount(0);
  await expect(newAgent).toBeFocused();

  await profile.chooseMenuItem("Collapse agents list");
  await expect(
    sidebar.getByRole("button", { name: "Actions for Cy" }),
  ).toHaveCount(0);
  const tile = sidebar.getByRole("button", { name: /^Cy,/ });
  await tile.press("Shift+F10");
  await window.getByRole("menuitem", { name: "Hide from list" }).press("Enter");
  await expect(tile).toHaveCount(0);
  await expect(newAgent).toBeFocused();
  await editor.click();
  await choiceSurvives(window, answer.release);
});

// With reduced motion the menu goes at once and gives focus back to its opener on a timer, so the
// row can go before that, with focus on nothing: the row still held it.
const hideFrom: {
  from: string;
  open: (window: Page) => Promise<void>;
  choose: (item: Locator) => Promise<void>;
}[] = [
  {
    from: "the row's Actions, by mouse",
    open: (window) =>
      parts(window)
        .sidebar.getByRole("button", { name: "Actions for Bea" })
        .click(),
    choose: (item) => item.click(),
  },
  {
    from: "the row's Actions, by keyboard",
    open: (window) =>
      parts(window)
        .sidebar.getByRole("button", { name: "Actions for Bea" })
        .press("Enter"),
    choose: (item) => item.press("Enter"),
  },
  {
    from: "the row's right-click menu",
    open: (window) =>
      agentRow(window, "Bea")
        .getByRole("button")
        .first()
        .click({ button: "right" }),
    choose: (item) => item.click(),
  },
  {
    from: "the row's Shift+F10 menu",
    open: (window) =>
      agentRow(window, "Bea").getByRole("button").first().press("Shift+F10"),
    choose: (item) => item.press("Enter"),
  },
  {
    from: "the collapsed list's tile, right-clicked",
    open: async (window) => {
      await window
        .getByRole("button", { name: "Collapse the agents list" })
        .click();
      await window
        .getByRole("button", { name: /^Bea,/ })
        .click({ button: "right" });
    },
    choose: (item) => item.click(),
  },
  {
    from: "the collapsed list's tile, by Shift+F10",
    open: async (window) => {
      await window
        .getByRole("button", { name: "Collapse the agents list" })
        .click();
      await window.getByRole("button", { name: /^Bea,/ }).press("Shift+F10");
    },
    choose: (item) => item.press("Enter"),
  },
  {
    from: "a narrow window's sidebar, by mouse",
    open: async (window) => {
      await window.setViewportSize({ width: 700, height: 800 });
      await window.getByRole("button", { name: "Open sidebar" }).click();
      await window
        .getByRole("dialog", { name: "Agents" })
        .getByRole("button", { name: "Actions for Bea" })
        .click();
    },
    choose: (item) => item.click(),
  },
  {
    from: "a narrow window's sidebar, by keyboard",
    open: async (window) => {
      await window.setViewportSize({ width: 700, height: 800 });
      await window.getByRole("button", { name: "Open sidebar" }).click();
      await window
        .getByRole("dialog", { name: "Agents" })
        .getByRole("button", { name: "Actions for Bea" })
        .press("Enter");
    },
    choose: (item) => item.press("Enter"),
  },
];
for (const { from, open, choose } of hideFrom)
  test(`with reduced motion, Hide from list from ${from} gives focus to New agent`, async ({
    profile,
  }) => {
    const host = await profile.startHost();
    const client = await profile.hostClient();
    await client.request("agent/create", { name: "Bea" });
    const window = await profile.launch({ host });
    await window.emulateMedia({ reducedMotion: "reduce" });
    await open(window);
    await choose(window.getByRole("menuitem", { name: "Hide from list" }));
    await expect(window.getByRole("button", { name: /^Bea,/ })).toHaveCount(0);
    await expect(
      window.getByRole("button", { name: "New agent" }),
    ).toBeFocused();
  });

test("a thread deleted from its pane gives focus back to the chat as the pane goes, and its answer closes no pane opened since", async ({
  profile,
}) => {
  const { window, client, agent, ids } = await chatWith(profile, [
    "Plan the move",
    "Pack the books",
  ]);
  const [move, books] = ids as [string, string];
  await threadFrom(client, agent, move, "Book the movers");
  await threadFrom(client, agent, books, "Buy boxes");
  const { editor, pane, paneEditor, transcript } = parts(window);
  const open = async (title: string) => {
    await settled(transcript);
    await transcript.getByRole("button", { name: title }).click();
    await expect(pane).toBeVisible();
  };

  const answer = await profile.holdReplies(["thread/delete"]);
  await open("Book the movers");
  await pane.getByRole("button", { name: "Thread actions" }).click();
  await window.getByRole("menuitem", { name: "Delete thread…" }).click();
  await window
    .getByRole("button", { name: "Delete thread", exact: true })
    .click();
  // The pane, and the dialog with it, close as the host's event arrives.
  await expect(pane).toBeHidden();
  await expect(editor).toBeFocused();

  // Another thread opened, and typed in, before the answer stays open with its words.
  await open("Buy boxes");
  await paneEditor.click();
  await window.keyboard.type("draft");
  await choiceSurvives(window, answer.release);
  await expect(pane).toBeVisible();
  await window.keyboard.type("X");
  await expect(paneEditor).toHaveValue("draftX");
});

test("turning off a model gives focus to Show all, and paging brings each page’s first model into focus and view", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  await client.request("provider/setKey", {
    providerId: "openrouter",
    key: "sk-or-e2e",
  });
  const model = catalogue.find(({ endpoint }) => endpoint === "openrouter");
  if (model === undefined) throw new Error("no OpenRouter model");
  await client.request("model/setShown", {
    modelIds: [model.id],
    shown: true,
  });
  const window = await profile.launch({ host });
  await window.getByRole("button", { name: /profile and settings$/ }).click();
  await window.getByRole("menuitem", { name: /^Settings…/ }).click();
  const settings = window.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("tab", { name: "Models" }).click();
  const openRouter = settings.getByRole("region", { name: "OpenRouter" });

  const answer = await profile.holdReplies(["model/setShown"]);
  await openRouter.getByRole("switch", { name: model.displayName }).click();
  await expect(
    openRouter.getByRole("switch", { name: model.displayName }),
  ).toHaveCount(0);
  const showAll = openRouter.getByRole("button", { name: /^Show all/ });
  await expect(showAll).toBeFocused();
  const search = openRouter.getByRole("searchbox");
  await search.click();
  await choiceSurvives(window, answer.release);

  // Replacing a key sends the host's whole list. Give it over 200 models.
  const size = catalogue.length;
  try {
    catalogue.push(
      ...Array.from({ length: 200 }, (_, i) => ({
        ...model,
        id: `extra-${i}`,
        displayName: `${i < 60 ? "Ledger" : "Extra"} ${i}`,
      })),
    );
    await client.request("provider/setKey", {
      providerId: "openrouter",
      key: "e2e",
    });
  } finally {
    catalogue.length = size;
  }

  // Each page starts at its first new switch, including the page at the 200-row limit.
  await showAll.click();
  const more = openRouter.getByRole("button", { name: "Show 50 more" });
  for (const index of [50, 100, 150]) {
    await more.press("Enter");
    const first = openRouter.getByRole("switch").nth(index);
    await expect(first).toBeFocused();
    await expect(first).toBeInViewport({ ratio: 1 });
  }

  // The switches still take focus while a change is on its way.
  await search.fill("Ledger");
  await profile.holdSends("model/setShown");
  await openRouter.getByRole("switch").first().click();
  await openRouter.getByRole("button", { name: "Show 10 more" }).press("Enter");
  const first = openRouter.getByRole("switch", { name: "Ledger 50" });
  await expect(first).toBeDisabled();
  await expect(first).toBeFocused();
  await expect(first).toBeInViewport({ ratio: 1 });
});

/**
 * Record missed times for the daily routine, oldest first. A single restart would group all but the
 * newest missed times into one line, so it could never fill more than a page.
 */
async function missTimes(profile: Profile, agentId: string, count: number) {
  await profile.stopHost();
  const store = new Store(
    join(profile.root, "host", "runner.db"),
    () => {},
    () => {},
  );
  try {
    const [routine] = store.routines(agentId);
    if (!routine?.nextRunAt) throw new Error("no scheduled routine");
    for (let days = count; days > 0; days--)
      store.saveRun({
        id: `missed-${days}`,
        routineId: routine.id,
        at: routine.nextRunAt - days * 24 * 60 * 60 * 1000,
        status: "missed",
        missed: "off",
        result: null,
        threadId: null,
        turnId: null,
        message: null,
      });
  } finally {
    store.close();
  }
  return profile.startHost();
}

/**
 * All pages of the agent's missed runs. The routine runs daily in UTC, twelve hours from
 * now so it never comes due during the flow. `replies` are the runs' answers.
 */
async function missedHistory(
  profile: Profile,
  count: number,
  replies: string[],
) {
  const hour = (new Date().getUTCHours() + 12) % 24;
  const { window, client, agent } = await chatWith(profile, []);
  profile.model.replies.push(
    {
      toolCalls: [
        {
          name: "call_tool",
          arguments: {
            id: "save_routine",
            input: {
              name: "Reminders",
              instruction: "Remind me of overdue invoices.",
              when: `Every day at ${hour}:00`,
              schedule: `0 ${hour} * * *`,
              report: "every",
            },
          },
        },
      ],
    },
    { text: "I'll remind you every day." },
    ...replies.map((text) => ({ text })),
  );
  await sendFrom(client, agent.chatId, "Remind me every day.");
  const before = await connected(window);
  await missTimes(profile, agent.id, count);
  await connected(window, before);
  await parts(window).title.getByRole("button").click();
  const details = window.getByRole("dialog");
  const routines = details.getByRole("tab", { name: "Routines" });
  await routines.click();
  await details.getByRole("button", { name: /^Reminders/ }).click();
  const history = details.getByRole("region", { name: "Run history" });
  // Only at the history limit can a new run push the focused row out.
  const more = history.getByRole("button", { name: "Show more" });
  if (count > ROUTINE_RUNS_PAGE) {
    await expect(more).toBeVisible();
    await withPageFailure("runs", async () => {
      await more.press("Enter");
      await expect(history.getByRole("alert")).toBeInViewport({ ratio: 1 });
      await expect(more).toBeFocused();
      await expect(more).toBeInViewport({ ratio: 1 });
    });
  }
  for (let n = ROUTINE_RUNS_PAGE; n < count; n += ROUTINE_RUNS_PAGE) {
    await more.press("Enter");
    const first = history.getByRole("listitem").nth(n);
    await expect(first).toBeFocused();
    await expect(first).toBeInViewport({ ratio: 1 });
  }
  const runNow = history.getByRole("button", { name: "Run now" });
  await expect(runNow).toHaveCount(count);
  const focusedLine = history
    .getByRole("listitem")
    .and(window.locator(":focus"));
  return { window, routines, history, runNow, focusedLine };
}

test("Run now gives focus to the new run when it pushes the oldest missed time out of a full history", async ({
  profile,
}) => {
  const { runNow, focusedLine } = await missedHistory(
    profile,
    MAX_ROUTINE_RUNS,
    ["Reminded first.", "Next oldest completed."],
  );

  // The oldest: the run it starts pushes its line out, on the host's event.
  const answer = await profile.holdReplies(["routine/run"]);
  await runNow.last().click();
  await expect(runNow).toHaveCount(MAX_ROUTINE_RUNS - 1);
  await expect(focusedLine).toHaveCount(1);
  await answer.release();
  await expect(focusedLine).toContainText("Reminded first.");

  // The next oldest line shown by the app must still exist on the host.
  await runNow.last().click();
  await expect(focusedLine).toContainText("Next oldest completed.");
});

test("Run now gives focus to the new run when the missed line stays, unless the member moved on", async ({
  profile,
}) => {
  const { window, routines, history, runNow, focusedLine } =
    await missedHistory(profile, 2, ["Reminded first.", "Reminded second."]);
  await runNow.first().click();
  await expect(runNow).toHaveCount(1);
  await expect(history.getByRole("listitem")).toHaveCount(3);
  await expect(focusedLine).toContainText("Reminded first.");

  // The member who moved on before the run arrived keeps their place.
  const send = await profile.holdSends("routine/run");
  await runNow.click();
  await routines.click();
  await choiceSurvives(window, send);
  await expect(history.getByText("Reminded second.")).toBeVisible();
  await expect(routines).toBeFocused();
});

test("deleting a shared reply in chat keeps the dialog busy and returns focus to its branch", async ({
  profile,
}) => {
  const { window, client, agent, ids } = await chatWith(profile, [
    "Plan the move",
  ]);
  const [move] = ids as [string];
  await client.request("thread/start", {
    submissionId: crypto.randomUUID(),
    agentId: agent.id,
    text: "Move on Friday",
    parent: { threadId: agent.chatId, itemId: move },
    alsoToChat: true,
  });
  const { snapshot } = await client.request("thread/subscribe", {
    threadId: agent.chatId,
    afterSeq: null,
  });
  const copy = snapshot?.turns.at(-1)?.items[0];
  if (!copy) throw new Error("no reply in chat");
  await threadFrom(client, agent, copy.id, "Book the movers");
  const { transcript } = parts(window);
  const mine = transcript
    .getByRole("group", { name: "Message from You" })
    .filter({ hasText: "Book the movers" });
  await expect(mine).toContainText("Move on Friday");
  await (await toolbarOf(mine))
    .getByRole("button", { name: "More actions" })
    .click();
  await window.getByRole("menuitem", { name: "Delete message…" }).click();
  const answer = await profile.holdReplies(["message/delete"]);
  await window
    .getByRole("dialog", { name: "Delete this message?" })
    .getByRole("button", { name: "Delete message" })
    .click();
  // The dialog hides the chat from the accessibility tree until the host answers.
  await expect(window.getByRole("main", { includeHidden: true })).toContainText(
    "This message was deleted",
  );
  await expect(window.getByRole("button", { name: "Deleting…" })).toBeFocused();
  await answer.release();
  await expect(
    mine.getByRole("button", { name: "Book the movers" }),
  ).toBeFocused();
});
