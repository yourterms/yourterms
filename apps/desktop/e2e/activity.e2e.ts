// The Activity tab, as Slack's Activity: a reply in a thread arrives while the member is elsewhere
// and shows with a count on the tab, newest first and unread until opened; opening it shows the
// thread in its pane beside the chat; what the member is looking at as it happens is never counted;
// and the read state holds across a host restart and follows another app's reads.
import type { Page } from "@playwright/test";
import {
  agentRow,
  arrival,
  connected,
  expect,
  firstAgent,
  hostProcess,
  parts,
  test,
  threadFrom,
} from "./app.ts";

/** The window's parts, with the rail's Agents and Activity and the Activity list. */
function withActivity(window: Page) {
  const rail = window.getByRole("navigation", { name: "Main" });
  return {
    ...parts(window),
    agentsTab: rail.getByRole("button", { name: /^Agents/ }),
    activityTab: rail.getByRole("button", { name: /^Activity/ }),
    activity: window.getByRole("navigation", { name: "Activity" }),
  };
}

test("a thread's reply that arrives while the member is elsewhere shows in Activity with a count, opens its thread in place, and stays read across a host restart", async ({
  profile,
}) => {
  const address = await profile.startHost();
  const client = await profile.hostClient();
  await client.request("agent/create", { name: "Researcher" });
  await client.close();
  // Long enough that the thread scrolls: opening the older row brings its reply back into view.
  const longReply = Array.from({ length: 50 }, (_, n) => `Line ${n}.`).join(
    "\n\n",
  );
  profile.model.replies.push(
    { text: "Here is the moving plan." },
    { text: "Shorter now." },
    { text: `The movers confirmed Friday.\n\n${longReply}` },
  );
  const window = await profile.launch({ host: address });
  const p = withActivity(window);
  await p.editor.fill("Plan the move");
  await p.editor.press("Enter");
  await expect(p.chat).toContainText("Here is the moving plan.");

  // A reply the member watches arrive in the thread is not counted.
  await p.chat
    .getByRole("button", { name: "Reply in thread", exact: true })
    .press("Enter");
  await p.paneEditor.fill("Make it shorter");
  await p.paneEditor.press("Enter");
  await expect(p.paneTranscript).toContainText("Shorter now.");
  await expect(p.activityTab).toHaveAccessibleName("Activity");

  // The next reply streams while the member opens another agent: it ends there, unseen.
  profile.model.msPerWord = 40;
  await p.paneEditor.fill("Ask the movers");
  await p.paneEditor.press("Enter");
  await expect(p.paneTranscript).toContainText("The movers confirmed");
  await agentRow(window, "Researcher").click();
  await expect(p.pane).toBeHidden();
  await expect(p.activityTab).toHaveAccessibleName("Activity 1 unread", {
    timeout: 15_000,
  });

  await p.activityTab.click();
  await expect(p.activityTab).toHaveAttribute("aria-current", "page");
  // Newest first: the reply missed, unread, then the one watched, which joined read.
  const rows = p.activity.getByRole("listitem");
  await expect(rows).toHaveCount(2);
  const row = rows.nth(0).getByRole("button");
  // Slack's row: what happened on top in the chat's words, then the sender with its
  // Agent label, the thread by its title (here its first line), and the reply.
  await expect(row).toContainText(
    /^Thread reply.*AssistantAgentin thread: Make it shorterThe movers confirmed Friday\./,
  );
  await expect(row).toHaveAccessibleName(/, Unread$/);
  await expect(rows.nth(1)).toContainText("Shorter now.");
  await expect(rows.nth(1).getByRole("button")).not.toHaveAccessibleName(
    /Unread/,
  );

  // Opened in place: the agent's chat with the thread beside it, and read.
  await row.click();
  await expect(
    p.chat.getByRole("heading", { name: "Assistant", level: 1 }),
  ).toBeVisible();
  await expect(p.paneTranscript).toContainText("The movers confirmed Friday.");
  // A New line marks where the replies the member had not read start.
  await expect(
    p.paneTranscript.getByText("New", { exact: true }),
  ).toBeVisible();
  await expect(p.activityTab).toHaveAccessibleName("Activity");
  await expect(row).not.toHaveAccessibleName(/Unread/);
  await expect(row).toHaveAttribute("aria-current", "true");

  // A host restart keeps it read.
  const before = await connected(window);
  await profile.stopHost();
  await profile.startHost();
  await connected(window, before);
  await expect(rows).toHaveCount(2);
  await expect(row).not.toHaveAccessibleName(/Unread/);
  await expect(p.activityTab).toHaveAccessibleName("Activity");

  // The older row opens the thread at its own reply, above the long one. The thread opened where
  // the member left it, at the long reply's start; scrolled to its end, the older reply is out
  // of view.
  const older = p.paneTranscript.getByText("Shorter now.");
  await p.paneTranscript.hover();
  await window.mouse.wheel(0, 100_000);
  await expect(older).not.toBeInViewport();
  await rows.nth(1).getByRole("button").click();
  await expect(older).toBeInViewport();
  await expect(rows.nth(1).getByRole("button")).toHaveAttribute(
    "aria-current",
    "true",
  );
});

