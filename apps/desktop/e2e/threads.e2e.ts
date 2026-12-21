// Code review of the tabs and re-review of search: a quiet reconnect (the host back within the
// link's quiet time, so the window stays Ready) left the Threads page and an open search as they
// were; each Ready the window hears reads them again. A title changed while the window was away
// shows only through that read.
import { join } from "node:path";
import type { Locator } from "@playwright/test";
import { MAX_LISTED_THREADS } from "@yourterms/protocol";
import { Store } from "../../runner/src/store.ts";
import {
  agentRow,
  connected,
  deliver,
  expect,
  type Profile,
  parts,
  sendFrom,
  test,
  threadFrom,
  withPageFailure,
} from "./app.ts";

test("a Ready after a quiet loss reads the Threads page and an open search again", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  const [agent] = (await client.request("agent/list", {})).agents;
  if (agent === undefined) throw new Error("no first agent");
  await client.request("thread/subscribe", {
    threadId: agent.chatId,
    afterSeq: null,
  });
  const sent = await sendFrom(client, agent.chatId, "Plan the move");
  const threadId = await threadFrom(client, agent, sent, "Book the movers");
  await client.close();
  const window = await profile.launch({ host });
  const { chat } = parts(window);
  await chat.getByRole("tab", { name: /^Threads/ }).click();
  const page = chat.getByRole("region", { name: "Threads" });
  await expect(
    page.getByRole("button", { name: /^Book the movers/ }),
  ).toBeVisible();
  await window.keyboard.press("Control+k");
  await window
    .getByRole("combobox", { name: "Search agents, threads and messages" })
    .fill("archive");
  const search = window.getByRole("dialog");
  await expect(search).toContainText("No agents, threads or messages match.");

  // The host restarts and the thread is renamed before the window is back: its link tries again a
  // second after the loss, so it hears no event of the rename.
  const before = await connected(window);
  await profile.stopHost();
  await profile.startHost();
  const other = await profile.hostClient();
  await other.request("thread/update", { threadId, title: "Pack the archive" });
  await other.close();
  await connected(window, before);
  await expect(
    search.getByRole("option", { name: /^Thread Pack the archive, / }),
  ).toBeVisible();
  await window.keyboard.press("Escape");
  await expect(
    page.getByRole("button", { name: /^Pack the archive/ }),
  ).toBeVisible();
});

/** Four pages newest first. The third page and two rows of the fourth failed. */
async function pagedThreads(profile: Profile) {
  await profile.startHost();
  await profile.stopHost();
  const store = new Store(
    join(profile.root, "host", "runner.db"),
    () => {},
    () => {},
  );
  try {
    const [chat] = store.threads(false);
    if (!chat) throw new Error("no first chat");
    store.transaction(() => {
      for (let n = 0; n < 3 * MAX_LISTED_THREADS + 4; n++) {
        const id = `thread-${n}`;
        store.append(id, {
          type: "thread/updated",
          thread: {
            ...chat,
            id,
            title: `Plan ${n}`,
            ownerChatId: chat.id,
            lastActivityAt: chat.createdAt + n,
            failed:
              (n >= 4 && n < MAX_LISTED_THREADS + 4) || n === 3 || n === 1,
          },
        });
      }
    });
  } finally {
    store.close();
  }
  return profile.launch({ host: await profile.startHost() });
}

const askDay = {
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
};

