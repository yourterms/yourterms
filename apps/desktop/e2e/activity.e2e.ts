// The Activity tab, as Slack's Activity: a reply in a thread arrives while the member is elsewhere
// and shows with a count on the tab, newest first and unread until opened; opening it shows the
// thread in its pane beside the chat; what the member is looking at as it happens is never counted;
// and the read state holds across a host restart.
import { join } from "node:path";
import type { Page } from "@playwright/test";
import {
  MAX_ACTIVITY_PAGE,
  MAX_LISTED_TASKS,
  type TaskItem,
} from "@yourterms/protocol";
import { startMcpServer } from "../../runner/src/fixtures/mcp-server.ts";
import { Store } from "../../runner/src/store.ts";
import {
  agentRow,
  connected,
  deliver,
  expect,
  type Profile,
  parts,
  pressEscapeOnOpen,
  settled,
  test,
  withPageFailure,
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

// Failed tasks appear in both lists, successful ones only in Background work.
// Give each list two full pages and two tasks on the last page.
async function taskHistory(profile: Profile) {
  await profile.startHost();
  await profile.stopHost();
  const store = new Store(
    join(profile.root, "host", "runner.db"),
    () => {},
    () => {},
  );
  try {
    const [agent] = store.agents();
    if (!agent) throw new Error("no first agent");
    const chat = agent.chatId;
    const turn = {
      id: "exports",
      submissionId: "submit-exports",
      modelId: "scripted",
      startedAt: Date.now(),
    };
    store.transaction(() => {
      store.append(chat, {
        type: "turn/started",
        turn: {
          ...turn,
          status: "inProgress",
          items: [{ type: "userMessage", id: "request", text: "Export all." }],
        },
      });
      for (let n = 1; n <= 2 * MAX_LISTED_TASKS + 2; n++) {
        const item: TaskItem = {
          type: "task",
          id: `export-${n}`,
          kind: "serverCall",
          title: `Export ${n}`,
          log: null,
          status: "running",
          stoppedBy: null,
          exitCode: null,
          startedAt: turn.startedAt,
          endedAt: null,
        };
        store.append(chat, { type: "item/started", turnId: turn.id, item });
        store.append(chat, {
          type: "item/updated",
          turnId: turn.id,
          item: {
            ...item,
            status: n <= 2 * MAX_ACTIVITY_PAGE + 2 ? "failed" : "completed",
            endedAt: turn.startedAt,
          },
        });
      }
      store.append(chat, {
        type: "turn/completed",
        turn: { ...turn, status: "completed", completedAt: turn.startedAt },
      });
    });
  } finally {
    store.close();
  }
  return profile.launch({ host: await profile.startHost() });
}

test("each page of Activity and Background work gives focus to the first newly shown task", async ({
  profile,
}) => {
  const window = await taskHistory(profile);
  const { activity, activityTab, agentsTab, chat } = withActivity(window);
  async function earlierActivity() {
    await activityTab.click();
    const earlier = activity.getByRole("button", {
      name: "Show earlier activity",
    });
    await earlier.press("Enter");
    const next = activity
      .getByRole("listitem")
      .nth(MAX_ACTIVITY_PAGE)
      .getByRole("button");
    await expect(next).toBeFocused();
    await expect(next).toBeInViewport();
    await earlier.press("Enter");
    await expect(
      activity.getByRole("button", { name: /Export 2\b/ }),
    ).toBeFocused();
    await agentsTab.click();
  }
  await earlierActivity();
  const background = chat.getByRole("tab", { name: /^Background work/ });
  await background.click();
  const tasks = chat.getByRole("region", { name: "Background work" });
  const more = tasks.getByRole("button", { name: "Show more" });
  const next = tasks
    .getByRole("button", { name: /^Export / })
    .nth(MAX_LISTED_TASKS);
  await more.press("Enter");
  await expect(next).toBeFocused();
  await expect(next).toBeInViewport();
  await more.press("Enter");
  await expect(tasks.getByRole("button", { name: /Export 2\b/ })).toBeFocused();

  // The same reply must leave a member who has moved on where they are.
  await chat.getByRole("tab", { name: "Messages" }).click();
  await background.click();
  await expect(more).toBeVisible();
  const answer = await profile.holdReplies(["task/list"]);
  await more.press("Enter");
  await expect.poll(answer.held).toBe(1);
  await expect(more).toBeDisabled();
  await expect(more).toBeFocused();
  await window.keyboard.press("Shift+Tab");
  const previous = tasks
    .getByRole("button", { name: "Show in chat" })
    .nth(MAX_LISTED_TASKS - 1);
  await expect(previous).toBeFocused();
  await answer.release();
  await expect(next).toBeVisible();
  await expect(previous).toBeFocused();

  await window.setViewportSize({ width: 480, height: 480 });
  await window.getByRole("button", { name: /^Open sidebar/ }).click();
  await earlierActivity();
});

test("a failed page in Activity or Background work leaves focus on Try again and the retry moves it only once", async ({
  profile,
}) => {
  const window = await taskHistory(profile);
  const { activity, activityTab, chat } = withActivity(window);
  await activityTab.click();
  const earlier = activity.getByRole("button", {
    name: "Show earlier activity",
  });
  await expect(earlier).toBeVisible();
  await chat.getByRole("tab", { name: /^Background work/ }).click();
  const tasks = chat.getByRole("region", { name: "Background work" });
  const more = tasks.getByRole("button", { name: "Show more" });
  await expect(more).toBeVisible();
  const retryActivity = activity.getByRole("button", { name: "Try again" });
  const retryTasks = tasks.getByRole("button", { name: "Try again" });
  await withPageFailure("activities", async () => {
    await earlier.press("Enter");
    await expect(retryActivity).toBeFocused();
    await expect(retryActivity).toBeInViewport({ ratio: 1 });
  });
  await withPageFailure("tasksInChat", async () => {
    await more.press("Enter");
    await expect(retryTasks).toBeFocused();
    await expect(retryTasks).toBeInViewport({ ratio: 1 });
  });
  await retryTasks.press("Enter");
  await expect(
    tasks.getByRole("button", { name: /^Export / }).nth(MAX_LISTED_TASKS),
  ).toBeFocused();
  await retryActivity.press("Enter");
  const rows = activity.getByRole("listitem");
  const next = rows.nth(MAX_ACTIVITY_PAGE).getByRole("button");
  await expect(next).toBeFocused();

  // A new row moves the page boundary. It must not pull the member back to Show earlier.
  await next.blur();
  await rows.first().scrollIntoViewIfNeeded();
  const { client } = await askForSignIn(profile);
  await client.close();
  const signIn = activity.getByRole("button", { name: /Asked you to sign in/ });
  await expect(signIn).toBeVisible();
  await expect(earlier).not.toBeFocused();
  await expect(signIn).toBeInViewport();
});

async function askForSignIn(profile: Profile) {
  const client = await profile.hostClient();
  const [agent] = (await client.request("agent/list", {})).agents;
  if (!agent) throw new Error("no first agent");
  const server = await startMcpServer({ auth: { type: "oauth" } });
  try {
    const { server: connection } = await client.request("mcpServer/add", {
      agentId: agent.id,
      name: "notes",
      transport: {
        type: "http",
        url: server.url,
        headers: {},
        oauthClient: null,
      },
    });
    return { client, serverId: connection.id };
  } finally {
    await server.close();
  }
}

test("Escape as Connections takes focus leaves the sign-in row in the Activity drawer", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const { client, serverId } = await askForSignIn(profile);
  const window = await profile.launch({ host });
  await window.setViewportSize({ width: 480, height: 480 });
  await window.getByRole("button", { name: /^Open sidebar/ }).click();
  const { activityTab, activity } = withActivity(window);
  await activityTab.click();
  const row = activity.getByRole("button", { name: /Asked you to sign in/ });
  await pressEscapeOnOpen(row, "Assistant");
  await expect(row).toHaveAttribute("aria-current", "true");

  // Another app removes the connection while Reconnect has focus.
  const reconnect = activity.getByRole("button", { name: "Reconnect" });
  await reconnect.focus();
  await expect(reconnect).toBeFocused();
  await client.request("mcpServer/remove", { serverId });
  await client.close();
  await expect(reconnect).toHaveCount(0);
  await expect(row).toBeFocused();
});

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
  );
  const window = await profile.launch({ host: address });
  const p = withActivity(window);
  await p.editor.fill("Plan the move");
  await p.editor.press("Enter");
  await expect(p.chat).toContainText("Here is the moving plan.");

  // A reply the member watches arrive in the thread is not counted.
  await p.chat
    .getByRole("button", { name: "Continue in thread", exact: true })
    .press("Enter");
  await p.paneEditor.fill("Make it shorter");
  await p.paneEditor.press("Enter");
  await expect(p.paneTranscript).toContainText("Shorter now.");
  await expect(p.activityTab).toHaveAccessibleName("Activity");

  // The next reply streams while the member opens another agent: it ends there, unseen.
  const reply = profile.model.stream();
  await p.paneEditor.fill("Ask the movers");
  await p.paneEditor.press("Enter");
  await reply.write("The movers confirmed");
  await expect(p.paneTranscript).toContainText("The movers confirmed");
  await agentRow(window, "Researcher").click();
  await expect(p.pane).toBeHidden();
  await reply.write(` Friday.\n\n${longReply}`);
  await reply.close();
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
  await settled(p.paneTranscript);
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
  );
  const window = await profile.launch({ host: address });
  // Below 1,100 px the thread pane takes the chat's place.
  await window.setViewportSize({ width: 1000, height: 800 });
  const p = withActivity(window);
  await p.editor.fill("Plan the move");
  await p.editor.press("Enter");
  await expect(p.chat).toContainText("Here is the plan.");
  await p.chat
    .getByRole("button", { name: "Continue in thread", exact: true })
    .press("Enter");
  await p.paneEditor.fill("Make it shorter");
  await p.paneEditor.press("Enter");
  await expect(p.paneTranscript).toContainText("Shorter now.");
  await expect(p.chat).toBeHidden();

  // With the rail in the drawer, a question behind the thread still shows on Open sidebar.
  await window.setViewportSize({ width: 480, height: 480 });
  const sidebar = window.getByRole("button", { name: /^Open sidebar/ });
  await expect(sidebar).toHaveAccessibleName("Open sidebar");
  const other = await profile.hostClient();
  const [agent] = (await other.request("agent/list", {})).agents;
  if (agent === undefined) throw new Error("no first agent");
  await other.request("turn/start", {
    submissionId: crypto.randomUUID(),
    threadId: agent.chatId,
    text: "Ask me the day",
  });
  await expect(sidebar).toHaveAccessibleName("Open sidebar, 1 waiting for you");
  await expect(sidebar).toHaveText("1");
  await sidebar.click();
  await expect(p.activityTab).toHaveAccessibleName("Activity 1 unread");

  await p.activityTab.click();
  await p.activity
    .getByRole("button", { name: /^Asked you a question, / })
    .click();
  await expect(p.pane).toBeHidden();
  const card = p.chat.getByRole("region", { name: "Question from the agent" });
  await expect(
    card.getByRole("textbox", { name: "Your answer" }),
  ).toBeInViewport({ ratio: 1 });
  await window.setViewportSize({ width: 1000, height: 800 });
  await expect(p.activityTab).toHaveAccessibleName("Activity");
  await window.setViewportSize({ width: 480, height: 480 });
  await expect(sidebar).toHaveText("1");
  await card.getByRole("button", { name: "Friday" }).click();
  await expect(sidebar).toHaveAccessibleName("Open sidebar");
  await expect(sidebar).toHaveText("");
  await other.close();
});

