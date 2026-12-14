// The agents-only app and its agent rows against an agent host with plain-process computers and
// the stand-in model: the app opens on the primary agent's one chat, New message's To: field shows
// the chosen agent's chat and adds to it, the list keeps the primary agent first and orders the
// others by their latest activity with their statuses, and an agent can be made primary, hidden,
// archived and deleted.
import type { Page } from "@playwright/test";
import {
  agentRow,
  createAgent,
  expect,
  expectReplyComplete,
  parts,
  test,
} from "./app.ts";

/** The rows of the list of agents, in the order shown. */
function rows(window: Page) {
  return window
    .getByRole("navigation", { name: "Agents" })
    .getByRole("listitem");
}

/** The button of an agent's row, named by its name, statuses, time and preview. */
function rowButton(window: Page, name: string) {
  return rows(window).filter({ hasText: name }).getByRole("button").first();
}

async function agentMenu(window: Page, name: string, item: string) {
  await window
    .getByRole("navigation", { name: "Agents" })
    .getByRole("button", { name: `Actions for ${name}` })
    .click();
  await window.getByRole("menuitem", { name: item }).click();
  // The menu fades out before the next one opens, so only one is found.
  await expect(window.getByRole("menu")).toHaveCount(0);
}

test("the app opens on the primary agent's empty chat, whose starter choice sends, has no local view, and the row shows the reply as plain text", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host });
  const { title, transcript, userMessages } = parts(window);

  await expect(title).toHaveText("Assistant");
  await expect(window.getByRole("navigation", { name: "Views" })).toHaveCount(
    0,
  );
  await expect(window.getByRole("button", { name: "Local" })).toHaveCount(0);
  const starters = window.getByRole("region", {
    name: "What should Assistant help you with?",
  });
  // A reply in Markdown, whose row shows its plain text, taken from the whole reply.
  const phrase = "Your week has three fixed meetings";
  profile.model.replies.push({
    text: `**${phrase}**\n\n- Monday: the team\n- Friday: the board\n\n\`\`\`text\nagenda.txt\nnotes.txt\n\`\`\`\n\nSee [the calendar](https://example.com/${"c".repeat(240)}).\n\nThat is the whole reply.`,
  });
  await starters.getByRole("button", { name: /Help me plan my week/ }).click();

  await expect(userMessages).toHaveCount(1);
  await expect(transcript).toContainText("Help me plan my week");
  await expectReplyComplete(window);
  await expect(starters).toHaveCount(0);
  await expect(agentRow(window, "Assistant")).toContainText(
    `${phrase} Monday: the team Friday: the board agenda.txt See the calendar.`,
  );
});

