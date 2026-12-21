// The app against an agent host with plain-process computers and the stand-in model, which scripts
// reasoning, a command, a shared file and a reply.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  agentRow,
  deliver,
  expect,
  parts,
  pick,
  sendFrom,
  settled,
  test,
  watchForFlashes,
} from "./app.ts";

const notes = "Meeting notes: send the offer on Friday.\n";

test("in short windows Tab reveals the agent's colour, Instructions and connection fields above the actions", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host });
  await window.setViewportSize({ width: 900, height: 400 });
  const { sidebar, title } = parts(window);
  const name = window.getByRole("textbox", { name: "Name" });
  const instructions = window.getByRole("textbox", { name: "Instructions" });

  await sidebar.getByRole("button", { name: "New agent" }).click();
  await name.fill("Researcher");
  await name.press("Tab");
  await expect(window.getByRole("radio", { checked: true })).toBeInViewport({
    ratio: 1,
  });
  await window.keyboard.press("Tab");
  await expect(instructions).toBeFocused();
  await expect(instructions).toBeInViewport({ ratio: 1 });
  await instructions.fill("Check the sources.");
  await window.getByRole("button", { name: "Create agent" }).click();

  await expect(title).toHaveText("Researcher");
  await window.setViewportSize({ width: 900, height: 480 });
  await title.getByRole("button").click();
  await expect(instructions).toHaveValue("Check the sources.");
  await name.press("Tab");
  await window.keyboard.press("Tab");
  await expect(instructions).toBeFocused();
  await expect(instructions).toBeInViewport({ ratio: 1 });
  await expect(
    window.getByRole("button", { name: "Save changes" }),
  ).toBeInViewport({ ratio: 1 });

  await window.setViewportSize({ width: 375, height: 375 });
  await window.getByRole("tab", { name: "Connections" }).click();
  await window.getByRole("button", { name: "Add connection…" }).click();
  await name.press("Tab");
  await window.keyboard.press("ArrowRight");
  const command = window.getByRole("radio", { name: /Command on/ });
  await expect(command).toBeChecked();
  await expect(command).toBeInViewport({ ratio: 1 });
  await window.keyboard.press("Tab");
  await window.keyboard.press("Tab");
  const args = window.getByRole("textbox", { name: "Arguments" });
  await expect(args).toBeFocused();
  await expect(args).toBeInViewport({ ratio: 1 });
});

test("returning to Settings keeps a new edit but waits for the previous save", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host });
  await parts(window).title.getByRole("button").click();
  const instructions = window.getByRole("textbox", { name: "Instructions" });
  const save = window.getByRole("button", { name: "Save changes" });
  await instructions.fill("Check the sources");
  const replies = await profile.holdReplies([
    "agent/update",
    "instructions/read",
  ]);
  // A last keystroke before the form redraws must keep the save pending.
  await instructions.evaluate((field: HTMLTextAreaElement) => {
    field.form?.requestSubmit();
    field.setRangeText(".");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await expect.poll(replies.held).toBe(1);

  await window.getByRole("tab", { name: "Memory" }).click();
  await window.getByRole("tab", { name: "Settings" }).click();
  await expect.poll(replies.held).toBe(2);
  await expect(instructions).toHaveValue("Check the sources.");
  await instructions.fill("");
  await window.getByText("Advanced", { exact: true }).click();
  await window.getByRole("switch", { name: "Skills" }).click();
  await expect(save).toBeDisabled();
  await replies.release();
  await save.click();
  await expect(window.getByText("Saved", { exact: true })).toBeVisible();
  await expect(instructions).toHaveValue("");
});