test("switching requests in a short window shows the new proposal above its actions and a draft with files", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const url = `http://127.0.0.1:9/mcp/${"bookings/".repeat(20)}`;
  profile.model.replies.push(
    {
      toolCalls: [
        {
          name: "ask_user",
          arguments: {
            questions: [
              {
                header: "Date",
                question: "Which day?",
                options: ["Friday", "Monday"],
              },
            ],
          },
        },
        { name: "connect_server", arguments: { name: "bookings", url } },
      ],
    },
    { text: "Check the proposed connection." },
  );
  const window = await profile.launch({ host });
  const { chat, editor, send, transcript } = parts(window);
  await window.setViewportSize({ width: 480, height: 480 });
  await editor.fill("Connect to bookings");
  await editor.press("Enter");
  await expect(transcript).toContainText("Check the proposed connection.");
  await expect(editor).toBeFocused();
  await editor.fill(
    "Confirm the date\nCheck the time\nAsk the venue\nReview the plan\nInvite the team\nBook",
  );
  // The next card must start at its name even when the previous card scrolled to its field.
  const answer = chat.getByRole("textbox", { name: "Your answer" });
  await answer.fill("Another day\nCheck the venue first.\nI prefer Tuesday.");
  await answer.press("Alt+ArrowRight");
  const proposal = chat.getByRole("region", { name: "Proposed connection" });
  const name = proposal.getByText("bookings", { exact: true });
  const decline = proposal.getByRole("button", { name: "Decline" });
  await expect(name).toBeInViewport({ ratio: 1 });
  await expect(decline).toBeInViewport({ ratio: 1 });
  await expect(
    chat.getByRole("region", { name: "Open requests" }),
  ).toBeFocused();
  await window.setViewportSize({ width: 384, height: 384 });
  await deliver(editor, "drop", [
    { name: "agenda.txt", mimeType: "text/plain", bytes: [49] },
  ]);
  await expect(chat.getByText("agenda.txt")).toBeInViewport({ ratio: 1 });
  // A pinned action can cover text even when the text is in the viewport.
  await name.hover();
  await expect(decline).toBeInViewport({ ratio: 1 });
  await chat.getByRole("button", { name: "Remove agenda.txt" }).click();
  await expect(send).toBeInViewport({ ratio: 1 });

  // At 250% zoom the two actions wrap. Both the proposal above them
  // and the question that takes its place must still be usable.
  await window.setViewportSize({ width: 192, height: 192 });
  await name.hover();
  await decline.click();
  await chat.getByRole("button", { name: "Question", exact: true }).click();
  await chat.getByRole("button", { name: "1 question" }).click();
  await answer.click();
  await expect(answer).toBeInViewport({ ratio: 1 });
  await answer.press("Enter");
  await expect(editor).toBeFocused();
});

