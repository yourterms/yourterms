// Code review of the tabs and re-review of search: a quiet reconnect (the host back within the
// link's quiet time, so the window stays Ready) left the Threads page and an open search as they
// were; each Ready the window hears reads them again. A title changed while the window was away
// shows only through that read. A reply's Background work shows the work of the thread started on
// its message elsewhere.
import { connected, expect, parts, sendFrom, test, threadFrom } from "./app.ts";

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

// Found by review: a reply's pane open on Background work kept "No background work yet" when the
// thread started on its message elsewhere reached the window only once its work had ended, since
// the tab read its work only as the live tasks changed, and with no thread it had read none.
test("a reply's Background work shows the work of the thread started on its message elsewhere", async ({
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
  // The agent's reply, which the chat offers Reply in thread on.
  const reply = (await client.endedTurn(turnId)).items.at(-1)?.id ?? "";
  const window = await profile.launch({ host });
  const { chat, pane } = parts(window);
  await chat
    .getByRole("button", { name: "Reply in thread", exact: true })
    .press("Enter");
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
  await expect(page).toContainText("Export the ledger");
});
