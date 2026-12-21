import { MAX_ALIAS_IMPACT } from "@yourterms/protocol";
import { expect, parts, pressEscapeOnOpen, test } from "./app.ts";

const alias = {
  name: "Reports",
  description: "For weekly reports",
  modelId: "gpt-6.2-sol",
  effort: "high",
} as const;

test("choosing an alias moves typing to the new thread, and a changed alias needs a fresh choice before sending", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  const { alias: original } = await client.request("model/createAlias", alias);
  const window = await profile.launch({ host });
  const { chat, editor, pane, paneEditor, paneTranscript } = parts(window);
  const picker = window.getByRole("dialog", { name: "Choose a model" });
  const use = picker.getByRole("button", { name: "Use model" });
  await editor.fill("Write the March report");
  await chat.getByRole("button", { name: /^Choose a model/ }).click();
  await picker.getByRole("option", { name: /^Reports/ }).click();
  await use.click();
  await expect(paneEditor).toHaveValue("Write the March report");
  await expect(paneEditor).toBeFocused();

  // Another window changes the alias before the first send.
  const next = { ...original, effort: "low" as const };
  const { revision } = await client.request("model/previewAlias", {
    alias: next,
  });
  await client.request("model/upgradeAlias", { alias: next, revision });
  await client.close();
  await expect(
    pane.getByRole("button", { name: "Send", exact: true }),
  ).toBeDisabled();
  await pane.getByRole("button", { name: /^Choose a model/ }).click();
  await expect(
    picker.getByRole("option", { name: /^Reports/ }),
  ).toHaveAttribute("aria-checked", "false");
  await use.click();
  profile.model.replies.push({ text: "Income rose." });
  await paneEditor.press("Enter");
  await expect(paneTranscript).toContainText("Income rose.");
  expect(profile.model.requests).toMatchObject([
    { model: alias.modelId, reasoning_effort: "low" },
  ]);
});

test("sharing to a busy chat keeps its pending switch visible and the upgrade reaches queued input", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  const [agent] = (await client.request("agent/list", {})).agents;
  if (!agent) throw new Error("no first agent");
  const { alias: original } = await client.request("model/createAlias", alias);
  const selection = {
    aliasId: original.id,
    modelId: alias.modelId,
    effort: alias.effort,
  };
  await client.request("agent/update", { agentId: agent.id, selection });
  // Make confirmation depend on the complete preview, even without browsing the list.
  await Promise.all(
    Array.from({ length: MAX_ALIAS_IMPACT }, (_, i) =>
      client.request("agent/create", { name: `Reports ${i}`, selection }),
    ),
  );
  const flash = "deepseek/deepseek-v4.1-flash-1017";
  await client.request("provider/setKey", {
    providerId: "openrouter",
    key: "e2e",
  });
  await client.request("model/setShown", { modelIds: [flash], shown: true });
  await client.close();
  const window = await profile.launch({ host });
  const { chat, editor, transcript, pane, paneEditor, paneTranscript } =
    parts(window);
  const first = profile.model.stream();
  await editor.fill("Write the March report");
  await editor.press("Enter");
  await first.write("Income rose by 10%.");
  await expect(transcript).toContainText("Income rose");
  await editor.fill("Compare it with February");
  await editor.press("Control+Enter");
  await expect(chat).toContainText("Sends after this reply");

  // A copy in the chat is newer than its running reply.
  await chat.getByRole("button", { name: "New thread" }).click();
  profile.model.replies.push({ text: "Costs fell." }, { text: "Done." });
  await paneEditor.fill("Check costs");
  await paneEditor.press("Enter");
  await expect(paneTranscript).toContainText("Costs fell.");
  await pane.getByRole("checkbox", { name: "Also send to the chat" }).check();
  await paneEditor.fill("Include this in the report");
  await paneEditor.press("Enter");
  await expect(transcript).toContainText("Include this");

  await window.keyboard.press("Control+,");
  const settings = window.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("tab", { name: "Models" }).click();
  const editReports = settings.getByRole("button", { name: "Edit Reports" });
  await pressEscapeOnOpen(editReports, "Edit alias");
  await expect(editReports).toBeFocused();
  await editReports.click();
  const edit = window.getByRole("dialog", { name: "Edit alias" });
  await edit
    .getByRole("button", { name: "Model and reasoning effort" })
    .click();
  const picker = window.getByRole("dialog", { name: "Choose a model" });
  await picker.getByRole("option", { name: /^DeepSeek V4.1 Flash/ }).click();
  // Zoom can move the picker’s button outside the scrollable form. The
  // open picker must still fit, with its action reachable by scrolling.
  await window.setViewportSize({ width: 192, height: 192 });
  await expect(picker).toBeInViewport({ ratio: 1 });
  const useModel = picker.getByRole("button", { name: "Use model" });
  await useModel.scrollIntoViewIfNeeded();
  await expect(useModel).toBeInViewport({ ratio: 1 });
  await useModel.click();
  await window.setViewportSize({ width: 1280, height: 820 });
  const check = edit.getByRole("button", { name: "Review changes" });
  await check.click();
  const review = window.getByRole("dialog", { name: "Review changes" });
  await expect(
    review.getByRole("heading", { name: "Review changes" }),
  ).toBeFocused();
  await expect(review).toContainText("Switch to OpenRouter?");
  await expect(
    review.getByRole("row", { name: `Agents ${MAX_ALIAS_IMPACT + 1} 0` }),
  ).toBeVisible();
  const details = review.getByRole("button", { name: "View details" });
  const work = window.getByRole("dialog", { name: "Work using this alias" });
  const next = work.getByRole("button", { name: "Next page" });
  const back = work.getByRole("button", { name: "Back to summary" });
  await details.click();
  const page = await profile.holdReplies(["model/previewAlias"]);
  await next.press("Enter");
  await window.keyboard.press("Shift+Tab");
  await expect(back).toBeFocused();
  await page.release();
  await expect(next).toHaveCount(0);
  await expect(back).toBeFocused();
  await back.click();
  await details.click();
  await next.press("Enter");
  await expect(next).toHaveCount(0);
  await expect(work.getByRole("heading")).toBeFocused();
  await back.click();

  // Apply a fresh review without visiting its second page.
  await review.getByRole("button", { name: "Back to editing" }).click();
  await check.click();
  const include = review.getByRole("checkbox", {
    name: "Include existing threads",
  });
  await expect(include).toBeChecked();
  await include.uncheck();
  await expect(review.getByRole("row", { name: "Threads 0 1" })).toBeVisible();
  await review.getByRole("button", { name: "Apply changes" }).click();
  await expect(review).toBeHidden();
  await window.keyboard.press("Escape");
  const pending = chat.getByRole("button", { name: /^Choose a model/ });
  await expect(pending).toHaveAccessibleName(
    /Current reply .*Sol.*High.*Next reply .*Flash/,
  );
  await expect(pending).toHaveText(/^Reports.*Next reply/);
  const thread = pane.getByRole("button", { name: /^Choose a model/ });
  await expect(thread).toHaveAccessibleName(
    /^Choose a model. GPT-6.2 Sol.*High/,
  );
  await expect(thread).toHaveText(/^GPT-6.2 Sol · High/);
  profile.model.replies.push({ text: "February was flat." });
  await first.close();
  await expect(transcript).toContainText("February was flat.");
  const queued = profile.model.requests.at(-1);
  expect(queued).toMatchObject({ model: flash });
  expect(queued).not.toHaveProperty("reasoning_effort");
});