test("in a narrow window, New message again over a thread closes the thread and focuses the message box", async ({
  profile,
}) => {
  const address = await profile.startHost();
  profile.model.replies.push({ text: "Here is the plan." });
  const window = await profile.launch({ host: address });
  // Below 1,100 px the thread pane takes the chat's place.
  await window.setViewportSize({ width: 1000, height: 800 });
  const p = withActivity(window);
  await p.editor.fill("Plan the move");
  await p.editor.press("Enter");
  await expect(p.chat).toContainText("Here is the plan.");

  await window.keyboard.press("Control+n");
  await expect(p.editor).toBeFocused();
  await p.chat
    .getByRole("button", { name: "Continue in thread", exact: true })
    .press("Enter");
  await expect(p.chat).toBeHidden();

  // New message is already open on the primary agent, behind the thread.
  await window.keyboard.press("Control+n");
  await expect(p.pane).toBeHidden();
  await expect(p.editor).toBeFocused();
});

// Only scheduled failures count. Seed four so that two different rows offer Pause.
function failedRuns(root: string) {
  const store = new Store(
    join(root, "host", "runner.db"),
    () => {},
    () => {},
  );
  try {
    const [agent] = store.agents();
    if (!agent) throw new Error("no first agent");
    const day = 24 * 60 * 60 * 1000;
    const next = new Date();
    next.setUTCHours(next.getUTCHours() + 12, 0, 0, 0);
    const routineId = "stock";
    store.saveRoutine({
      id: routineId,
      agentId: agent.id,
      threadId: null,
      name: "Stock",
      instruction: "Check stock.",
      when: `Every day at ${next.getUTCHours()}:00`,
      schedule: `0 ${next.getUTCHours()} * * *`,
      timeZone: "UTC",
      report: "every",
      paused: false,
      createdAt: next.getTime() - 5 * day,
      nextRunAt: next.getTime(),
      lastRun: null,
    });
    for (let n = 1; n <= 4; n++)
      store.saveRun({
        id: `run-${n}`,
        routineId,
        at: next.getTime() - (5 - n) * day,
        status: "failed",
        result: `Check ${n} could not start.`,
        threadId: null,
        turnId: null,
        message: null,
      });
    return routineId;
  } finally {
    store.close();
  }
}

