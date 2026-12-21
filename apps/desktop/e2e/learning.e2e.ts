import {
  expect,
  type Profile,
  parts,
  sendFrom,
  settled,
  test,
  withPageFailure,
} from "./app.ts";

const remember = (line: string) => ({
  name: "memory",
  arguments: { operations: [{ op: "add", line }] },
});
const invoices = (method: string) => ({
  name: "skill",
  arguments: { name: "invoices", description: "Check invoices.", method },
});

async function savedChanges(profile: Profile) {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  const [agent] = (await client.request("agent/list", {})).agents;
  if (!agent) throw new Error("no first agent");
  const threadId = agent.chatId;
  const agentId = agent.id;
  await client.request("thread/subscribe", { threadId, afterSeq: null });
  profile.model.replies.push(
    { toolCalls: [remember("Use euros.")] },
    { toolCalls: [invoices("Check totals.")] },
    { text: "Saved both." },
  );
  await sendFrom(
    client,
    threadId,
    "Remember euros and save the invoices skill.",
  );
  const window = await profile.launch({ host });
  const { transcript } = parts(window);
  const changes = transcript.getByRole("button", { name: "Show changes" });
  const undo = transcript.getByRole("button", {
    name: "Undo change…",
    exact: true,
  });
  await expect(changes).toHaveCount(2);
  return { window, client, agentId, threadId, changes, undo };
}

test("chat links review and undo the exact requested or automatic save", async ({
  profile,
}) => {
  const { window, client, agentId, threadId, changes, undo } =
    await savedChanges(profile);
  const { transcript, editor, send } = parts(window);
  profile.model.replies.push(
    // Ten tool steps make a background review due.
    ...Array.from({ length: 10 }, (_, i) => ({
      toolCalls: [
        { name: "read_file", arguments: { path: `invoice-${i}.txt` } },
      ],
    })),
    { text: "No invoices found." },
    { toolCalls: [remember("Use monthly reports.")] },
    { toolCalls: [invoices("Check totals by month.")] },
    { text: "Saved." },
  );
  const confirm = window.getByRole("button", {
    name: "Undo change",
    exact: true,
  });
  const confirmation = window.getByRole("dialog").filter({ has: confirm });
  const keep = confirmation.getByRole("button", { name: "Keep change" });
  await editor.fill("Check the last ten invoices by month.");
  await send.click();
  await expect(transcript).toContainText("updated the skill ‘invoices’");
  await expect(changes).toHaveCount(3);
  await settled(transcript);

  // Shrinking the window moves the older save out of the virtualized view.
  const shrink = async () => {
    await window.setViewportSize({ width: 320, height: 450 });
    await expect(window.getByText("Saved both.")).not.toBeInViewport();
  };
  const restore = async () => {
    await window.setViewportSize({ width: 1280, height: 820 });
    await settled(transcript);
  };
  const holdUndo = async () => {
    const reply = await profile.holdReplies(["learning/undo"]);
    await confirm.click();
    await expect.poll(reply.held).toBe(1);
    return reply.release;
  };

  await changes.first().click();
  const memory = window.getByRole("dialog", { name: "Memory", exact: true });
  await expect(memory).toContainText("Use euros.");
  await expect(memory).not.toContainText("Use monthly reports.");
  // The comparison stays open even when its control loses focus.
  const close = memory.getByRole("button", { name: "Close" });
  await expect(close).toBeFocused();
  await close.blur();
  await shrink();
  await expect(memory).toBeVisible();
  await window.keyboard.press("Escape");
  await restore();
  await expect(changes.first()).toBeFocused();
  await undo.first().click();
  // Several saves can show the same time. Identify this one before committing.
  await expect(confirmation).toContainText("Undo removes");
  await expect(confirmation).toContainText("memory/MEMORY.md");
  await expect(confirmation).toContainText("Use euros.");
  await expect(confirmation).not.toContainText("Use monthly reports.");
  await expect(keep).toBeFocused();
  const refuse = await holdUndo();
  // Clicking beside a busy confirmation takes focus without dismissing it.
  await window.mouse.click(3, 3);
  await shrink();
  await refuse();
  await expect(window.getByRole("alert")).toContainText("a later edit");
  await keep.click();
  await expect(undo.first()).toBeFocused();

  await window.setViewportSize({ width: 480, height: 480 });
  await settled(transcript);
  await changes.last().click();
  const review = window.getByRole("dialog", { name: "Memory and skills" });
  await expect(review).toContainText("Automatic learning");
  await expect(review).toContainText("Use monthly reports.");
  await expect(review).toContainText("Check totals by month.");
  await review.getByRole("button", { name: "Undo change…" }).click();
  await expect(confirmation).toContainText("Undo restores");
  await expect(confirmation).not.toContainText("removes");
  await expect(confirmation).toContainText("Use monthly reports.");
  await expect(confirmation).toContainText("skills/invoices/SKILL.md");
  await expect(confirmation).toContainText("Check totals.");
  await expect(confirmation).toContainText("Check totals by month.");
  await expect(keep).toBeInViewport({ ratio: 1 });
  await window.keyboard.press("Shift+Tab");
  await expect(confirmation.getByRole("region")).toBeFocused();
  await confirm.click();
  await expect(review).toContainText("Undone");
  await window.keyboard.press("Escape");
  await expect(undo).toHaveCount(2);
  expect((await client.request("memory/read", { agentId })).text).toBe(
    "Use euros.\n",
  );
  expect(
    (await client.request("skill/read", { agentId, name: "invoices" })).text,
  ).toContain("Check totals.");

  await restore();
  await undo.last().click();
  const finish = await holdUndo();
  await shrink();
  await expect(window.getByRole("button", { name: "Undoing…" })).toBeFocused();
  await finish();
  await expect(changes.nth(1)).toBeFocused();
  await restore();
  await expect(undo).toHaveCount(1);
  expect((await client.request("skill/list", { agentId })).skills).toEqual([]);

  // Another window undid the last save. A late reply must leave focus in the editor.
  const { changes: saves } = await client.request("learning/list", { agentId });
  const remaining = saves.find((save) => !save.undone);
  if (!remaining) throw new Error("no remaining save");
  await client.request("learning/undo", { agentId, id: remaining.id });
  const reply = await profile.holdReplies(["learning/list"]);
  await undo.click();
  await expect.poll(reply.held).toBe(1);
  await editor.click();
  await expect(editor).toBeFocused();
  await reply.release();
  await expect(undo).toHaveCount(0);
  await expect(editor).toBeFocused();

  // Eight more saves put the first one on its own page of Change history.
  profile.model.replies.push(
    ...Array.from({ length: 8 }, (_, i) => ({
      toolCalls: [remember(`Use ledger ${i}.`)],
    })),
    { text: "Saved." },
  );
  await sendFrom(client, threadId, "Remember the eight ledgers.");
  await client.close();
  await parts(window).title.getByRole("button").click();
  await window.getByRole("tab", { name: "Change history" }).click();
  const more = window.getByRole("button", { name: "Show older changes" });
  await expect(more).toBeVisible();
  await withPageFailure("learningPage", async () => {
    await more.press("Enter");
    const retry = window.getByRole("button", { name: "Try again" });
    await expect(window.getByRole("alert")).toBeInViewport({ ratio: 1 });
    await expect(retry).toBeFocused();
    await expect(retry).toBeInViewport({ ratio: 1 });
  });
  const page = await profile.holdReplies(["learning/list"]);
  await window.keyboard.press("Enter");
  await expect(more).toBeDisabled();
  await expect(more).toBeFocused();
  await page.release();
  const oldest = window.getByRole("listitem").last().getByRole("button");
  await expect(oldest).toBeFocused();
  await expect(oldest).toBeInViewport({ ratio: 1 });
});