test("a refusal on another tab explains the failure and lets reverted fields follow the host", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  const { agent } = await client.request("agent/create", { name: "Bea" });
  const window = await profile.launch({ host });
  await agentRow(window, "Bea").click();
  await parts(window).title.getByRole("button").click();
  const instructions = window.getByRole("textbox", { name: "Instructions" });
  const memory = window.getByRole("tab", { name: "Memory" });
  const settings = window.getByRole("tab", { name: "Settings" });
  await instructions.fill("New directions");
  await window
    .getByRole("tabpanel")
    .getByRole("button", { name: /^Model/ })
    .click();
  const picker = window.getByRole("dialog", { name: "Choose a model" });
  await picker.getByRole("option", { name: /^GPT-6.2 Sol/ }).click();
  await picker.getByRole("button", { name: "Use model" }).click();

  // An archived agent cannot switch model. The member takes back the
  // Instructions edit while the refusal of the whole save is on its way.
  await client.request("agent/update", { agentId: agent.id, archived: true });
  const replies = await profile.holdReplies(["agent/update"]);
  await window.getByRole("button", { name: "Save changes" }).click();
  await expect.poll(replies.held).toBe(1);
  await memory.click();
  await settings.click();
  await instructions.fill("");
  await memory.click();
  await replies.release();
  await settings.click();
  await expect(window.getByRole("tabpanel").getByRole("alert")).toContainText(
    "Nothing was saved",
  );

  await memory.click();
  await client.request("agent/update", {
    agentId: agent.id,
    archived: false,
    instructions: "Changed elsewhere",
  });
  await settings.click();
  await expect(instructions).toHaveValue("Changed elsewhere");
  await client.close();
});

function waitingLoops(area: Element) {
  return area
    .getAnimations({ subtree: true })
    .filter(
      (animation) => animation.effect?.getTiming().iterations === Infinity,
    ).length;
}

test("summarising earlier messages during a reply leaves one waiting indicator", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  const [agent] = (await client.request("agent/list", {})).agents;
  if (!agent) throw new Error("no first agent");
  const threadId = agent.chatId;
  await client.request("thread/subscribe", { threadId, afterSeq: null });
  // Enough for the next turn to start with a summary at the new threshold.
  await sendFrom(client, threadId, "A".repeat(100_000));
  await sendFrom(client, threadId, "B".repeat(100_000));
  await client.request("agent/update", {
    agentId: agent.id,
    compactAt: 50_000,
  });
  await client.close();
  const window = await profile.launch({ host });
  const { editor, transcript, stop } = parts(window);
  await window.emulateMedia({
    reducedMotion: "no-preference",
    forcedColors: "none",
  });
  const summary = profile.model.stream();
  await editor.fill("Which of the two briefs is more recent?");
  await editor.press("Enter");
  await expect(transcript.getByText("Compacting context…")).toBeVisible();
  await expect(transcript.getByText("Working…", { exact: true })).toBeVisible();
  expect(await transcript.evaluate(waitingLoops)).toBe(1);
  await stop.click();
  await summary.close();
});