test("New message starts on the primary agent, its To: field shows the chosen agent's chat and the message joins it, and the list keeps the primary first, orders the others and shows their statuses", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host });
  const { editor, title, transcript, userMessages } = parts(window);
  // The To: line shows the agent the message goes to; its field finds another.
  const to = window.getByRole("group", { name: "To:" });
  const find = window.getByRole("combobox", { name: "Find an agent" });
  const newMessage = window.getByRole("button", { name: /New message/ });

  await createAgent(window, "Writer");
  await createAgent(window, "Researcher");
  await editor.fill("First for Researcher");
  await editor.press("Enter");
  await expectReplyComplete(window);
  // The primary agent first, with its star, then the latest activity first: the new agent's chat,
  // with its last message.
  await expect(rows(window).first()).toContainText("Assistant");
  await expect(rowButton(window, "Assistant")).toHaveAccessibleName(
    /Primary agent/,
  );
  await expect(rows(window).nth(1)).toContainText("Researcher");
  await expect(rows(window).nth(1)).toContainText("That is the whole reply.");
  await expect(rows(window).nth(2)).toContainText("Writer");

  // New message opens on the primary agent, whose chat shows below the To: field, and the message
  // box takes focus from the sidebar's button.
  await newMessage.click();
  await expect(to).toContainText("Assistant");
  await expect(editor).toBeFocused();
  await expect(
    window.getByRole("region", {
      name: "What should Assistant help you with?",
    }),
  ).toBeVisible();
  // While the member looks for another agent the message waits; choosing one shows its chat at
  // once, so the message joins that conversation, and the list marks that agent as shown.
  await editor.fill("A draft for Assistant");
  await find.fill("Res");
  const send = window.getByRole("button", { name: "Send", exact: true });
  await expect(send).toHaveAttribute("aria-disabled", "true");
  // A click on Send while the choice is pending leaves the field, and still sends nothing. Forced,
  // since Playwright waits for a button marked aria-disabled; the mouse still presses it.
  await send.click({ force: true });
  await expect(send).toHaveAttribute("aria-disabled", "true");
  await expect(transcript).not.toContainText("A draft for Assistant");
  await find.press("Enter");
  await expect(to).toContainText("Researcher");
  await expect(transcript).toContainText("First for Researcher");
  // The recipient is a chip: Backspace in the empty field selects it and a second removes
  // it, which shows no agent's chat until another is chosen.
  await find.press("Backspace");
  await find.press("Backspace");
  await expect(
    to.getByRole("button", { name: "Remove Researcher" }),
  ).toHaveCount(0);
  await expect(transcript).not.toContainText("First for Researcher");
  // What is written without a recipient is its own draft, and goes with the agent chosen next.
  await editor.fill("For whoever");
  await find.fill("Res");
  await find.press("Enter");
  await expect(transcript).toContainText("First for Researcher");
  await expect(editor).toHaveValue("For whoever");
  // A name no agent has says so under the field.
  await find.fill("Zebra");
  await expect(to).toContainText("No agents found.");
  await find.press("Escape");
  await expect(newMessage).toHaveAttribute("aria-pressed", "false");
  await expect(
    rows(window).filter({ hasText: "Researcher" }).getByRole("button").first(),
  ).toHaveAttribute("aria-current", "page");
  await editor.fill("Second for Researcher");
  await editor.press("Enter");
  await expect(to).toHaveCount(0);
  await expect(title).toHaveText("Researcher");
  await expect(userMessages).toHaveCount(2);
  await expectReplyComplete(window);

  // While another agent is shown, a working agent's row shows the turning ring after its name
  // and says it in words to screen readers, and its reply leaves it unread until it is
  // opened again.
  profile.model.msPerWord = 150;
  await editor.fill("Third for Researcher");
  await editor.press("Enter");
  await expect(transcript).toContainText("Here is a reply");
  await rowButton(window, "Assistant").click();
  await expect(title).toHaveText("Assistant");
  await expect(rowButton(window, "Researcher")).toHaveAccessibleName(
    /Working…/,
  );
  await expect(rowButton(window, "Researcher")).toHaveAccessibleName(/Unread/);
  await expect(rowButton(window, "Researcher")).not.toHaveAccessibleName(
    /Working…/,
  );
  await rowButton(window, "Researcher").click();
  await expect(title).toHaveText("Researcher");
  await expect(rowButton(window, "Researcher")).not.toHaveAccessibleName(
    /Unread/,
  );
  profile.model.msPerWord = 0;

  // Mark as unread keeps the shown agent unread until the member leaves it.
  await agentMenu(window, "Researcher", "Mark as unread");
  await expect(rowButton(window, "Researcher")).toHaveAccessibleName(/Unread/);

  // Pinned agents come next after the primary, whatever their activity, and say so.
  await agentMenu(window, "Writer", "Pin");
  await expect(rows(window).nth(1)).toContainText("Writer");
  await expect(rowButton(window, "Writer")).toHaveAccessibleName(/Pinned/);

  // The primary agent cannot be hidden, archived or deleted until another is primary, and has no
  // Pin, since it leads the list already.
  await window
    .getByRole("navigation", { name: "Agents" })
    .getByRole("button", { name: "Actions for Assistant" })
    .click();
  for (const item of ["Hide from list", "Archive agent…", "Delete agent…"])
    await expect(window.getByRole("menuitem", { name: item })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  await expect(window.getByRole("menuitem", { name: "Pin" })).toHaveCount(0);
  // The reason sits under Hide from list, and every item it covers names it, so the keyboard
  // reaches each and a screen reader reads why.
  const hide = window.getByRole("menuitem", { name: "Hide from list" });
  await expect(hide).toHaveAccessibleDescription(
    "Make another agent primary first.",
  );
  await expect(
    window.getByRole("menuitem", { name: "Delete agent…" }),
  ).toHaveAccessibleDescription("Make another agent primary first.");
  // The arrows reach it after the details' tabs and Mark as unread.
  for (const item of [
    "Agent settings…",
    "Routines…",
    "Connections…",
    "Memory…",
    "Skills…",
    "Mark as unread",
    "Hide from list",
  ]) {
    await window.keyboard.press("ArrowDown");
    await expect(window.getByRole("menuitem", { name: item })).toBeFocused();
  }
  // Choosing it does nothing and leaves the menu open.
  await window.keyboard.press("Enter");
  await expect(hide).toBeVisible();
  await window.keyboard.press("Escape");
  await expect(window.getByRole("menu")).toHaveCount(0);

  // Another primary: it leads the list, and New message (Ctrl+N here) starts on it.
  await agentMenu(window, "Researcher", "Make primary agent");
  await expect(rows(window).first()).toContainText("Researcher");
  await expect(rowButton(window, "Researcher")).toHaveAccessibleName(
    /Primary agent/,
  );
  await expect(rowButton(window, "Assistant")).not.toHaveAccessibleName(
    /Primary agent/,
  );
  await window.keyboard.press("Control+n");
  await expect(to).toContainText("Researcher");
  await window.getByRole("button", { name: "Close new message" }).click();
  await expect(to).toHaveCount(0);
});