test("a stale save link gives focus to Show changes or the expiry notice", async ({
  profile,
}) => {
  const { window, client, agentId, changes, undo } =
    await savedChanges(profile);
  const { transcript } = parts(window);
  const [skill] = (await client.request("learning/list", { agentId })).changes;
  if (!skill) throw new Error("no skill save");
  await client.request("learning/undo", { agentId, id: skill.id });
  const reply = await profile.holdReplies(["learning/list"]);
  await undo.last().click();
  await expect.poll(reply.held).toBe(1);
  await expect(undo.last()).toBeFocused();
  await reply.release();
  await expect(undo).toHaveCount(1);
  await expect(changes.last()).toBeFocused();

  // Fill the agent's history in another thread, leaving the old chat links visible.
  profile.model.replies.push(
    {
      toolCalls: Array.from({ length: 50 }, (_, i) =>
        remember(`Project ${i}.`),
      ),
    },
    { text: "Saved." },
  );
  const { threadId, turnId } = await client.request("thread/start", {
    submissionId: crypto.randomUUID(),
    agentId,
    text: "Remember all 50 projects separately.",
  });
  await client.request("thread/subscribe", { threadId, afterSeq: 0 });
  await client.turnCompleted(turnId);
  await client.close();
  const gone = transcript
    .getByRole("status")
    .filter({ hasText: "no longer available" });
  await changes.last().click();
  await expect(gone).toBeFocused();
  await undo.click();
  await expect(gone).toHaveCount(2);
  await expect(gone.first()).toBeFocused();
});
