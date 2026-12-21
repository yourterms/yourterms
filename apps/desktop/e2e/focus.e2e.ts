// Focus the app moves when the host answers an action: to where the member can go on from, as what
// held focus went, unless the member has moved focus themselves since confirming (`focus.ts`). The
// answer can come seconds after what the action changed shows, and meanwhile the app parks focus
// on a tab or a dialog, which is not the member's choice. Each flow holds the host's answer, has
// the member click or tab elsewhere, and checks their choice survives the answer; and checks that
// without them focus lands where it should.

import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Page } from "@playwright/test";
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
 * Releases the host's held answer `release` once the member's own input has put focus somewhere,
 * and checks that once the answer has reached the window focus is still there.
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

/** The first agent's chat with the member's message `text` in it, and a client on the host. */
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

test("a message deleted before the host answers leaves focus in the message box the member clicked", async ({
  profile,
}) => {
  const { window } = await chatWith(profile, ["My card PIN is 9921"]);
  const { editor, transcript } = parts(window);
  const mine = transcript.getByRole("group", { name: "Message from You" });
  await (await toolbarOf(mine))
    .getByRole("button", { name: "More actions" })
    .click();
  await window.getByRole("menuitem", { name: "Delete message…" }).click();
  const answer = await profile.holdReplies(["message/delete"]);
  await window
    .getByRole("dialog", { name: "Delete this message?" })
    .getByRole("button", { name: "Delete message" })
    .click();
  // The message, and the dialog with it, go as the deletion's event arrives.
  await expect(transcript).not.toContainText("9921");
  await editor.click();
  await choiceSurvives(window, answer.release);
});

test("a thread deleted from the Threads page gives focus to the row left, also with the answer late, unless the member moved it", async ({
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
  await chat.getByRole("tab", { name: /^Threads/ }).click();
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
  };

  await remove("Book the movers");
  await expect(row("Book the movers")).toHaveCount(0);
  await expect(
    page
      .getByRole("button", { name: /^(Buy boxes|Label the boxes)/ })
      .and(window.locator(":focus")),
  ).toHaveCount(1);

  // The app parks focus on the Threads tab while the answer is on its way; that is not the
  // member's choice, so the answer still moves it to the row left.
  let answer = await profile.holdReplies(["thread/delete"]);
  await remove("Buy boxes");
  await expect(row("Buy boxes")).toHaveCount(0);
  await answer.release();
  await expect(row("Label the boxes")).toBeFocused();

  // The member's Shift+Tab before the answer is theirs.
  answer = await profile.holdReplies(["thread/delete"]);
  await remove("Label the boxes");
  await expect(row("Label the boxes")).toHaveCount(0);
  await window.keyboard.press("Shift+Tab");
  await choiceSurvives(window, answer.release);
});

test("in a narrow window's sidebar, an agent deleted or archived gives focus to New agent, also with the answer late, unless the member moved it", async ({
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
    // The row, and the dialog with it, go as the host's event arrives; meanwhile the sidebar's own
    // dialog holds focus, which is not the member's choice.
    await expect(agentRow(window, name)).toHaveCount(0);
  };

  await act("Bea", "Delete agent…", "Delete agent");
  await expect(newAgent).toBeFocused();

  const archive = await profile.holdReplies(["agent/update"]);
  await act("Cy", "Archive agent…", "Archive agent");
  await archive.release();
  await expect(newAgent).toBeFocused();

  const remove = await profile.holdReplies(["agent/delete"]);
  await act("Dee", "Delete agent…", "Delete agent");
  await window.keyboard.press("Shift+Tab");
  await choiceSurvives(window, remove.release);
});

test("Reset chat and Delete agent in the chat's header give focus to the chat that follows, unless the member moved it before the answer", async ({
  profile,
}) => {
  const { window, client } = await chatWith(profile, ["Plan the move"]);
  for (const name of ["Bea", "Cy"])
    await client.request("agent/create", { name });
  const { chat, editor, title, transcript } = parts(window);
  const act = async (item: string, confirm: string) => {
    await chat.getByRole("button", { name: "More", exact: true }).click();
    await window.getByRole("menuitem", { name: item }).click();
    await window.getByRole("button", { name: confirm, exact: true }).click();
  };

  const reset = await profile.holdReplies(["agent/resetChat"]);
  await act("Reset chat…", "Reset chat");
  // The emptied chat, with no dialog, shows as the host's event arrives.
  await expect(transcript).not.toContainText("Plan the move");
  await window.keyboard.press("Tab");
  await choiceSurvives(window, reset.release);
  await act("Reset chat…", "Reset chat");
  await expect(editor).toBeFocused();

  await agentRow(window, "Bea").getByRole("button").first().click();
  await expect(title).toHaveText("Bea");
  await act("Delete agent…", "Delete agent");
  await expect(title).toHaveText("Assistant");
  await expect(title).toBeFocused();

  await agentRow(window, "Cy").getByRole("button").first().click();
  await expect(title).toHaveText("Cy");
  const remove = await profile.holdReplies(["agent/delete"]);
  await act("Delete agent…", "Delete agent");
  await expect(title).toHaveText("Assistant");
  await window.keyboard.press("Tab");
  await choiceSurvives(window, remove.release);
});