test("Show more threads gives focus to the first new row on each page unless focus moved away", async ({
  profile,
}) => {
  const window = await pagedThreads(profile);
  const { chat } = parts(window);
  const tab = chat.getByRole("tab", { name: /^Threads/ });
  const page = chat.getByRole("region", { name: "Threads" });
  const waiting = page.getByRole("button", { name: /^Waiting for you/ });
  const moreWaiting = page.getByRole("button", {
    name: "Show more waiting threads",
  });
  const more = page.getByRole("button", { name: "Show more threads" });
  const failedPage = (button: Locator) =>
    withPageFailure("threadsOnChat", async () => {
      await button.press("Enter");
      await expect(page.getByRole("alert")).toBeInViewport({ ratio: 1 });
      await expect(button).toBeFocused();
      await expect(button).toBeInViewport({ ratio: 1 });
    });
  await tab.click();
  await expect(more).toBeVisible();
  await expect(page.getByRole("button", { name: /^Plan 4,/ })).toBeVisible();
  await failedPage(more);
  const middle = await profile.holdReplies(["thread/onChat"]);
  await more.press("Enter");
  await expect(more).toBeDisabled();
  await expect(more).toBeFocused();
  // Another client brings the first row of the incoming page to the top before it arrives.
  await expect.poll(middle.held).toBe(1);
  const client = await profile.hostClient();
  const moved = 2 * MAX_LISTED_THREADS + 3;
  const threadId = `thread-${moved}`;
  const live = page.getByRole("button", {
    name: new RegExp(`^Plan ${moved},`),
  });
  await client.request("thread/subscribe", { threadId, afterSeq: null });
  await sendFrom(client, threadId, "Revise the plan");
  await expect(live).toBeVisible();
  await middle.release();
  await expect(more).toBeEnabled();
  const first = page.getByRole("button", {
    name: new RegExp(`^Plan ${moved - 1},`),
  });
  await expect(first).toBeFocused();
  await expect(first).toBeInViewport();

  // The entire third page already shows through Waiting for you.
  await more.press("Enter");
  await expect(more).toBeEnabled();
  await expect(more).toBeFocused();

  await waiting.click();
  await failedPage(moreWaiting);
  // A new question brings the same thread into Waiting for you during that read too.
  const waitingPage = await profile.holdReplies(["thread/onChat"]);
  await moreWaiting.press("Enter");
  await expect.poll(waitingPage.held).toBe(1);
  profile.model.replies.push(askDay);
  await sendFrom(client, threadId, "Ask about the date");
  await expect(live).toBeVisible();
  await client.close();
  await waitingPage.release();
  await expect(page.getByRole("button", { name: /^Plan 3,/ })).toBeFocused();

  // The waiting rows 3 and 1 are already in the list. Only 2 and 0 are new.
  await waiting.click();
  await more.press("Enter");
  await expect(page.getByRole("button", { name: /^Plan 2,/ })).toBeFocused();

  // If the member moved away before the last page arrived, leave focus there.
  await chat.getByRole("tab", { name: /^Messages/ }).click();
  await tab.click();
  await waiting.click();
  await expect(moreWaiting).toBeVisible();
  const last = await profile.holdReplies(["thread/onChat"]);
  await moreWaiting.press("Enter");
  await expect(moreWaiting).toBeDisabled();
  await window.keyboard.press("Shift+Tab");
  const previous = page.getByRole("button", { name: /^Actions for Plan 4\b/ });
  await expect(previous).toBeFocused();
  await last.release();
  await expect(moreWaiting).toHaveCount(0);
  await expect(previous).toBeFocused();
});

async function pagedDrafts(profile: Profile) {
  const window = await profile.launch({ host: await profile.startHost() });
  const { chat, paneEditor } = parts(window);
  const add = chat.getByRole("button", { name: "New thread" });
  for (let n = 42; n > 0; n--) {
    await add.press("Enter");
    await paneEditor.fill(`Plan ${n}`);
  }
  return chat;
}

test("Show more drafts gives focus to the first new draft on each page", async ({
  profile,
}) => {
  const chat = await pagedDrafts(profile);
  await chat.getByRole("tab", { name: /^Threads/ }).click();
  const drafts = chat.getByRole("region", { name: "Drafts" });
  const more = drafts.getByRole("button", { name: "Show more drafts" });
  await more.press("Enter");
  const first = drafts.getByRole("button", { name: "Plan 21" });
  await expect(first).toBeFocused();
  await expect(first).toBeInViewport();
  await more.click();
  await expect(drafts.getByRole("button", { name: "Plan 41" })).toBeFocused();
});