test("when another app pauses a routine or reads all activity, focus moves from Pause to its row or from Mark all as read to the first row", async ({
  profile,
}) => {
  await profile.startHost();
  await profile.stopHost();
  const routineId = failedRuns(profile.root);
  const host = await profile.startHost();
  const other = await profile.hostClient();
  const window = await profile.launch({ host });
  const { activity, activityTab } = withActivity(window);
  await activityTab.click();
  const pause = activity.getByRole("button", { name: "Pause routine" });
  const markAll = activity.getByRole("button", { name: "Mark all as read" });
  await pause.nth(1).focus();
  await expect(pause.nth(1)).toBeFocused();
  await other.request("routine/update", { routineId, paused: true });
  await expect(pause).toHaveCount(0);
  await expect(activity.getByRole("button", { name: /Check 3/ })).toBeFocused();

  // The member can move on before the update reaches the window.
  await other.request("routine/update", { routineId, paused: false });
  await pause.nth(1).focus();
  const release = await profile.holdEvents();
  await other.request("routine/update", { routineId, paused: true });
  await markAll.focus();
  await expect(markAll).toBeFocused();
  await release();
  await expect(pause).toHaveCount(0);
  await expect(markAll).toBeFocused();

  const [latest] = (await other.request("activity/list", { limit: 1 }))
    .activities;
  if (!latest) throw new Error("no activity");
  await other.request("activity/read", { threadId: null, through: latest.id });
  await other.close();
  await expect(markAll).toHaveCount(0);
  await expect(activity.getByRole("button", { name: /Check 4/ })).toBeFocused();
});
