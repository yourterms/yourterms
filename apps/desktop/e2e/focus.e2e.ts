// Focus the app moves for an action goes as the thing that held it disappears, in the same update,
// and never because the host's answer arrived (`focus.ts`): a dialog, row or pane can go on the
// host's event well before its answer. Each flow holds the answer, checks focus reached its
// destination as the thing went, before the answer; then has the member put focus elsewhere, by a
// click, a key or a script's focus call as assistive technology makes, and checks that survives
// the answer.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Locator, Page } from "@playwright/test";
import {
  agentRow,
  caughtUp,
  connected,
  expect,
  type Profile,
  parts,
  sendFrom,
  test,
  threadFrom,
  toolbarOf,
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

test("a thread deleted from the Threads page gives focus to the row left as its row goes", async ({
  profile,
}) => {
  const { window, client, agent, ids } = await chatWith(profile, [
    "Plan the move",
    "Pack the books",
    "Pack the plates",
  ]);
  const [move, books, plates] = ids as [string, string, string];
  await threadFrom(client, agent, move, "Book the movers");
  await threadFrom(client, agent, books, "Buy boxes");
  await threadFrom(client, agent, plates, "Label the boxes");
  const { chat } = parts(window);
  const tab = chat.getByRole("tab", { name: /^Threads/ });
  await tab.click();
  const page = chat.getByRole("region", { name: "Threads" });
  const row = (title: string) =>
    page.getByRole("button", { name: new RegExp(`^${title}`) });
  const remove = async (title: string) => {
    await page.getByRole("button", { name: `Actions for ${title}` }).click();
    await window.getByRole("menuitem", { name: "Delete thread…" }).click();
    await window
      .getByRole("dialog", { name: /^Delete/ })
      .getByRole("button", { name: "Delete thread" })
      .click();
    await expect(row(title)).toHaveCount(0);
  };

  await remove("Book the movers");
  await expect(
    page
      .getByRole("button", { name: /^(Buy boxes|Label the boxes)/ })
      .and(window.locator(":focus")),
  ).toHaveCount(1);

  let answer = await profile.holdReplies(["thread/delete"]);
  await remove("Buy boxes");
  await expect(row("Label the boxes")).toBeFocused();
  await answer.release();

  // The last row's destination is the tab; the member's Shift+Tab after it is theirs.
  answer = await profile.holdReplies(["thread/delete"]);
  await remove("Label the boxes");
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
  // From the keyboard, as then the sidebar's own dialog takes focus as the row goes.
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

  const archive = await profile.holdReplies(["agent/update"]);
  await act("Cy", "Archive agent…", "Archive agent");
  await expect(newAgent).toBeFocused();
  await archive.release();

  const remove = await profile.holdReplies(["agent/delete"]);
  await act("Dee", "Delete agent…", "Delete agent");
  await expect(newAgent).toBeFocused();
  await window.keyboard.press("Shift+Tab");
  await choiceSurvives(window, remove.release);
});

test("Reset chat and Delete agent in the chat's header give focus to the chat that follows as the old one goes", async ({
  profile,
}) => {
  const { window, client } = await chatWith(profile, ["Plan the move"]);
  await client.request("agent/create", { name: "Bea" });
  const { chat, editor, title, transcript } = parts(window);
  const act = async (item: string, confirm: string) => {
    await chat.getByRole("button", { name: "More", exact: true }).click();
    await window.getByRole("menuitem", { name: item }).click();
    await window.getByRole("button", { name: confirm, exact: true }).click();
  };

  const reset = await profile.holdReplies(["agent/resetChat"]);
  await act("Reset chat…", "Reset chat");
  await expect(transcript).not.toContainText("Plan the move");
  await expect(editor).toBeFocused();
  await window.keyboard.press("Tab");
  await choiceSurvives(window, reset.release);

  await agentRow(window, "Bea").getByRole("button").first().click();
  await expect(title).toHaveText("Bea");
  const remove = await profile.holdReplies(["agent/delete"]);
  await act("Delete agent…", "Delete agent");
  await expect(title).toHaveText("Assistant");
  await expect(title).toBeFocused();
  await window.keyboard.press("Tab");
  await choiceSurvives(window, remove.release);
});

test("Hide from list gives focus to New agent as the agent's row goes", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  await client.request("agent/create", { name: "Bea" });
  const window = await profile.launch({ host });
  const { sidebar, editor } = parts(window);
  const answer = await profile.holdReplies(["agent/update"]);
  await sidebar.getByRole("button", { name: "Actions for Bea" }).click();
  await window.getByRole("menuitem", { name: "Hide from list" }).click();
  await expect(agentRow(window, "Bea")).toHaveCount(0);
  await expect(
    sidebar.getByRole("button", { name: "New agent" }),
  ).toBeFocused();
  await editor.click();
  await choiceSurvives(window, answer.release);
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
  const open = async (text: string) => {
    const message = transcript
      .getByRole("group", { name: "Message from You" })
      .filter({ hasText: text });
    await (await toolbarOf(message))
      .getByRole("button", { name: /thread/ })
      .click();
    await expect(pane).toBeVisible();
  };

  const answer = await profile.holdReplies(["thread/delete"]);
  await open("Plan the move");
  await pane.getByRole("button", { name: "Thread actions" }).click();
  await window.getByRole("menuitem", { name: "Delete thread…" }).click();
  await window
    .getByRole("button", { name: "Delete thread", exact: true })
    .click();
  // The pane, and the dialog with it, close as the host's event arrives.
  await expect(pane).toBeHidden();
  await expect(editor).toBeFocused();

  // Another thread opened, and typed in, before the answer stays open with its words.
  await open("Pack the books");
  await paneEditor.click();
  await window.keyboard.type("draft");
  await choiceSurvives(window, answer.release);
  await expect(pane).toBeVisible();
  await window.keyboard.type("X");
  await expect(paneEditor).toHaveValue("draftX");
});