test("in a narrow window the chat behind a thread is not seen: its card is counted, and its row closes the thread to show it", async ({
  profile,
}) => {
  const address = await profile.startHost();
  profile.model.replies.push(
    { text: "Here is the plan." },
    { text: "Shorter now." },
    {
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
    { text: "Tell me the day." },
  );
  const window = await profile.launch({ host: address });
  // Below 1,100 px the thread pane takes the chat's place.
  await window.setViewportSize({ width: 1000, height: 800 });
  const p = withActivity(window);
  await p.editor.fill("Plan the move");
  await p.editor.press("Enter");
  await expect(p.chat).toContainText("Here is the plan.");
  await p.chat
    .getByRole("button", { name: "Reply in thread", exact: true })
    .press("Enter");
  await p.paneEditor.fill("Make it shorter");
  await p.paneEditor.press("Enter");
  await expect(p.paneTranscript).toContainText("Shorter now.");
  await expect(p.chat).toBeHidden();

  // Another app asks in the chat, behind the thread.
  const other = await profile.hostClient();
  const agent = await firstAgent(other);
  await other.request("turn/start", {
    submissionId: crypto.randomUUID(),
    threadId: agent.chatId,
    text: "Ask me the day",
  });
  await expect(p.activityTab).toHaveAccessibleName("Activity 1 unread");

  await p.activityTab.click();
  const row = p.activity.getByRole("button", {
    name: /^Asked you a question, /,
  });
  await row.click();
  await expect(p.pane).toBeHidden();
  await expect(
    p.chat.getByRole("region", { name: "Question from the agent" }),
  ).toBeInViewport();
  await expect(p.activityTab).toHaveAccessibleName("Activity");
  await other.close();
});

test("an unread row and its thread line's unread dot survive a host restart, and another app's read reaches this one; Mark all as read", async ({
  profile,
}) => {
  const address = await profile.startHost();
  profile.model.replies.push(
    { text: "Here is the plan." },
    {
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
    { text: "I'll wait for your choice." },
    { text: "Friday it is." },
  );
  const window = await profile.launch({ host: address });
  const p = withActivity(window);
  await p.editor.fill("Plan the move");
  await p.editor.press("Enter");
  await expect(p.chat).toContainText("Here is the plan.");

  // Another app starts a thread on the message; this window never shows it.
  const other = await profile.hostClient();
  const agent = await firstAgent(other);
  const { snapshot } = await other.request("thread/subscribe", {
    threadId: agent.chatId,
    afterSeq: null,
  });
  const parent = snapshot?.turns[0]?.items.find(
    (item) => item.type === "agentMessage",
  );
  if (parent === undefined) throw new Error("no message");
  const pick = await threadFrom(other, agent, parent.id, "Pick a day with me");
  await other.close();
  await expect(p.activityTab).toHaveAccessibleName("Activity 2 unread");
  await p.activityTab.click();
  const rows = p.activity.getByRole("listitem");
  await expect(rows).toHaveCount(2);
  // Newest first: the reply after the question.
  await expect(rows.nth(0)).toContainText(
    /^Thread reply.*in thread: Pick a day with me/,
  );
  await expect(rows.nth(1)).toContainText(
    /^Asked you a question.*in thread: Pick a day with me/,
  );
  await expect(rows.nth(1)).toContainText("Which day?");
  // The message's thread line has the unread dot, from the host's `unreadFrom`.
  const line = p.chat.getByRole("button", { name: /\d+ repl(y|ies)/ });
  await expect(line).toHaveAccessibleName(/Unread replies/);

  // Another app reads the question while this one is connected: this one follows, the reply
  // and its dot unread still.
  const again = await profile.hostClient();
  const { activities } = await again.request("activity/list", { limit: 50 });
  const [newest] = activities;
  if (newest === undefined) throw new Error("no rows");
  await again.request("activity/read", { id: newest.id - 1 });
  await expect(p.activityTab).toHaveAccessibleName("Activity 1 unread");
  await expect(rows.nth(1).getByRole("button")).not.toHaveAccessibleName(
    /Unread/,
  );
  await expect(line).toHaveAccessibleName(/Unread replies/);
  await again.close();

  // Through a host restart, another app reads the reply before this window is back: the link
  // tries again after 1 s, then 2 s later, and the host comes back between the two, so the window
  // misses the thread's update and only reading its header again clears the dot.
  const before = await connected(window);
  await profile.stopHost();
  await window.waitForTimeout(1_500);
  await profile.startHost();
  const meanwhile = await profile.hostClient();
  await meanwhile.request("activity/read", { id: newest.id });
  await meanwhile.close();
  // Still on the host process from before the restart: the window missed what happened since.
  expect(await hostProcess(window)).toBe(before);
  await connected(window, before);
  await expect(line).not.toHaveAccessibleName(/Unread replies/);
  await expect(p.activityTab).toHaveAccessibleName("Activity");
  await expect(rows.nth(0).getByRole("button")).not.toHaveAccessibleName(
    /Unread/,
  );

  // A new reply in the thread: Mark all as read reads it, and the dot goes again.
  const later = await profile.hostClient();
  await later.request("turn/start", {
    submissionId: crypto.randomUUID(),
    threadId: pick,
    text: "Friday then",
  });
  await expect(p.activityTab).toHaveAccessibleName("Activity 1 unread");
  await expect(line).toHaveAccessibleName(/Unread replies/);
  await p.activity.getByRole("button", { name: "Mark all as read" }).click();
  await expect(p.activityTab).toHaveAccessibleName("Activity");
  await expect(line).not.toHaveAccessibleName(/Unread replies/);
  await expect(
    p.activity.getByRole("button", { name: "Mark all as read" }),
  ).toBeHidden();
  await p.agentsTab.click();
  await expect(agentRow(window, "Assistant")).toBeVisible();
  await later.close();
});

test("a card settled elsewhere keeps its row with how, read, and opening the row washes the card's line in amber for 3 s", async ({
  profile,
}) => {
  const address = await profile.startHost();
  const setup = await profile.hostClient();
  await setup.request("agent/create", { name: "Researcher" });
  await setup.close();
  profile.model.replies.push(
    {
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
    { text: "I'll wait for your choice." },
    { text: "Fine, I'll pick." },
  );
  const window = await profile.launch({ host: address });
  const p = withActivity(window);
  await agentRow(window, "Researcher").click();

  // The Assistant asks while the member is in another chat: one unread row.
  const other = await profile.hostClient();
  const agent = (await other.request("agent/list", {})).agents.find(
    ({ name }) => name === "Assistant",
  );
  if (agent === undefined) throw new Error("no agent");
  await other.request("turn/start", {
    submissionId: crypto.randomUUID(),
    threadId: agent.chatId,
    text: "Ask me the day",
  });
  await expect(p.activityTab).toHaveAccessibleName("Activity 1 unread");
  await p.activityTab.click();
  const row = p.activity.getByRole("button", {
    name: /^Asked you a question, /,
  });
  await expect(row).toHaveAccessibleName(/Which day\?, Unread$/);

  // Another app skips it: the row stays, says so in words, and no longer counts.
  const [card] = (await other.request("activity/list", { limit: 50 }))
    .activities;
  if (card === undefined) throw new Error("no row");
  await other.request("request/close", {
    threadId: card.threadId,
    requestId: card.itemId,
  });
  await expect(p.activityTab).toHaveAccessibleName("Activity");
  await expect(row).toHaveAccessibleName(/Which day\?, Skipped$/);
  await expect(row.locator("svg")).toHaveCount(1);
  await other.close();

  // Opening it shows the card's line in the chat, its message row washed in amber.
  await row.click();
  const line = p.chat.locator(`[data-item="${card.itemId}"]`);
  await expect(line).toBeInViewport();
  // The wash's colour at its peak, 1.2 s in; null once none plays.
  const peak = () =>
    line.evaluate((element) => {
      const row = element.closest("[data-row]") as HTMLElement;
      const wash = row.getAnimations().find(({ id }) => id === "arrival");
      if (wash === undefined) return null;
      wash.currentTime = 1_200;
      return getComputedStyle(row).backgroundColor;
    });
  const washing = () =>
    line.evaluate((element) =>
      (element.closest("[data-row]") as HTMLElement)
        .getAnimations()
        .some(({ id }) => id === "arrival"),
    );
  await expect.poll(peak).toBe(arrival);
  // Gone by 3 s, leaving nothing behind.
  await expect.poll(washing, { timeout: 5_000 }).toBe(false);
  // Each click plays it again.
  await row.click();
  await expect.poll(peak).toBe(arrival);
});