// Work on the same brief in another window must leave a new draft independent. Its own
// Background work shows the other thread's work only once the member opens that thread.
test("a second branch arriving leaves the first draft alone and opens with its own background work", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  const [agent] = (await client.request("agent/list", {})).agents;
  if (agent === undefined) throw new Error("no first agent");
  await client.request("thread/subscribe", {
    threadId: agent.chatId,
    afterSeq: null,
  });
  profile.model.replies.push({ text: "Noted." });
  const { turnId } = await client.request("turn/start", {
    submissionId: crypto.randomUUID(),
    threadId: agent.chatId,
    text: "Plan the move",
  });
  // The agent's reply, which the chat offers Continue in thread on.
  const reply = (await client.endedTurn(turnId)).items.at(-1)?.id ?? "";
  const window = await profile.launch({ host });
  const { chat, pane, paneEditor } = parts(window);
  await chat
    .getByRole("button", { name: "Continue in thread", exact: true })
    .press("Enter");
  await paneEditor.fill("Draft plan");
  await pane.getByRole("tab", { name: /^Background work/ }).click();
  const page = pane.getByRole("region", { name: "Background work" });
  await expect(page).toContainText("No background work yet");

  // The thread starts and its work ends before the window hears any of it.
  const release = await profile.holdEvents();
  profile.model.replies.push({
    toolCalls: [
      {
        name: "shell",
        arguments: {
          command: "true",
          description: "Export the ledger",
          // Background work from its start, which ends at once.
          run_in_background: true,
        },
      },
    ],
  });
  const threadId = await threadFrom(client, agent, reply, "Export it");
  await expect
    .poll(
      async () =>
        (await client.request("task/list", { threadId, after: null })).tasks
          .map(({ item }) => item.status)
          .join(),
      { timeout: 10_000 },
    )
    .toBe("completed");
  await client.close();
  await release();
  const link = chat.getByRole("button", { name: /Export it/ });
  await expect(link).toBeVisible();
  await expect(page).toContainText("No background work yet");
  await pane.getByRole("tab", { name: "Messages" }).click();
  await expect(paneEditor).toHaveValue("Draft plan");
  await link.click();
  await pane.getByRole("tab", { name: /^Background work/ }).click();
  await expect(page).toContainText("Export the ledger");
  await chat.getByRole("tab", { name: /^Threads/ }).click();
  await chat.getByRole("button", { name: "Draft plan" }).click();
  await expect(paneEditor).toHaveValue("Draft plan");
});

test("a fresh thread takes only the moved message and files, and a late acceptance leaves a second draft focused", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host });
  const { chat, editor, transcript, pane, paneEditor, paneTranscript } =
    parts(window);
  const add = chat.getByRole("button", { name: "New thread" });
  // The pane covers the chat until Close thread reveals it again.
  await window.setViewportSize({ width: 860, height: 800 });
  await editor.fill("Check the invoice");
  await deliver(editor, "drop", [
    { name: "invoice.txt", mimeType: "text/plain", bytes: [49] },
  ]);
  await add.click();
  await expect(paneEditor).toHaveValue("");
  await expect(
    pane.getByRole("button", { name: "Send", exact: true }),
  ).toHaveAttribute("aria-disabled", "true");
  await pane.getByRole("button", { name: "Close thread" }).click();
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue("Check the invoice");
  await window.setViewportSize({ width: 1280, height: 800 });
  await chat.getByRole("button", { name: "More ways to send" }).click();
  await window.getByRole("menuitem", { name: "Move to new thread" }).click();
  await expect(paneEditor).toHaveValue("Check the invoice");
  await expect(paneEditor).toBeFocused();
  await window.keyboard.type(" now");
  await expect(paneEditor).toHaveValue("Check the invoice now");
  await expect(
    pane.getByRole("button", { name: "Remove invoice.txt" }),
  ).toBeVisible();
  await expect(editor).toHaveValue("");
  const first = await profile.holdReplies(["thread/start"]);
  profile.model.replies.push({ text: "The total is 42." });
  await paneEditor.press("Enter");
  await expect.poll(first.held).toBe(1);
  await paneEditor.fill("Check the dates too");
  await add.click();
  await paneEditor.fill("Plan a trip");
  await first.release();
  await expect(paneEditor).toBeFocused();
  profile.model.replies.push({ text: "Here is your itinerary." });
  await paneEditor.press("Enter");
  await expect(paneTranscript).toContainText("Here is your itinerary.");
  await expect(paneTranscript).not.toContainText("invoice");
  await expect(transcript).not.toContainText("Check the invoice");
  await expect(transcript).not.toContainText("invoice.txt");
  await chat.getByRole("tab", { name: /^Threads/ }).click();
  await chat.getByRole("button", { name: /^Check the invoice/ }).click();
  await expect(paneTranscript).toContainText("The total is 42.");
  await expect(paneTranscript).toContainText("invoice.txt");
  await expect(paneEditor).toHaveValue("Check the dates too");
});