test("an agent is hidden, archived and deleted, each saying first what it leaves behind", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host });
  const { editor, title } = parts(window);
  const sidebar = window.getByRole("navigation", { name: "Agents" });
  await createAgent(window, "Archivist");
  await editor.fill("Keep this");
  await editor.press("Enter");
  await expectReplyComplete(window);

  // Hidden at once, as Show in list undoes it: out of the list, under Hidden at its end.
  await agentMenu(window, "Archivist", "Hide from list");
  await expect(window.getByRole("dialog")).toHaveCount(0);
  await expect(rows(window).filter({ hasText: "Archivist" })).toHaveCount(0);
  await sidebar.getByRole("button", { name: "Hidden (1)" }).click();
  await expect(rows(window).filter({ hasText: "Archivist" })).toHaveCount(1);
  await agentMenu(window, "Archivist", "Show in list");
  await expect(sidebar.getByRole("button", { name: "Hidden (1)" })).toHaveCount(
    0,
  );

  // Archived: its chat stays, taking no new messages, until Restore agent.
  await agentMenu(window, "Archivist", "Archive agent…");
  await expect(window.getByRole("dialog")).toContainText(
    "its chat and threads take no new messages",
  );
  await window.getByRole("button", { name: "Archive agent" }).click();
  await sidebar.getByRole("button", { name: "Archived (1)" }).click();
  await rows(window)
    .filter({ hasText: "Archivist" })
    .getByRole("button")
    .first()
    .click();
  await expect(title).toHaveText("Archivist");
  await expect(parts(window).transcript).toContainText("Keep this");
  await expect(editor).toHaveCount(0);
  await window.getByRole("button", { name: "Restore agent" }).click();
  await expect(editor).toBeVisible();
  await expect(
    sidebar.getByRole("button", { name: "Archived (1)" }),
  ).toHaveCount(0);

  // Deleted, with what goes, for good.
  await agentMenu(window, "Archivist", "Delete agent…");
  await expect(window.getByRole("dialog")).toContainText(
    "This can’t be undone.",
  );
  await window.getByRole("button", { name: "Delete agent" }).click();
  await expect(rows(window).filter({ hasText: "Archivist" })).toHaveCount(0);
  await expect(title).toHaveText("Assistant");
});

// A reload whose replies never came showed a host without agents: an empty list and "Create an
// agent to start a chat", though the host had every agent.
test("until the host answers, the window shows its lists loading, never empty", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host });
  const sidebar = window.getByRole("navigation", { name: "Agents" });
  const chat = window.getByRole("main");
  const empty = /Create an agent|No agents|No messages yet|Nothing|match/;

  // The agents listed, their chats not yet: a row says nothing of its chat until it has come.
  let replies = await profile.holdReplies(["thread/list"]);
  await window.reload();
  await expect(agentRow(window, "Assistant")).toBeVisible();
  await expect(sidebar).not.toContainText("No messages yet");
  await replies.release();
  await expect(sidebar).toContainText("No messages yet");

  // No agents listed: the list, the chat, Activity, Search and Settings › Agents load.
  replies = await profile.holdReplies(["agent/list"]);
  await window.reload();
  await expect(sidebar).toContainText("Loading agents…");
  await expect(chat).toContainText("Loading agents…");
  await window
    .getByRole("navigation", { name: "Main" })
    .getByRole("button", { name: /^Activity/ })
    .click();
  const activity = window.getByRole("navigation", { name: "Activity" });
  await expect(activity).toContainText("Loading activity…");
  await window.keyboard.press("Control+k");
  await window
    .getByRole("combobox", { name: "Search agents, threads and messages" })
    .fill("Assistant");
  const search = window.getByRole("dialog");
  await expect(search).toContainText("Loading agents…");
  await expect(search).not.toContainText(empty);
  await window.keyboard.press("Escape");
  await profile.menuItem("Settings…", true);
  const settings = window.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("tab", { name: "Agents" }).click();
  await expect(settings.getByRole("status")).toHaveText("Loading agents…");
  await expect(settings.getByRole("checkbox")).toHaveCount(0);
  await window.keyboard.press("Escape");
  await expect(window.locator("body")).not.toContainText(empty);

  await replies.release();
  await expect(activity).not.toContainText("Loading");
});