test("the model distinguishes two versions of the same brief under a message and in Threads", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  await client.request("model/createAlias", alias);
  await client.close();
  const window = await profile.launch({ host });
  const { chat, editor, pane, paneEditor, paneTranscript } = parts(window);
  profile.model.replies.push(
    { text: "Noted." },
    { text: "First version." },
    { text: "Second version." },
  );
  await editor.fill("Revenue rose by 10% in March");
  await editor.press("Enter");
  const branch = chat.getByRole("button", {
    name: "Continue in thread",
    exact: true,
  });
  await branch.press("Enter");
  await paneEditor.fill("Draft a report");
  await paneEditor.press("Enter");
  await expect(paneTranscript).toContainText("First version.");
  await branch.press("Enter");
  await paneEditor.fill("Draft a report");
  const choice = pane.getByRole("button", { name: /^Choose a model/ });
  await choice.click();
  const picker = window.getByRole("dialog", { name: "Choose a model" });
  await picker.getByRole("option", { name: /^Reports/ }).click();
  await picker.getByRole("button", { name: "Use model" }).click();
  await expect(choice).toHaveText(/^Reports/);
  await chat.getByRole("tab", { name: /^Threads/ }).click();
  const override = chat.getByRole("button", {
    name: /^Draft a report.*Reports.*GPT-6.2 Sol.*ChatGPT.*High/,
  });
  await expect(override).toContainText("Reports");
  await chat.getByRole("tab", { name: /^Messages/ }).click();
  await paneEditor.press("Enter");
  await expect(paneTranscript).toContainText("Second version.");
  await expect(override).toContainText("Reports");
  await chat.getByRole("tab", { name: /^Threads/ }).click();
  await expect(override).toContainText("Second version.");
  await expect(
    chat.getByRole("button", { name: /^Draft a report.*First version/ }),
  ).not.toContainText("GPT");
});

test("in a short window the Agents picker keeps the highlighted model in view and Manage models reachable", async ({
  profile,
}) => {
  const host = await profile.startHost();
  // The alias above the agent's model puts that row beyond the initial view.
  const client = await profile.hostClient();
  await client.request("model/createAlias", alias);
  await client.close();
  const window = await profile.launch({ host });
  // The smallest window at 125% zoom.
  await window.setViewportSize({ width: 384, height: 384 });
  await parts(window).editor.press("Control+,");
  const settings = window.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("button", { name: "Back to settings" }).click();
  await settings.getByRole("tab", { name: "Agents" }).click();
  await settings.getByRole("checkbox", { name: "Select all" }).check();
  await settings.getByRole("button", { name: "Change model…" }).click();

  const picker = window.getByRole("dialog", { name: "Choose a model" });
  const active = picker
    .getByRole("listbox")
    .getByRole("option", { selected: true });
  await expect(active).toBeInViewport({ ratio: 1 });
  await window.keyboard.press("ArrowDown");
  await expect(active).toHaveAttribute("aria-checked", "false");
  await expect(active).toBeInViewport({ ratio: 1 });
  await picker.getByRole("button", { name: "Manage models…" }).click();
  await expect(
    settings.getByRole("heading", { name: "Models", exact: true }),
  ).toBeFocused();
});