// A read, search or command that succeeds, with its output streamed: one ordered call that streams
// its output while it runs and opens on click, in a run of work whose one line says Worked for once
// the reply is done, as in Codex's desktop app, and stays where it is; an agent created and deleted
// with its computer after a confirmation; files both ways, through the system's dialogs.
test("an agent works on an attached file, shares the result, and is deleted with its computer", async ({
  profile,
}) => {
  const host = await profile.startHost();
  // Hold a command on either side of sharing the file to see each one running.
  const go = join(profile.root, "go");
  const check = join(profile.root, "check");
  profile.model.replies.push(
    {
      reasoning: "The notes are attached, so I will read them first.",
      toolCalls: [
        {
          name: "shell",
          arguments: {
            command: `cat attachments/*/notes.txt; until [ -e '${go}' ]; do sleep 0.1; done; cp attachments/*/notes.txt summary.txt`,
            description: "Read the notes",
          },
        },
        { name: "share_file", arguments: { path: "summary.txt" } },
        {
          name: "shell",
          arguments: {
            command: `until [ -e '${check}' ]; do sleep 0.1; done; wc -l summary.txt`,
            description: "Count summary lines",
          },
        },
      ],
    },
    { text: "The summary is shared." },
  );
  const window = await profile.launch({ host });
  const { editor, send, title, transcript } = parts(window);
  const sidebar = window.getByRole("navigation", { name: "Agents" });

  // The host created the first agent when it started with none.
  await expect(agentRow(window, "Assistant")).toBeVisible();

  // New agent asks for a name; the new agent's chat opens.
  await sidebar.getByRole("button", { name: "New agent" }).click();
  await window.getByRole("textbox", { name: "Name" }).fill("Researcher");
  await window.getByRole("button", { name: "Create agent" }).click();
  await expect(agentRow(window, "Researcher")).toBeVisible();
  await expect(title).toHaveText("Researcher");

  await pick(window, [
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from(notes) },
  ]);
  const chips = window.getByRole("list", { name: "Files to send" });
  await expect(chips).toContainText("notes.txt");
  await editor.fill("Summarise the attached notes");
  await send.click();
  await expect(
    transcript.getByRole("list", { name: "Files sent" }),
  ).toContainText("notes.txt");

  // The reasoning and the call are one line, which names the call while it runs, in its tool's
  // running verb with what it works on, and opens to a line each; the call's streams the
  // attached file's text and opens to show it.
  const run = transcript.getByRole("button", {
    name: "Running a command Read the notes",
    exact: true,
  });
  await expect(run).toBeVisible();
  await settled(transcript);
  await run.click();
  await expect(
    transcript.getByRole("button", { name: "Thought process" }),
  ).toBeVisible();
  const call = transcript
    .getByRole("button", { name: /Read the notes/ })
    .nth(1);
  await expect(call).toContainText("Running");
  // Opening the run must not add another waiting animation for the same reply.
  await window.emulateMedia({
    reducedMotion: "no-preference",
    forcedColors: "none",
  });
  expect(await transcript.evaluate(waitingLoops)).toBe(1);
  const waiting = transcript.getByText("Working…", { exact: true });
  await expect(waiting).toBeVisible();
  expect(await waiting.evaluate((label) => label.getAnimations().length)).toBe(
    1,
  );
  await window.emulateMedia({ reducedMotion: "reduce" });
  expect(await transcript.evaluate(waitingLoops)).toBe(0);
  await expect(waiting).toBeVisible();
  await window.emulateMedia({ reducedMotion: null, forcedColors: null });
  await settled(transcript);
  await call.click();
  await expect(call).toHaveAttribute("aria-expanded", "true");
  await expect(transcript.getByText(notes.trim())).toBeVisible();
  await expect(call).toContainText("Running");
  writeFileSync(go, "");

  // The file card arrives below the run. Its line must still name the command
  // in progress, even though the run is no longer the last part of the reply.
  await expect(
    transcript.getByRole("button", { name: "Open summary.txt" }),
  ).toBeVisible();
  await expect(
    transcript.getByRole("button", {
      name: "Running a command Count summary lines",
      expanded: true,
    }),
  ).toBeVisible();
  writeFileSync(check, "");

  // The finished reply keeps its answer and the shared file, and the run's line now says only how
  // long the turn worked, still open as the member left it with the call they opened
  // (design review): nothing collapses as the turn ends, and the call is in the past tense, its
  // output still shown.
  await expect(transcript).toContainText("The summary is shared.");
  await expect(
    transcript.getByRole("button", { name: /^Worked for \d+s$/ }),
  ).toHaveAttribute("aria-expanded", "true");
  await expect(
    transcript.getByRole("button", { name: "Thought process" }),
  ).toBeVisible();
  await expect(
    transcript.getByRole("button", {
      name: "Ran a command Read the notes",
      exact: true,
    }),
  ).toHaveAttribute("aria-expanded", "true");
  await expect(transcript.getByText(notes.trim())).toBeVisible();
  const saved = join(profile.root, "summary-downloaded.txt");
  await profile.answerDownload(saved);
  await settled(transcript);
  await transcript
    .getByRole("button", { name: "Download summary.txt" })
    .click();
  await expect
    .poll(() => existsSync(saved) && readFileSync(saved, "utf8"))
    .toBe(notes);
  // Open shows it in the file viewer, whose Open with your default app saves it in a temporary
  // folder and hands it to the system's app for its type.
  await profile.answerOpen();
  // Clicked once the view holds and its rows take the pointer (`settled`).
  await settled(transcript);
  await transcript.getByRole("button", { name: "Open summary.txt" }).click();
  const viewer = window.getByRole("dialog", { name: "summary.txt" });
  await expect(viewer).toContainText(notes.trim());
  await viewer.getByRole("button", { name: "More actions" }).click();
  await window
    .getByRole("menuitem", { name: "Open with your default app" })
    .click();
  await expect(window.getByRole("menu")).toBeHidden();
  await window.keyboard.press("Escape");
  await expect(viewer).toBeHidden();
  await expect
    .poll(async () =>
      (await profile.opened()).map((path) => [
        basename(path),
        readFileSync(path, "utf8"),
      ]),
    )
    .toEqual([["summary.txt", notes]]);

  // Deleting the agent says first that its computer goes with it.
  await sidebar.getByRole("button", { name: "Actions for Researcher" }).click();
  await window
    .getByRole("menu", { name: "Actions for Researcher" })
    .getByRole("menuitem", { name: "Delete agent…" })
    .click();
  await expect(window.getByRole("dialog")).toContainText(
    "and its computer with every file on it",
  );
  await window.getByRole("button", { name: "Delete agent" }).click();
  await expect(agentRow(window, "Researcher")).toHaveCount(0);
  // Its row went with it: focus is on New agent, not left on the page.
  await expect(
    sidebar.getByRole("button", { name: "New agent" }),
  ).toBeFocused();
  // Its computer went with it; the first agent's stays, and its chat shows.
  await expect.poll(() => readdirSync(profile.computers).length).toBe(1);
  await expect(title).toHaveText("Assistant");
});