test("sibling branches and a nested question share one list, with focus and drafts local to each conversation", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host });
  const { chat, editor, pane, paneEditor, paneTranscript } = parts(window);
  profile.model.replies.push(
    { text: "Here is a brief." },
    { text: "Version one." },
    { text: "Version two." },
  );
  await editor.fill("Prepare the brief");
  await editor.press("Enter");
  const branch = chat.getByRole("button", {
    name: "Continue in thread",
    exact: true,
  });
  await branch.press("Enter");
  await paneEditor.fill("First option");
  await paneEditor.press("Enter");
  await expect(paneTranscript).toContainText("Version one.");
  await paneEditor.fill("Revise version one");
  await branch.press("Enter");
  await expect(paneEditor).toHaveValue("");
  await paneEditor.fill("Second option");
  await paneEditor.press("Enter");
  await expect(paneTranscript).toContainText("Version two.");
  await expect(
    chat.getByRole("button", { name: /First option/ }),
  ).toBeVisible();
  await expect(
    chat.getByRole("button", { name: /Second option/ }),
  ).toBeVisible();
  await pane
    .getByRole("button", { name: "Continue in thread", exact: true })
    .press("Enter");
  profile.model.replies.push(askDay);
  const release = await profile.holdEvents();
  await paneEditor.fill("Schedule the review with the client and the team");
  await paneEditor.press("Enter");
  await chat.getByRole("button", { name: /First option/ }).click();
  await expect(paneEditor).toHaveValue("Revise version one");
  await release();
  await expect(chat.getByRole("tab", { name: /^Threads.*1/ })).toBeVisible();
  await expect(paneEditor).toBeFocused();
  await expect(paneEditor).toHaveValue("Revise version one");
  await expect(pane).not.toContainText("Which day?");
  await chat.getByRole("tab", { name: /^Threads/ }).click();
  await chat.getByRole("button", { name: /Waiting for you/ }).click();
  await chat.getByRole("button", { name: /^Schedule the review/ }).click();
  await expect(pane).toContainText("Which day?");
  // Even with a question and a draft, both Send and the link to the source stay in reach.
  await window.setViewportSize({ width: 480, height: 480 });
  await deliver(paneEditor, "drop", [
    { name: "agenda.txt", mimeType: "text/plain", bytes: [49] },
  ]);
  await paneEditor.fill("Draft the agenda\nCheck the dates\nSuggest a time");
  await expect(
    pane.getByRole("button", { name: "Send", exact: true }),
  ).toBeInViewport({ ratio: 1 });
  await expect(paneTranscript).toBeVisible();
  await pane.getByRole("button", { name: "Show original message" }).click();
  await expect(pane.getByRole("heading", { level: 1 })).toHaveText(
    "Second option",
  );
  await expect(paneTranscript).toContainText("Version two.");
  await window.setViewportSize({ width: 1280, height: 800 });
  await expect(
    pane.getByRole("button", { name: /Schedule the review/ }),
  ).toBeInViewport({ ratio: 1 });
});

test("after the original message or thread is deleted, only an explicit move lets the draft send without it", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  const [agent] = (await client.request("agent/list", {})).agents;
  if (!agent) throw new Error("no first agent");
  await client.request("thread/subscribe", {
    threadId: agent.chatId,
    afterSeq: null,
  });
  profile.model.replies.push({ text: "Noted." }, { text: "Version one." });
  const itemId = await sendFrom(client, agent.chatId, "Prepare a brief");
  const threadId = await threadFrom(client, agent, itemId, "First option");
  const window = await profile.launch({ host });
  const { chat, pane, paneEditor, paneTranscript } = parts(window);
  const move = pane.getByRole("button", { name: "Move to new thread" });
  const send = pane.getByRole("button", { name: "Send", exact: true });
  await chat.getByRole("button", { name: /First option/ }).click();
  await pane
    .getByRole("button", { name: "Continue in thread", exact: true })
    .press("Enter");
  await paneEditor.fill("Nested question");
  await client.request("thread/delete", { threadId });
  await expect(move).toBeVisible();
  await expect(send).toBeDisabled();
  await paneEditor.press("Enter");
  await expect(paneEditor).toHaveValue("Nested question");

  // On reload there is no deletion event. Reopening must check the original again.
  await window.reload();
  await chat.getByRole("tab", { name: /^Threads/ }).click();
  const drafts = chat.getByRole("region", { name: "Drafts" });
  await drafts.getByRole("button", { name: "Nested question" }).click();
  await expect(move).toBeVisible();
  await expect(send).toBeDisabled();
  await move.click();
  await expect(paneEditor).toHaveValue("Nested question");
  profile.model.replies.push({ text: "Ready to review." });
  await paneEditor.press("Enter");
  await expect(paneTranscript).toContainText("Ready to review.");
  await expect(drafts).toHaveCount(0);

  await chat.getByRole("tab", { name: /^Messages/ }).click();
  await chat
    .getByRole("button", { name: "Continue in thread from your message" })
    .press("Enter");
  await paneEditor.fill("Check the notes");
  await deliver(paneEditor, "drop", [
    { name: "notes.txt", mimeType: "text/plain", bytes: [49] },
  ]);
  // The host can report a deletion between the upload and the first send.
  const upload = await profile.holdReplies(["file/upload"]);
  await paneEditor.press("Enter");
  await expect.poll(upload.held).toBe(1);
  await client.request("message/delete", { threadId: agent.chatId, itemId });
  await client.close();
  await expect(
    pane.getByRole("button", { name: "Show original message" }),
  ).toHaveCount(0);
  await upload.release();
  await expect(move).toBeVisible();
  await expect(send).toBeDisabled();
  await expect(paneTranscript).not.toContainText("Message not sent");
  await move.click();
  await expect(paneEditor).toHaveValue("Check the notes");
  await expect(
    pane.getByRole("button", { name: "Remove notes.txt" }),
  ).toBeVisible();
  await expect(send).toBeEnabled();
});

