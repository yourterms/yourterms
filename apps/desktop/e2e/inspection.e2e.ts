import { expect, parts, sendFrom, test, toolbarOf } from "./app.ts";

test("the context ring opens the latest reply, More actions opens the selected reply, and deletion withdraws its sources", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  const [agent] = (await client.request("agent/list", {})).agents;
  if (!agent) throw new Error("no first agent");
  const threadId = agent.chatId;
  await client.request("thread/subscribe", { threadId, afterSeq: null });
  // Save in another thread so the first draft's request includes the memory,
  // but its chat history contains only the draft itself.
  profile.model.replies.push(
    {
      toolCalls: [
        {
          name: "memory",
          arguments: { operations: [{ op: "add", line: "Send on Fridays." }] },
        },
      ],
    },
    { text: "Saved." },
  );
  const setup = await client.request("thread/start", {
    submissionId: crypto.randomUUID(),
    agentId: agent.id,
    text: "Remember that I send on Fridays.",
  });
  await client.request("thread/subscribe", {
    threadId: setup.threadId,
    afterSeq: 0,
  });
  await client.turnCompleted(setup.turnId);
  const [change] = (
    await client.request("learning/list", { agentId: agent.id })
  ).changes;
  if (!change) throw new Error("no memory change");
  profile.model.replies.push(
    { text: "The first draft." },
    { text: "The revised draft." },
  );
  const itemId = await sendFrom(client, threadId, "Draft a March invoice");
  await sendFrom(client, threadId, "Change the month to April");
  // Compact adds a turn of its own, even when there is nothing to summarise.
  const compact = await client.request("thread/compact", { threadId });
  await client.turnCompleted(compact.turnId);
  const window = await profile.launch({ host });
  const { chat, transcript } = parts(window);
  const ring = chat.getByRole("button", { name: /^Context,/ });
  await ring.click();
  await window.getByRole("button", { name: "Inspect latest reply" }).click();
  const dialog = window.getByRole("dialog", { name: "Reply context" });
  const call = dialog.getByRole("button", { name: /^Reply · / });
  await call.click();
  const history = dialog.getByText("Chat history", { exact: true });
  await history.last().click();
  await expect(
    dialog.getByText("Change the month to April", { exact: true }),
  ).toBeVisible();
  await window.keyboard.press("Escape");
  await expect(ring).toBeFocused();

  const first = transcript
    .getByRole("group", { name: "Message from Assistant" })
    .filter({ hasText: "The first draft." });
  const more = (await toolbarOf(first)).getByRole("button", {
    name: "More actions",
  });
  const inspect = window.getByRole("menuitem", { name: "Inspect reply…" });
  await more.click();
  await inspect.click();
  await call.click();
  await expect(history).toHaveCount(1);
  // An unrelated reply also sends an agent update. It must leave the inspection open.
  const other = await client.request("thread/start", {
    submissionId: crypto.randomUUID(),
    agentId: agent.id,
    text: "Check the balance.",
  });
  await client.request("thread/subscribe", {
    threadId: other.threadId,
    afterSeq: 0,
  });
  await client.turnCompleted(other.turnId);
  await history.click();
  await expect(
    dialog.getByText("Draft a March invoice", { exact: true }),
  ).toBeVisible();
  await expect(dialog).not.toContainText("Change the month to April");

  await client.request("learning/undo", { agentId: agent.id, id: change.id });
  await expect(dialog).toBeHidden();
  await expect(more).toBeFocused();
  await window.keyboard.press("Enter");
  await inspect.click();
  await call.click();
  await expect(dialog).toContainText("Text unavailable");
  await expect(history).toHaveCount(1);

  await client.request("message/delete", { threadId, itemId });
  await client.close();
  await expect(dialog).toBeHidden();
  await expect(more).toBeFocused();
  await window.keyboard.press("Enter");
  await inspect.click();
  await call.click();
  await expect(dialog.getByText("Text unavailable")).toHaveCount(2);
  await expect(dialog).not.toContainText("Draft a March invoice");
});