// An installed host starts with no model key and the owner adds one in the app: the host then makes
// its first agent, whose replies are made with that key, and once the key is removed no model can
// run.
test("a key added in Settings › Models makes the first agent, whose calls carry that key, and removing it leaves no model", async ({
  profile,
}) => {
  const host = await profile.startHost({ modelKey: false });
  profile.model.replies.push({ text: "Hello from Claude." });
  const window = await profile.launch({ host });
  const { chat, editor, transcript } = parts(window);
  const noModel = "No AI model is set up yet.";
  await expect(chat).toContainText(noModel);

  await window.keyboard.press("Control+,");
  const settings = window.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("tab", { name: "Models" }).click();
  const anthropic = settings.getByRole("region", { name: "Anthropic" });
  await anthropic.getByLabel("Anthropic API key").fill("sk-ant-e2e");
  await anthropic.getByRole("button", { name: "Save key" }).click();
  await expect(anthropic).toContainText("Key saved on the agent host");
  await expect(anthropic.getByRole("table")).toBeVisible();
  await window.keyboard.press("Escape");

  await expect(agentRow(window, "Assistant")).toBeVisible();
  await agentRow(window, "Assistant").click();
  await editor.fill("Hello");
  await editor.press("Enter");
  await expect(transcript).toContainText("Hello from Claude.");
  expect(profile.model.keys).toEqual(["sk-ant-e2e"]);

  await window.keyboard.press("Control+,");
  await anthropic
    .getByRole("button", { name: "Remove the Anthropic key" })
    .click();
  await window.getByRole("button", { name: "Remove key" }).click();
  await expect(anthropic.getByLabel("Anthropic API key")).toBeVisible();
  await expect(anthropic.getByRole("table")).toHaveCount(0);
  await window.keyboard.press("Escape");
  await expect(chat).toContainText(noModel);
});

// A host restart under `just up` once flashed Reconnecting… in the chat. A short loss stays out of
// sight, and a message sent while the host is down goes out once when it is back, through the same
// submission.
test("a host restart mid-chat shows nothing, and a message sent while it is down goes out once when it is back", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    { text: "The first answer." },
    { text: "The second answer." },
  );
  const window = await profile.launch({ host });
  const { editor, transcript, userMessages } = parts(window);
  await editor.fill("Before the restart");
  await editor.press("Enter");
  await expect(transcript).toContainText("The first answer.");
  const seen = await watchForFlashes(window);

  await profile.stopHost();
  await editor.fill("Sent while the host is down");
  await editor.press("Enter");
  await expect(transcript).toContainText("Sent while the host is down");
  await profile.startHost();

  await expect(transcript).toContainText("The second answer.");
  await expect(
    window.getByRole("status").filter({ hasText: "Reply complete" }),
  ).toBeAttached();
  await expect(userMessages).toHaveCount(2);
  expect(await seen()).toEqual([]);
});