test("an unconfirmed fresh send reopens in Drafts after a reload and Send again finds the same thread", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host });
  const { chat, editor, transcript, pane, paneEditor, paneTranscript } =
    parts(window);
  const first = await profile.holdReplies(["thread/start"]);
  profile.model.replies.push({ text: "Ready to review." });
  await editor.fill("/thread Review the contract");
  await editor.press("Enter");
  await expect.poll(first.held).toBe(1);
  await paneEditor.fill("Draft a response");
  await window.reload();
  await first.release();
  await chat.getByRole("tab", { name: /^Threads/ }).click();
  const drafts = chat.getByRole("region", { name: "Drafts" });
  await drafts.getByRole("button", { name: "Draft a response" }).click();
  await expect(paneEditor).toHaveValue("Draft a response");
  await pane.getByRole("button", { name: "Send again" }).click();
  await expect(paneTranscript).toContainText("Ready to review.");
  await expect(paneEditor).toHaveValue("Draft a response");
  await expect(drafts).toHaveCount(0);
  await expect(
    chat.getByRole("button", { name: /^Review the contract/ }),
  ).toHaveCount(1);
  await chat.getByRole("tab", { name: /^Messages/ }).click();
  await expect(transcript).not.toContainText("Review the contract");
});

test("clearing a cancelled first send discards the draft, even after a reload", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host });
  const { chat, editor, pane, paneEditor } = parts(window);
  const release = await profile.holdSends("thread/start");
  await editor.fill("/thread Review the contract");
  await editor.press("Enter");
  const stop = await profile.holdReplies(["turn/interrupt"]);
  await pane.getByRole("button", { name: "Stop reply" }).click();
  await expect.poll(stop.held).toBe(1);
  await editor.fill("Plan the meeting");
  await stop.release();
  await expect(pane).toContainText("Send cancelled");
  await expect(paneEditor).toHaveValue("Review the contract");
  await expect(editor).toBeFocused();
  await release();
  await paneEditor.clear();
  await pane.getByRole("button", { name: "Close thread" }).click();
  await window.reload();
  await chat.getByRole("tab", { name: /^Threads/ }).click();
  await expect(chat.getByRole("region", { name: "Drafts" })).toHaveCount(0);
});

test("a refused first send leaves focus in chat and can be removed without losing a newer draft", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  const { agent } = await client.request("agent/create", { name: "Bea" });
  const window = await profile.launch({ host });
  const { chat, editor, pane, paneEditor, paneTranscript } = parts(window);
  await agentRow(window, "Bea").click();
  // The host archives the agent before the window hears, so it refuses the send.
  const release = await profile.holdEvents();
  const first = await profile.holdReplies(["thread/start"]);
  await client.request("agent/update", { agentId: agent.id, archived: true });
  await editor.fill("/thread Review the contract");
  await deliver(editor, "drop", [
    { name: "contract.txt", mimeType: "text/plain", bytes: [49] },
  ]);
  await editor.press("Enter");
  await expect.poll(first.held).toBe(1);
  await editor.fill("Plan the meeting");
  await first.release();
  await expect(paneTranscript).toContainText("Message not sent");
  await expect(paneEditor).toHaveValue("Review the contract");
  await expect(editor).toBeFocused();
  await pane.getByRole("button", { name: "Remove contract.txt" }).click();
  await paneEditor.clear();
  await paneTranscript
    .getByRole("button", { name: "Put back in message box" })
    .click();
  await expect(paneEditor).toBeFocused();
  await paneEditor.fill("Newer draft");
  await paneTranscript.getByRole("button", { name: "Remove" }).click();
  await client.request("agent/update", { agentId: agent.id, archived: false });
  await release();
  await client.close();
  await window.reload();
  await agentRow(window, "Bea").click();
  await chat.getByRole("tab", { name: /^Threads/ }).click();
  await chat.getByRole("button", { name: "Newer draft" }).click();
  await expect(paneEditor).toHaveValue("Newer draft");
  await expect(paneTranscript).not.toContainText("Review the contract");
});