test("Hide from list gives focus to New agent, unless the member moved it before the answer", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  for (const name of ["Bea", "Cy"])
    await client.request("agent/create", { name });
  const window = await profile.launch({ host });
  const { sidebar, editor } = parts(window);
  const hide = async (name: string) => {
    await sidebar.getByRole("button", { name: `Actions for ${name}` }).click();
    await window.getByRole("menuitem", { name: "Hide from list" }).click();
    await expect(agentRow(window, name)).toHaveCount(0);
  };

  await hide("Bea");
  await expect(
    sidebar.getByRole("button", { name: "New agent" }),
  ).toBeFocused();

  const answer = await profile.holdReplies(["agent/update"]);
  await hide("Cy");
  await editor.click();
  await choiceSurvives(window, answer.release);
});

test("a thread deleted from its pane gives focus back to the chat, unless the member moved it before the answer", async ({
  profile,
}) => {
  const { window, client, agent, ids } = await chatWith(profile, [
    "Plan the move",
    "Pack the books",
  ]);
  const [move, books] = ids as [string, string];
  await threadFrom(client, agent, move, "Book the movers");
  await threadFrom(client, agent, books, "Buy boxes");
  const { editor, pane, transcript } = parts(window);
  const remove = async (text: string) => {
    const message = transcript
      .getByRole("group", { name: "Message from You" })
      .filter({ hasText: text });
    await (await toolbarOf(message))
      .getByRole("button", { name: /thread/ })
      .click();
    await pane.getByRole("button", { name: "Thread actions" }).click();
    await window.getByRole("menuitem", { name: "Delete thread…" }).click();
    await window
      .getByRole("button", { name: "Delete thread", exact: true })
      .click();
    // The pane, and the dialog with it, close as the host's event arrives.
    await expect(pane).toBeHidden();
  };

  await remove("Plan the move");
  await expect(editor).toBeFocused();

  const answer = await profile.holdReplies(["thread/delete"]);
  await remove("Pack the books");
  await window.keyboard.press("Tab");
  await choiceSurvives(window, answer.release);
});

test("a model turned off where only the models on show gives focus to Show all, unless the member moved it before the answer", async ({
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
  const [first, second] = listed;
  if (first === undefined || second === undefined)
    throw new Error("no OpenRouter models");
  await client.request("model/setShown", {
    modelIds: [first.id, second.id],
    shown: true,
  });
  const window = await profile.launch({ host });
  await window.getByRole("button", { name: /profile and settings$/ }).click();
  await window.getByRole("menuitem", { name: /^Settings…/ }).click();
  const settings = window.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("tab", { name: "Models" }).click();
  const openRouter = settings.getByRole("region", { name: "OpenRouter" });
  const turnOff = async (name: string) => {
    await openRouter.getByRole("switch", { name }).click();
    await expect(openRouter.getByRole("switch", { name })).toHaveCount(0);
  };

  await turnOff(first.displayName);
  await expect(
    openRouter.getByRole("button", { name: /^Show all/ }),
  ).toBeFocused();

  const answer = await profile.holdReplies(["model/setShown"]);
  await turnOff(second.displayName);
  await openRouter.getByRole("searchbox").click();
  await choiceSurvives(window, answer.release);
});

/**
 * Stops the host, moves the routines' next time three weeks back, as if the host had been off
 * since, and starts it again, which records each time missed as a line of the run history.
 */
async function missTimes(profile: Profile) {
  await profile.stopHost();
  const db = new DatabaseSync(join(profile.root, "host", "runner.db"));
  db.prepare("UPDATE routines SET next_at = ?").run(
    Date.now() - 21 * 24 * 60 * 60 * 1000,
  );
  db.close();
  return profile.startHost();
}

test("Run now on a missed time gives focus to its run's line, unless the member moved it before the answer", async ({
  profile,
}) => {
  const { window, client, agent } = await chatWith(profile, []);
  profile.model.replies.push(
    {
      toolCalls: [
        {
          name: "save_routine",
          arguments: {
            name: "Reminders",
            instruction: "Remind me of overdue invoices.",
            when: "Every Monday at 9:00",
            schedule: "0 9 * * 1",
            report: "every",
          },
        },
      ],
    },
    { text: "Every Monday at 9:00 I'll remind you." },
    { text: "Reminded." },
    { text: "Reminded again." },
  );
  await sendFrom(client, agent.chatId, "Every Monday at 9, remind me.");
  const before = await connected(window);
  await missTimes(profile);
  await connected(window, before);
  const { title } = parts(window);
  await title.getByRole("button").click();
  const details = window.getByRole("dialog");
  const routines = details.getByRole("tab", { name: "Routines" });
  await routines.click();
  await details.getByRole("button", { name: /^Reminders/ }).click();
  const history = details.getByRole("region", { name: "Run history" });
  const runNow = history.getByRole("button", { name: "Run now" });
  // Each missed Monday is a line of its own.
  await expect(runNow).toHaveCount(3);

  await runNow.first().click();
  const focused = history.getByRole("listitem").and(window.locator(":focus"));
  await expect(focused).toContainText("Reminded.");

  const answer = await profile.holdSends("routine/run");
  await runNow.first().click();
  await routines.click();
  await choiceSurvives(window, answer);
});