// New message's To: field: while a name is typed but not chosen the message waits, the chosen
// agent is a chip that Backspace removes, and what is written with no recipient goes to the agent
// chosen next.
test("New message holds Send while a recipient is typed, Backspace removes the chosen one, and a draft without one goes to the next", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  const { agent } = await client.request("agent/create", {
    name: "Researcher",
  });
  await client.request("thread/subscribe", {
    threadId: agent.chatId,
    afterSeq: null,
  });
  await sendFrom(client, agent.chatId, "First for Researcher");
  await client.close();
  const window = await profile.launch({ host });
  const { chat, editor, send, transcript, pane } = parts(window);
  const to = window.getByRole("group", { name: "To:" });
  const find = window.getByRole("combobox", { name: "Find an agent" });
  const model = chat.getByRole("button", { name: /^Choose a model/ });

  await window.getByRole("button", { name: /New message/ }).click();
  await expect(to).toContainText("Assistant");
  await expect(editor).toBeFocused();
  await editor.fill("A draft for Assistant");
  // Reopening on the same agent must clear the typed name before Send is available again.
  await find.fill("Res");
  await window.keyboard.press("Control+n");
  await expect(find).toHaveValue("");
  await expect(editor).toBeFocused();
  await find.fill("Res");
  await expect(send).toHaveAttribute("aria-disabled", "true");
  // Choosing a model also moves the draft into a thread of the recipient.
  await expect(model).toBeDisabled();
  // Forced, since Playwright waits for a button marked aria-disabled; the mouse still presses it.
  await send.click({ force: true });
  await find.press("Enter");
  await expect(to).toContainText("Researcher");
  await expect(editor).toBeFocused();
  await expect(transcript).toContainText("First for Researcher");
  await expect(transcript).not.toContainText("A draft for Assistant");

  // Backspace in the empty field selects the chip and a second removes it: no agent's chat shows.
  await find.press("Backspace");
  await window.keyboard.press("Backspace");
  await expect(
    to.getByRole("button", { name: "Remove Researcher" }),
  ).toHaveCount(0);
  await expect(transcript).not.toContainText("First for Researcher");
  await expect(model).toBeHidden();
  await editor.press("Control+f");
  await expect(chat.getByRole("searchbox")).toBeHidden();
  await editor.fill("/memory");
  await editor.press("Enter");
  await expect(editor).toHaveValue("/memory");
  await editor.fill("For whoever");
  await editor.press("Control+Alt+Enter");
  await expect(pane).toBeHidden();
  await find.fill("Res");
  await find.press("Enter");
  await expect(transcript).toContainText("First for Researcher");
  await expect(editor).toHaveValue("For whoever");
  await expect(model).toBeEnabled();
});

test("a file send that finishes after To is cleared leaves the unaddressed draft open", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host });
  const { chat, editor, send, sidebar } = parts(window);
  const upload = await profile.holdReplies(["file/upload"]);
  profile.model.replies.push({ text: "Received the memo." });
  await sidebar.getByRole("button", { name: "New message" }).click();
  const remove = chat.getByRole("button", { name: "Remove Assistant" });
  await expect(remove).toBeVisible();
  await deliver(editor, "drop", [
    { name: "memo.txt", mimeType: "text/plain", bytes: [65] },
  ]);
  await editor.press("Enter");
  await expect.poll(upload.held).toBe(1);
  await remove.click();
  await editor.fill("For whoever");
  await upload.release();
  await expect(sidebar).toContainText("Received the memo.");
  await expect(editor).toHaveValue("For whoever");
  await expect(send).toBeDisabled();
});

test("removing the recipient leaves the queue in its chat and a new question unread until the chat shows again", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host });
  const { chat, editor, stop } = parts(window);
  const waiting = chat.getByRole("list", { name: "Messages waiting to send" });
  const question = chat.getByRole("region", {
    name: "Question from the agent",
  });
  const activity = window.getByRole("button", { name: /^Activity/ });
  const reply = profile.model.stream();
  await editor.fill("Plan the move");
  await editor.press("Enter");
  await reply.write("The truck is available.");
  await expect(chat).toContainText("The truck is available.");
  await editor.fill("Ask me the day");
  await editor.press("Control+Enter");
  await expect(waiting).toContainText("Sends after this reply");

  await window.keyboard.press("Control+n");
  await chat.getByRole("button", { name: "Remove Assistant" }).click();
  // Edit here would copy the previous agent's message into the unaddressed draft.
  await expect(waiting).toBeHidden();
  await expect(stop).toBeHidden();
  await editor.fill("For whoever");
  profile.model.replies.push({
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
  });
  await reply.close();
  await expect(activity).toHaveAccessibleName("Activity 1 unread");
  await expect(question).toBeHidden();
  const find = chat.getByRole("combobox", { name: "Find an agent" });
  await find.fill("Assistant");
  await find.press("Enter");
  await expect(question).toContainText("Which day?");
  await expect(activity).toHaveAccessibleName("Activity");
  await expect(editor).toHaveValue("For whoever");
});