test("a model turned off where only the models on show gives focus to Show all as its row goes", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  await client.request("provider/setKey", {
    providerId: "openrouter",
    key: "sk-or-e2e",
  });
  const listed = (await client.request("model/list", {})).models.filter(
    ({ provider }) => provider.id === "openrouter",
  );
  const [model] = listed;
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
  await expect(
    openRouter.getByRole("button", { name: /^Show all/ }),
  ).toBeFocused();
  await openRouter.getByRole("searchbox").click();
  await choiceSurvives(window, answer.release);
});

/**
 * Stops the host, moves the routine's next time back to `at`, as if the host had been off since,
 * and starts it again, which records each time missed as a line of the run history.
 */
async function missTimes(profile: Profile, at: number) {
  await profile.stopHost();
  const db = new DatabaseSync(join(profile.root, "host", "runner.db"));
  db.prepare("UPDATE routines SET next_at = ?").run(at);
  db.close();
  return profile.startHost();
}

test("Run now on a missed time gives focus to its run's line as its button goes", async ({
  profile,
}) => {
  // Daily at the hour twelve hours from now, in the host's time zone, which is this process's:
  // the newest time missed is half a day old, so the host never runs it as one just missed.
  const now = new Date();
  const hour = (now.getHours() + 12) % 24;
  const newest = new Date(now);
  newest.setHours(hour, 0, 0, 0);
  if (newest > now) newest.setDate(newest.getDate() - 1);
  const first = new Date(newest);
  first.setDate(first.getDate() - 2);
  const { window, client, agent } = await chatWith(profile, []);
  profile.model.replies.push(
    {
      toolCalls: [
        {
          name: "save_routine",
          arguments: {
            name: "Reminders",
            instruction: "Remind me of overdue invoices.",
            when: `Every day at ${hour}:00`,
            schedule: `0 ${hour} * * *`,
            report: "every",
          },
        },
      ],
    },
    { text: "I'll remind you every day." },
    { text: "Reminded." },
    { text: "Reminded again." },
  );
  await sendFrom(client, agent.chatId, "Remind me every day.");
  const before = await connected(window);
  await missTimes(profile, first.getTime());
  await connected(window, before);
  await parts(window).title.getByRole("button").click();
  const details = window.getByRole("dialog");
  const routines = details.getByRole("tab", { name: "Routines" });
  await routines.click();
  await details.getByRole("button", { name: /^Reminders/ }).click();
  const history = details.getByRole("region", { name: "Run history" });
  const runNow = history.getByRole("button", { name: "Run now" });
  await expect(runNow).toHaveCount(3);
  const focusedLine = history
    .getByRole("listitem")
    .and(window.locator(":focus"));

  // The run it starts arrives on the host's event, its button going with it.
  const answer = await profile.holdReplies(["routine/run"]);
  await runNow.first().click();
  await expect(runNow).toHaveCount(2);
  await expect(focusedLine).toHaveCount(1);
  await answer.release();
  await expect(focusedLine).toContainText("Reminded.");

  // The member who moved on before the run arrived keeps their place.
  const send = await profile.holdSends("routine/run");
  await runNow.first().click();
  await routines.click();
  await choiceSurvives(window, send);
  await expect(runNow).toHaveCount(1);
});