// Codex review of the polish branch: a job is one row of its run, the call's, which keeps the
// call's details and its place as the command moves to the background, open and focused; Show in
// chat in Background work opens the run again at that row.
test("a command that moves to the background stays the same row, open and focused, and Show in chat brings it back into view", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    {
      toolCalls: [
        {
          name: "shell",
          arguments: {
            command: "echo exporting; exec tail -f /dev/null",
            description: "Export the ledger",
            wait_seconds: 2,
          },
        },
      ],
    },
    // Long enough to take the run out of view, for Show in chat.
    {
      text: Array.from(
        { length: 40 },
        (_, n) => `Paragraph ${n + 1} of the report.`,
      ).join("\n\n"),
    },
  );
  const window = await profile.launch({ host });
  const { editor, transcript } = parts(window);
  // Let the window see the move only once the member has opened the foreground call.
  const release = await profile.holdEvents("task");
  await editor.fill("Export the ledger");
  await editor.press("Enter");
  // The run's line, while the command runs in the foreground, then the command's row in it.
  const job = transcript.getByRole("button", { name: /Export the ledger/ });
  await job.first().press("Enter");
  await job.nth(1).press("Enter");
  const row = job.last();
  await expect(row).toHaveAttribute("aria-expanded", "true");
  await expect(row).not.toContainText("in the background");
  await expect(row).toBeFocused();
  await release();
  await expect(transcript).toContainText("Paragraph 40 of the report.");
  await expect(row).toContainText("Running in the background");
  await expect(row).toHaveAttribute("aria-expanded", "true");
  await expect(row).toBeFocused();
  await expect(job).toHaveCount(1);

  // Closed and scrolled away, the run opens again at the task's row.
  await transcript
    .getByRole("button", { name: /^Worked for/, expanded: true })
    .press("Enter");
  await expect(job).toHaveCount(0);
  await settled(transcript);
  await transcript.hover();
  await window.mouse.wheel(0, 100_000);
  await expect(
    transcript.getByRole("button", { name: /^Worked for/ }),
  ).not.toBeInViewport();
  await window.getByRole("tab", { name: /^Background work/ }).click();
  await window
    .getByRole("region", { name: "Background work" })
    .getByRole("button", { name: "Show in chat" })
    .click();
  await expect(window.getByRole("tab", { name: "Messages" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(row).toBeInViewport();
});

// As Claude Code Desktop's steer and queue: while the agent works, Enter sends a message into its
// reply at its next step and Ctrl+Enter queues one for after it, which goes as a turn of its own.
test("while the agent works, Enter sends a message into its reply, and Ctrl+Enter queues one for after it", async ({
  profile,
}) => {
  const host = await profile.startHost();
  // The command holds until the test lets it go, so the messages are sent while the reply runs.
  const go = join(profile.root, "go");
  profile.model.replies.push(
    {
      toolCalls: [
        {
          name: "shell",
          arguments: {
            command: `until [ -e '${go}' ]; do sleep 0.1; done`,
            description: "Check the figures",
          },
        },
      ],
    },
    { text: "Filing for 2026." },
    { text: "The VAT is next." },
  );
  const window = await profile.launch({ host });
  const { editor, transcript, userMessages } = parts(window);
  const row = (text: string) =>
    window
      .getByRole("list", { name: "Messages waiting to send" })
      .getByRole("listitem")
      .filter({ hasText: text });

  await editor.fill("File my taxes");
  await editor.press("Enter");
  await expect(transcript).toContainText("Check the figures");
  await editor.fill("Use 2026");
  await editor.press("Enter");
  await expect(row("Use 2026")).toContainText("Sends at the next step");
  await editor.fill("Then the VAT");
  await editor.press("Control+Enter");
  await expect(row("Then the VAT")).toContainText("Sends after this reply");

  writeFileSync(go, "");
  await expect(transcript).toContainText("Filing for 2026.");
  await expect(transcript).toContainText("The VAT is next.");
  await expect(userMessages).toHaveCount(3);
});
