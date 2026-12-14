// The app against an agent host with plain-process computers and the stand-in model, which scripts
// reasoning, a command, a shared file and a reply.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { prefixSize } from "../../runner/scripts/prefix-size.ts";
import { catalogue } from "../../runner/src/catalogue.ts";
import { keptTokens } from "../../runner/src/compaction.ts";
import { config } from "../../runner/src/config.ts";
import { contextLimit, tokensAt } from "../../runner/src/counting.ts";
import { startMcpServer } from "../../runner/src/fixtures/mcp-server.ts";
import { loadPrompts } from "../../runner/src/prompt.ts";
import {
  agentRow,
  expect,
  firstAgent,
  type ModelRequest,
  marked,
  parts,
  pick,
  test,
  watchForFlashes,
} from "./app.ts";

const notes = "Meeting notes: send the offer on Friday.\n";

// A read, search or command that succeeds, with its output streamed: one ordered call that streams
// its output while it runs and opens on click, in a run of work whose one line says Worked for once
// the reply is done, as in Codex's desktop app, and stays where it is; agents created, renamed and
// deleted after a confirmation; files both ways.
test("an agent works on an attached file, shares the result, and is renamed and deleted", async ({
  profile,
}) => {
  const host = await profile.startHost();
  // The command holds until the test lets it go, so the flow sees it running.
  const go = join(profile.root, "go");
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
      ],
    },
    { text: "The summary is shared." },
  );
  const window = await profile.launch({ host });
  const { editor, send, title, transcript } = parts(window);
  const sidebar = window.getByRole("navigation", { name: "Agents" });

  // The host created the first agent when it started with none.
  await expect(agentRow(window, "Assistant")).toBeVisible();

  // New agent asks for a name and a colour, the next one chosen; the new agent's chat opens.
  await sidebar.getByRole("button", { name: "New agent" }).click();
  await expect(window.getByRole("radio", { name: "Iris" })).toBeChecked();
  await window.getByRole("textbox", { name: "Name" }).fill("Researcher");
  await window.getByTitle("Violet").click();
  await expect(window.getByRole("radio", { name: "Violet" })).toBeChecked();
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
  await run.click();
  await expect(
    transcript.getByRole("button", { name: "Thought process" }),
  ).toBeVisible();
  const call = transcript
    .getByRole("button", { name: /Read the notes/ })
    .nth(1);
  await expect(call).toContainText("Running");
  await call.click();
  await expect(call).toHaveAttribute("aria-expanded", "true");
  await expect(transcript.getByText(notes.trim())).toBeVisible();
  await expect(call).toContainText("Running");
  writeFileSync(go, "");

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
  await transcript
    .getByRole("button", { name: "Download summary.txt" })
    .click();
  await expect
    .poll(() => existsSync(saved) && readFileSync(saved, "utf8"))
    .toBe(notes);
  // Open shows it in the file viewer, whose Open with your default app saves it in a temporary
  // folder and hands it to the system's app for its type.
  await profile.answerOpen();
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

  // An agent's draft keeps its file and text while the member looks at another agent; nothing
  // reaches the host until Send.
  await pick(window, [
    { name: "plan.txt", mimeType: "text/plain", buffer: Buffer.from("Plan") },
  ]);
  await editor.fill("Now the plan");
  await agentRow(window, "Assistant").getByRole("button").first().click();
  await expect(title).toHaveText("Assistant");
  await expect(editor).toHaveValue("");
  await agentRow(window, "Researcher").getByRole("button").first().click();
  await expect(chips).toContainText("plan.txt");
  await expect(editor).toHaveValue("Now the plan");

  // Agent details opens on Settings: Close with an unsaved name and model asks first, and
  // Save changes sends them with where its chats compact.
  await sidebar.getByRole("button", { name: "Actions for Researcher" }).click();
  await window.getByRole("menuitem", { name: "Agent settings…" }).click();
  const details = window
    .getByRole("dialog")
    .filter({ has: window.getByRole("tab", { name: "Settings" }) });
  await expect(details.getByRole("tab", { name: "Settings" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const save = details.getByRole("button", { name: "Save changes" });
  await expect(save).toHaveAttribute("aria-disabled", "true");
  await details.getByRole("textbox", { name: "Name" }).fill("Analyst");
  // The agent's model, from the host's list, saved with the name: the picker opens on its
  // search, with the proxy's section showing three models and folding the fourth, the chosen one's
  // details beside; the arrow keys reach "1 more model", Enter unfolds it, and a search picks.
  const modelButton = details.getByRole("button", { name: "Model" });
  await expect(modelButton).toContainText("GPT-6.2 Sol · 1M");
  await expect(modelButton).toContainText("ChatGPT subscription");
  await modelButton.click();
  const picker = window.getByRole("dialog", { name: "Choose a model" });
  const search = picker.getByRole("combobox", { name: "Search models" });
  await expect(search).toBeFocused();
  await expect(
    picker.getByRole("group", { name: /chatgpt subscription/i }),
  ).toBeVisible();
  await expect(
    picker.getByRole("heading", { name: "GPT-6.2 Sol" }),
  ).toBeVisible();
  await expect(picker).toContainText("1M tokens");
  const unfold = picker.getByRole("option", { name: "1 more model" });
  await search.press("ArrowDown");
  await search.press("ArrowDown");
  await search.press("ArrowDown");
  await expect(unfold).toHaveAttribute("aria-selected", "true");
  await search.press("Enter");
  await expect(unfold).toHaveCount(0);
  await expect(
    picker.getByRole("option", { name: /^GPT-5\.6 Luna/ }),
  ).toHaveAttribute("aria-selected", "true");
  await search.fill("terra");
  await expect(picker.getByRole("option")).toHaveCount(1);
  await search.press("Enter");
  await expect(picker).toHaveCount(0);
  const modelName = "GPT-6.1 Terra";
  await expect(modelButton).toContainText(`${modelName} · 1M`);
  await expect(modelButton).toBeFocused();
  // Manage models… opens Settings on Models over the details; closing it comes back here.
  await modelButton.click();
  await picker.getByRole("button", { name: "Manage models…" }).click();
  const settings = window.getByRole("dialog", { name: "Settings" });
  await expect(
    settings.getByRole("heading", { name: "Models", exact: true }),
  ).toBeFocused();
  await window.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
  await expect(modelButton).toBeFocused();
  // From the keyboard too, where the heading that takes focus shows no ring (a heading is no
  // control).
  await window.keyboard.press("Enter");
  await picker.getByRole("button", { name: "Manage models…" }).focus();
  await window.keyboard.press("Enter");
  const models = settings.getByRole("heading", { name: "Models", exact: true });
  await expect(models).toBeFocused();
  expect(
    await models.evaluate((heading) => heading.matches(":focus-visible")),
  ).toBe(true);
  await expect(models).toHaveCSS("outline-style", "none");
  await window.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
  await expect(modelButton).toBeFocused();
  const compactButton = details.getByRole("button", {
    name: "Compact automatically at",
  });
  await expect(compactButton).toHaveText("When full (default)");
  await compactButton.click();
  await window.getByRole("menuitemradio", { name: "400K tokens" }).click();
  await expect(compactButton).toHaveText("400K tokens");
  await expect(window.getByRole("menu")).toHaveCount(0);
  await window.keyboard.press("Escape");
  const discard = window.getByRole("dialog", { name: "Discard changes?" });
  await expect(
    discard.getByRole("button", { name: "Keep editing" }),
  ).toBeFocused();
  await discard.getByRole("button", { name: "Keep editing" }).click();
  await expect(details.getByRole("textbox", { name: "Name" })).toHaveValue(
    "Analyst",
  );
  await save.click();
  await expect(details.getByRole("heading", { name: "Analyst" })).toBeVisible();
  await expect(save).toHaveAttribute("aria-disabled", "true");
  await expect(modelButton).toContainText(`${modelName} · 1M`);
  await expect(compactButton).toHaveText("400K tokens");
  const settingsClient = await profile.hostClient();
  const analyst = (await settingsClient.request("agent/list", {})).agents.find(
    ({ name }) => name === "Analyst",
  );
  expect(analyst?.compactAt).toBe(400_000);
  await settingsClient.close();
  await expect(window.getByRole("menu")).toHaveCount(0);
  await window.keyboard.press("Escape");
  await expect(details).toHaveCount(0);
  await expect(agentRow(window, "Analyst")).toBeVisible();
  await expect(title).toHaveText("Analyst");

  // The header's More menu: each tab of the agent's details, then the row's own items in the row's
  // order, which act as the row's do, Reset chat and Delete agent last in red.
  const more = window
    .getByRole("main")
    .getByRole("button", { name: "More", exact: true });
  await more.click();
  await expect(window.getByRole("menuitem")).toHaveText([
    "Agent settings…",
    "Routines…",
    "Connections…",
    "Memory…",
    "Skills…",
    "Pin",
    "Mark as unread",
    "Make primary agent",
    "Hide from list",
    "Archive agent…",
    "Reset chat…",
    "Delete agent…",
  ]);
  await window.getByRole("menuitem", { name: "Connections…" }).click();
  await expect(
    details.getByRole("tab", { name: "Connections" }),
  ).toHaveAttribute("aria-selected", "true");
  await window.keyboard.press("Escape");
  await expect(details).toHaveCount(0);
  // Focus comes back to More, which opened the details.
  await expect(more).toBeFocused();
  // Reset chat from there: the emptied chat's message box takes focus.
  await more.click();
  await window.getByRole("menuitem", { name: "Reset chat…" }).click();
  await window
    .getByRole("dialog", { name: "Reset the chat with Analyst?" })
    .getByRole("button", { name: "Reset chat" })
    .click();
  await expect(editor).toBeFocused();
  await more.click();
  await window.getByRole("menuitem", { name: "Pin" }).click();
  await expect(
    sidebar.getByRole("button", { name: /^Analyst, Pinned/ }),
  ).toBeVisible();

  await sidebar.getByRole("button", { name: "Actions for Analyst" }).click();
  await window
    .getByRole("menu", { name: "Actions for Analyst" })
    .getByRole("menuitem", { name: "Delete agent…" })
    .click();
  await expect(window.getByRole("dialog")).toContainText(
    "and its computer with every file on it",
  );
  await window.getByRole("button", { name: "Delete agent" }).click();
  await expect(agentRow(window, "Analyst")).toHaveCount(0);
  // Its row went with it: focus is on New agent, not left on the page.
  await expect(
    sidebar.getByRole("button", { name: "New agent" }),
  ).toBeFocused();
  // Its computer went with it; the first agent's stays, and its chat shows.
  await expect.poll(() => readdirSync(profile.computers).length).toBe(1);
  await expect(title).toHaveText("Assistant");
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

// Through the real runner: the agent asks and goes on, and the member answers from the card, which
// wakes the agent with the answer as a message naming the question; memory saved in the agent's
// menu is in its empty chat's first request; a Connect card opens Add connection filled with the
// proposal, and the server added reaches the agent at its next turn.
test("the member answers the agent's question from its card, gets a reaction to thanks, answers several questions on one card, memory saved in the agent's menu reaches its chat, and a Connect card adds its server, whose calls show its own name", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const remote = await startMcpServer({ serverInfo: { title: "Team notes" } });
  profile.model.replies.push(
    {
      toolCalls: [
        {
          name: "ask_user",
          arguments: {
            questions: [
              {
                header: "Question",
                question: "Which format?",
                options: ["Table", "List"],
              },
            ],
          },
        },
      ],
    },
    {
      text: "I'll wait for the format you choose, and meanwhile I will outline the report.",
    },
    { text: "A table it is." },
    { toolCalls: [{ name: "react", arguments: { emoji: "❤️" } }] },
    { text: "Noted." },
    {
      toolCalls: [
        {
          name: "ask_user",
          arguments: {
            questions: [
              {
                header: "Tone",
                question: "Which tone?",
                options: ["Friendly", "Firm"],
              },
              {
                header: "Invoices",
                question: "Which invoices should it list?",
                options: ["2026-071", "2026-088", "2026-102"],
                multiSelect: true,
              },
              {
                header: "Late fee",
                question: "Add the € 40 late fee?",
                options: ["Yes", "No"],
              },
            ],
          },
        },
      ],
    },
    { text: "I'll wait for your answers." },
    { text: "Drafting a firm reminder." },
    {
      toolCalls: [
        {
          name: "connect_server",
          arguments: { name: "notes", url: remote.url },
        },
      ],
    },
    { text: "Add it when you're ready." },
    { text: "Your notes are connected." },
    {
      toolCalls: [
        {
          name: "call_tool",
          arguments: { id: "notes.echo", input: { text: "hello" } },
        },
      ],
    },
    { text: "Your notes said hello." },
  );
  const window = await profile.launch({ host });
  const { editor, transcript, title } = parts(window);
  // The agent's details open from its name in the chat's header.
  await title.getByRole("button").click();
  const menu = window.getByRole("dialog");
  await menu.getByRole("tab", { name: "Memory" }).click();
  await menu
    .getByRole("textbox", { name: "Memory" })
    .fill("The member likes tables.");
  // Typed memory outlives a switch of tabs, and Escape asks before it drops it.
  await menu.getByRole("tab", { name: "Skills" }).click();
  await menu.getByRole("tab", { name: "Memory" }).click();
  await menu.getByRole("textbox", { name: "Memory" }).click();
  await window.keyboard.press("Escape");
  await window
    .getByRole("dialog", { name: "Discard changes?" })
    .getByRole("button", { name: "Keep editing" })
    .click();
  await expect(menu.getByRole("textbox", { name: "Memory" })).toHaveValue(
    "The member likes tables.",
  );
  // Keep editing gives focus back to the field the member was in.
  await expect(menu.getByRole("textbox", { name: "Memory" })).toBeFocused();
  await menu.getByRole("button", { name: "Save memory" }).click();
  await expect(menu.getByRole("status")).toHaveText("Saved");
  await menu.getByRole("button", { name: "Close", exact: true }).click();

  // The reply after the question streams slowly, so the member answers while the turn runs.
  profile.model.msPerWord = 300;
  await editor.fill("Make the report");
  await editor.press("Enter");

  // The card is answered in the request box above the message box; in the transcript it is a row
  // of the run that asked it, like any call.
  const card = window.getByRole("region", { name: "Question from the agent" });
  await expect(card).toContainText("Which format?");
  await expect(transcript).toContainText("I'll wait");
  await expect(transcript).not.toContainText("Which format?");
  await transcript
    .getByRole("button", { name: /^Worked/ })
    .first()
    .click();
  await expect(transcript).toContainText("Asked you a question:Which format?");
  profile.model.msPerWord = 0;
  await card.getByRole("button", { name: "Table" }).click();
  await expect(card).toHaveCount(0);
  await expect(transcript).toContainText("Answered: Table");
  // Answered before the reply ended: the card took the answer while the turn ran.
  await expect(transcript).not.toContainText("outline the report.");
  await expect(transcript).toContainText("outline the report.");
  await expect(transcript).toContainText("A table it is.");
  const sent = profile.model.requests as ModelRequest[];
  const answer = JSON.stringify(sent[2]?.messages.at(-1));
  expect(answer).toContain("the user chose one of your options");
  expect(answer).toContain("Table");

  const system = sent[0]?.messages
    .filter(({ role }) => role === "system")
    .map(({ content }) => content);
  expect(JSON.stringify(system)).toContain("The member likes tables.");

  // A thanks gets the agent's reaction in place of a reply: the turn ends silent, and the
  // heart the model chose sits under the member's message as a Slack pill, drawn in the bundled
  // emoji font, with no step for the call, no reply, no empty-reply line and no Seen.
  await editor.fill("thanks");
  await editor.press("Enter");
  await expect(transcript.getByText("thanks", { exact: true })).toBeVisible();
  const client = await profile.hostClient();
  const agent = await firstAgent(client);
  await expect
    .poll(async () => {
      const { snapshot } = await client.request("thread/subscribe", {
        threadId: agent.chatId,
        afterSeq: null,
      });
      return snapshot?.turns.at(-1);
    })
    .toMatchObject({ status: "completed", silent: true });
  await client.close();
  await expect(
    window.getByRole("button", { name: "Stop", exact: true }),
  ).toHaveCount(0);
  const thanked = transcript.locator("[data-row]", {
    has: window.getByText("thanks", { exact: true }),
  });
  const pill = thanked.getByRole("button", {
    name: "Assistant reacted with ❤️",
  });
  await expect(pill).toHaveText("❤️1");
  expect(
    await window.evaluate(() =>
      [...document.fonts].some(
        (font) =>
          font.family.includes("Noto Color Emoji") && font.status === "loaded",
      ),
    ),
  ).toBe(true);
  // Tab from the message reaches its pill, which names who reacted for the keyboard too; Enter
  // and Space hide and show that again, and Tab goes on past it.
  const attribution = window
    .getByRole("tooltip")
    .filter({ hasText: "Assistant reacted with ❤️" });
  await thanked.focus();
  await window.keyboard.press("Tab");
  await expect(pill).toBeFocused();
  await expect(attribution).toHaveCount(1);
  await window.keyboard.press("Enter");
  await expect(attribution).toHaveCount(0);
  await window.keyboard.press("Enter");
  await expect(attribution).toHaveCount(1);
  await window.keyboard.press("Space");
  await expect(attribution).toHaveCount(0);
  await window.keyboard.press("Space");
  await expect(attribution).toHaveCount(1);
  await expect(pill).toBeFocused();
  await window.keyboard.press("Tab");
  await expect(pill).not.toBeFocused();
  await expect(
    thanked.getByRole("button", { name: "Reply in thread to your message" }),
  ).toBeFocused();
  await expect(attribution).toHaveCount(0);
  await pill.hover();
  await expect(attribution).toHaveCount(1);
  await expect(transcript.getByText("Seen", { exact: true })).toHaveCount(0);
  await expect(transcript).not.toContainText("React with");
  // A reaction stays with its message when the chat goes on, unlike Seen did.
  await editor.fill("Next report");
  await editor.press("Enter");
  await expect(transcript).toContainText("Noted.");
  await expect(pill).toBeVisible();
  await expect(transcript).not.toContainText("NO_REPLY");
  await expect(transcript).not.toContainText("The reply came back empty.");
  // The next request holds the reaction as its call's result, with no NO_REPLY after it.
  expect(JSON.stringify(sent[4]?.messages.at(-2))).toContain("Reacted with ❤️");

  // Several questions on one card: a chip per question, one answer moving on, several
  // with Next, one left for Submit to send as skipped, and one message to the agent for all of them.
  await editor.fill("Prepare the reminder");
  await editor.press("Enter");
  const several = window.getByRole("region", {
    name: "Questions from the agent",
  });
  const steps = several.getByRole("tablist", { name: "Questions" });
  await expect(steps.getByRole("tab")).toHaveText([
    "Tone",
    "Invoices",
    "Late fee",
    "Submit",
  ]);
  await expect(transcript).toContainText("I'll wait for your answers.");
  await expect(several.getByRole("tabpanel")).toHaveAccessibleDescription(
    "Which tone?",
  );
  await several.getByRole("button", { name: "Firm" }).click();
  // Choosing moves on, and focus goes to the next chip with it.
  const invoices = steps.getByRole("tab", { name: "Invoices", exact: true });
  await expect(invoices).toHaveAttribute("aria-selected", "true");
  await expect(invoices).toBeFocused();
  await expect(
    steps.getByRole("tab", { name: "Tone, answered" }),
  ).toBeVisible();
  await several.getByRole("checkbox", { name: "2026-071" }).click();
  await several.getByRole("checkbox", { name: "2026-102" }).click();
  await several.getByRole("button", { name: "Next" }).click();
  await expect(steps.getByRole("tab", { name: "Late fee" })).toBeFocused();
  await window.keyboard.press("ArrowRight");
  await expect(steps.getByRole("tab", { name: "Submit" })).toBeFocused();
  await expect(several.getByRole("definition")).toHaveText([
    "Firm",
    "2026-071, 2026-102",
    "Skipped",
  ]);
  // Sent once the turn has ended, the answers wake the agent, its reply after the run whose row
  // now says the card was answered; no line says it again.
  await expect(
    window.getByRole("button", { name: "Stop", exact: true }),
  ).toHaveCount(0);
  await several.getByRole("button", { name: "Send answers" }).click();
  await expect(transcript).toContainText("Drafting a firm reminder.");
  await expect(transcript).not.toContainText("Your answers");
  await expect(several).toHaveCount(0);
  await transcript
    .getByRole("button", { name: /^Worked/ })
    .last()
    .click();
  await expect(transcript).toContainText("Asked you 3 questions:");
  // Its row opens to what was sent.
  await transcript
    .getByRole("button", { name: "Answered", exact: true })
    .click();
  await expect(transcript).toContainText("2026-071, 2026-102");
  // Activity keeps one row for the card, with its count and, settled, how.
  const rail = window.getByRole("navigation", { name: "Main" });
  await rail.getByRole("button", { name: /^Activity/ }).click();
  await expect(
    window
      .getByRole("navigation", { name: "Activity" })
      .getByRole("button", { name: /^Asked you 3 questions, .*, Answered$/ }),
  ).toHaveCount(1);
  await rail.getByRole("button", { name: /^Agents/ }).click();
  const answers = JSON.stringify(sent[7]?.messages.at(-1));
  expect(answers).toContain("the user answered 2 of 3 and skipped the rest");
  expect(answers).toContain("Firm");

  await editor.fill("Use my notes");
  await editor.press("Enter");
  const connect = window.getByRole("region", {
    name: "Connection suggested",
  });
  await connect.getByRole("button", { name: "Add connection…" }).click();
  const form = window.getByRole("dialog", { name: "Add connection" });
  await expect(form.getByRole("textbox", { name: "Name" })).toHaveValue(
    "notes",
  );
  await form.getByRole("button", { name: "Add connection" }).click();
  await expect(transcript).toContainText("Your notes are connected.");
  await expect(connect).toHaveCount(0);
  await transcript
    .getByRole("button", { name: /^Worked/ })
    .last()
    .click();
  await expect(transcript).toContainText("Proposed a connection:notes");
  await expect(transcript).toContainText("Connected");
  expect(JSON.stringify(sent[10]?.messages.at(-1))).toContain(
    "It is connected.",
  );

  // The server's call carries its own name, beside the member's for it, and the tool's, as
  // ChatGPT labels an app's call.
  await editor.fill("Say hello from my notes");
  await editor.press("Enter");
  await expect(transcript).toContainText("Your notes said hello.");
  await transcript
    .getByRole("button", { name: /^Worked for/ })
    .last()
    .click();
  await expect(
    transcript.getByRole("button", {
      name: "Called Team notes (notes) · Echo 1 line",
    }),
  ).toBeVisible();
  await remote.close();
});

// Open cards step through the request box above the message box, "{i} of {n}" with Previous and
// Next, each answered at once; a card's line in the transcript shows it there. A thread with an
// open card waits on the member on the Threads tab, whose Close all closes the cards of the threads
// it lists and leaves the chat's own card in its box.
test("open cards step through the request box, a card's line shows it there, and Close all on the Threads tab closes what waits in threads", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const ask = (question: string, options: string[]) => ({
    name: "ask_user",
    arguments: { questions: [{ header: "Question", question, options }] },
  });
  profile.model.replies.push(
    {
      toolCalls: [
        ask("Which year?", ["2025", "2026"]),
        ask("Joint or single?", ["Joint", "Single"]),
      ],
    },
    { text: "Two things to settle." },
    { text: "Single it is." },
    { toolCalls: [ask("Which quarter?", ["Q1", "Q2"])] },
    { text: "Waiting on the quarter." },
    { text: "Noted." },
  );
  const window = await profile.launch({ host });
  const { editor, transcript } = parts(window);
  await editor.fill("File my taxes");
  await editor.press("Enter");
  await expect(transcript).toContainText("Two things to settle.");
  await expect(
    window.getByRole("button", { name: "Stop", exact: true }),
  ).toHaveCount(0);

  const box = window
    .getByRole("main")
    .getByRole("region", { name: "Open questions" });
  await expect(box).toContainText("1 of 2");
  await expect(box).toContainText("Which year?");
  // What the member types stays with its card through Next, Previous and folding. The heading is
  // the toggle; folded, it still says what waits.
  const own = box.getByRole("textbox", { name: "Your answer" });
  await own.fill("The last one");
  await box.getByRole("button", { name: "Next question" }).click();
  await box.getByRole("button", { name: "Previous question" }).click();
  const heading = box.getByRole("button", { name: "Question", exact: true });
  await expect(heading).toHaveAttribute("aria-expanded", "true");
  await heading.click();
  const folded = box.getByRole("button", { name: "2 questions" });
  await expect(folded).toHaveAttribute("aria-expanded", "false");
  await expect(own).toBeHidden();
  // What it controls stays, hidden.
  expect(
    await folded.evaluate(
      (button) =>
        document.getElementById(button.getAttribute("aria-controls") ?? "")
          ?.hidden,
    ),
  ).toBe(true);
  await expect(box).not.toContainText("1 of 2");
  // By keyboard too.
  await folded.press("Enter");
  await expect(heading).toHaveAttribute("aria-expanded", "true");
  await expect(own).toHaveValue("The last one");
  await box.getByRole("button", { name: "Next question" }).click();
  await expect(box).toContainText("2 of 2");
  await expect(box).toContainText("Joint or single?");
  // A card's Answer in its run's row shows that card in the box and focuses it.
  await transcript
    .getByRole("button", { name: /^Worked/ })
    .first()
    .click();
  await transcript.getByRole("button", { name: "Answer" }).first().click();
  await expect(box).toContainText("1 of 2");
  await expect(box).toBeFocused();
  await window.keyboard.press("Alt+ArrowRight");
  await expect(box).toContainText("Joint or single?");
  await box.getByRole("button", { name: "Single" }).click();
  await expect(transcript).toContainText("Answered: Single");
  await expect(transcript).toContainText("Single it is.");
  await expect(box).toContainText("Which year?");
  await expect(box).not.toContainText("of 2");

  // The tabs stay as they are while cards come and go: no Questions tab.
  const tabs = window.getByRole("main").getByRole("tablist", { name: "Chat" });
  await expect(tabs.getByRole("tab")).toHaveText([
    /^Messages/,
    "Threads",
    /^Background/,
  ]);
  // The chat's own card waits in its box: Messages carries the needs-you count badge.
  const messages = tabs.getByRole("tab", { name: /^Messages/ });
  await expect(messages).toHaveAccessibleName("Messages Needs you 1");
  // The ink badge, not a grey count.
  await expect(messages.getByText("1", { exact: true })).toHaveCSS(
    "background-color",
    "rgb(23, 23, 21)",
  );
  // Folded, the box stays folded for the window's session, also in a thread's box.
  await box.getByRole("button", { name: "Question", exact: true }).click();
  await expect(box.getByRole("button", { name: "1 question" })).toBeVisible();

  // A thread whose agent asks waits on the member: the Threads tab counts it and lists it first.
  await transcript
    .getByRole("button", { name: "Reply in thread", exact: true })
    .last()
    .press("Enter");
  const { pane, paneEditor } = parts(window);
  await paneEditor.fill("Which quarter is it?");
  await paneEditor.press("Enter");
  await expect(pane).toContainText("Waiting on the quarter.");
  // A card that arrives neither unfolds the box nor takes focus.
  const paneBox = pane.getByRole("region", { name: "Open questions" });
  await expect(
    paneBox.getByRole("button", { name: "1 question" }),
  ).toHaveAttribute("aria-expanded", "false");
  await expect(paneBox.getByText("Which quarter?")).toBeHidden();
  await expect(paneEditor).toBeFocused();
  await paneBox.getByRole("button", { name: "1 question" }).click();
  await expect(paneBox.getByText("Which quarter?")).toBeVisible();
  await pane.getByRole("button", { name: "Close thread" }).click();
  const threads = tabs.getByRole("tab", { name: /^Threads/ });
  await expect(threads).toHaveAccessibleName("Threads Waiting for you 1");
  await threads.click();
  const page = window.getByRole("region", { name: "Threads" });
  await expect(
    page.getByRole("button", { name: /^Which quarter is it\?/ }),
  ).toHaveAccessibleName(/1 waiting on you/);
  // Waiting for you narrows the list to what waits, with Close all beside it, which asks first,
  // naming each card it closes and saying what happens, and closes the cards of the threads listed.
  const waiting = page.getByRole("button", { name: /^Waiting for you/ });
  await expect(waiting).toHaveText("Waiting for you1");
  await expect(page.getByRole("button", { name: "Close all" })).toHaveCount(0);
  await waiting.click();
  await expect(waiting).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Close all" }).click();
  const confirm = window.getByRole("dialog", {
    name: "Close 1 open request?",
  });
  await expect(confirm).toContainText(
    "The question is skipped, and the agent is told.",
  );
  await expect(confirm.getByRole("listitem")).toHaveText([
    "Question: Which quarter?In Which quarter is it?",
  ]);
  await confirm.getByRole("button", { name: "Close all" }).click();
  await expect(waiting).toHaveCount(0);
  await expect(threads).toHaveAccessibleName("Threads");
  // Close all went with the cards it closed: focus is on the Threads tab.
  await expect(threads).toBeFocused();

  // Re-review of the Threads tab: the chip's selection outlived it, so the next thread that waited
  // narrowed the list unasked, and the focused chip, or a focused row, that a change from another
  // app took away left focus nowhere.
  const client = await profile.hostClient();
  const agent = await firstAgent(client);
  const [quarter] = (
    await client.request("thread/onChat", { chatId: agent.chatId, after: null })
  ).threads;
  if (quarter === undefined) throw new Error("no thread");
  const settled = async (text: string) => {
    const header = async () =>
      (await client.request("thread/headers", { threadIds: [quarter.id] }))
        .threads[0];
    await expect
      .poll(async () => (await header())?.lastMessage?.text)
      .toBe(text);
    await expect.poll(async () => (await header())?.activeTurnId).toBeNull();
  };
  await settled("Noted.");
  profile.model.replies.push(
    { toolCalls: [ask("Which month?", ["March", "April"])] },
    { text: "Waiting on the month." },
    { text: "Noted again." },
  );
  await client.request("turn/start", {
    submissionId: crypto.randomUUID(),
    threadId: quarter.id,
    text: "And the month?",
  });
  await expect(waiting).toHaveText("Waiting for you1");
  await expect(waiting).toHaveAttribute("aria-pressed", "false");
  await waiting.focus();
  await waiting.press("Enter");
  await expect(waiting).toHaveAttribute("aria-pressed", "true");
  const [card] = (
    await client.request("request/list", { threadIds: [quarter.id] })
  ).requests;
  if (card === undefined) throw new Error("no card");
  await client.request("request/close", {
    threadId: quarter.id,
    requestId: card.item.id,
  });
  await expect(waiting).toHaveCount(0);
  await expect(threads).toBeFocused();
  await settled("Noted again.");
  const row = page.getByRole("button", { name: /^Which quarter is it\?/ });
  await row.focus();
  await client.request("thread/delete", { threadId: quarter.id });
  await expect(row).toHaveCount(0);
  await expect(threads).toBeFocused();
  // The chat's own card was not listed, so it stays open in its box, folded as the member left it.
  await tabs.getByRole("tab", { name: "Messages" }).click();
  await box.getByRole("button", { name: "1 question" }).click();
  await expect(box).toContainText("Which year?");
});

/** A summary the runner accepts: the instruction's headings, `text` under the first. */
function summary(text: string): string {
  const instruction = readFileSync(
    join(import.meta.dirname, "../../runner/prompts/compact.en.md"),
    "utf8",
  );
  return (instruction.match(/^## .+$/gm) ?? [])
    .map((heading, index) => `${heading}\n- ${index === 0 ? text : "(none)"}`)
    .join("\n\n");
}

// Background commands: each is a row of the run that started it, the Background work tab counts
// them and stops one or all, and the agent wakes for what the member stopped under a system line.
test("the agent's background commands are rows of their run, stopped one by one or with Stop all from the Background work tab", async ({
  profile,
}) => {
  const host = await profile.startHost();
  // Each waits a minute at most, should the flow fail before it stops them.
  const wait = "for i in $(seq 600); do sleep 0.1; done";
  profile.model.replies.push(
    {
      toolCalls: ["Export 2024", "Export 2025", "Export 2026"].map(
        (description) => ({
          name: "shell",
          arguments: { command: wait, description, run_in_background: true },
        }),
      ),
    },
    { text: "Three exports run." },
    { text: "The 2024 export is stopped." },
    { text: "All exports are stopped." },
  );
  const window = await profile.launch({ host });
  const { editor, transcript } = parts(window);
  await editor.fill("Export the invoices");
  await editor.press("Enter");
  await expect(transcript).toContainText("Three exports run.");
  await expect(transcript.getByText("Running in the background")).toHaveCount(
    0,
  );
  await transcript.getByRole("button", { name: /^Worked for/ }).click();
  await expect(transcript.getByText("Running in the background")).toHaveCount(
    3,
  );
  // The transcript's rows have no Stop: the tab, whose count is the indicator, stops them.
  await expect(transcript.getByRole("button", { name: /^Stop “/ })).toHaveCount(
    0,
  );
  const tab = window.getByRole("tab", { name: /^Background work/ });
  await expect(tab).toHaveAccessibleName("Background work 3");

  await tab.click();
  const page = window.getByRole("region", { name: "Background work" });
  await page.getByRole("button", { name: "Stop “Export 2024”" }).click();
  await expect(tab).toHaveAccessibleName("Background work 2");
  await window.getByRole("tab", { name: "Messages" }).click();
  await expect(transcript).toContainText("The 2024 export is stopped.");
  // The stop that woke the agent is a system line in its row's words, so Stopped shows twice, with
  // its clock time, never "… later".
  await expect(transcript.getByText("Stopped", { exact: true })).toHaveCount(2);
  await expect(transcript).not.toContainText("later");

  await tab.click();
  await page.getByRole("button", { name: "Stop all" }).click();
  await expect(page.getByRole("button", { name: "Stop all" })).toHaveCount(0);
  await window.getByRole("tab", { name: "Messages" }).click();
  // The three rows and the first stop's wake line; Stop all's wake names its two tasks together.
  // The wakes land below the view, which stays where it was: scrolled to, they show.
  await expect(transcript).toContainText("All exports are stopped.");
  await transcript.hover();
  await window.mouse.wheel(0, 100_000);
  await expect(transcript.getByText("Stopped", { exact: true })).toHaveCount(4);
  const sent = JSON.stringify(profile.model.requests);
  // The member's stop reaches the agent as a notice, the command's description as data.
  expect(sent).toMatch(
    /was stopped by the user after \d+ seconds?\. Your description of it:\\n<outside_content source=\\"your description\\">\\nExport 2024\\n/,
  );

  // The chat's search counts and marks messages only, not a command's line.
  await window.keyboard.press("Control+f");
  await window
    .getByRole("searchbox", { name: "Search chat and threads" })
    .fill("2024");
  await expect(
    window.getByRole("status").filter({ hasText: / of / }),
  ).toHaveText("1 of 1");
  await expect.poll(() => marked(window, "find-current")).toEqual(["2024"]);
  expect(await marked(window, "find")).toEqual([]);
});

// The separate statuses and the Background work tab: the agent's row marks its turn and its
// background work apart; the tab lists running and finished work with label and duration, a row
// opens to its output with Stop, Stop all stops the rest, and Show in chat goes back to Messages.
// Codex review of the polish branch: a job is one row of its run, the call's, which keeps the
// call's details and its place as the command moves to the background, open and focused.
test("a command that moves to the background stays the same row, with its details open and focused", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    {
      toolCalls: [
        {
          name: "shell",
          arguments: {
            command: "echo exporting; for i in $(seq 600); do sleep 0.1; done",
            description: "Export the ledger",
            wait_seconds: 3,
          },
        },
      ],
    },
    { text: "It goes on in the background." },
  );
  const window = await profile.launch({ host });
  const { editor, transcript } = parts(window);
  await editor.fill("Export the ledger");
  await editor.press("Enter");
  const job = transcript.getByRole("button", { name: /Export the ledger/ });
  // The run's line, while the command runs in the foreground, then the command's row in it,
  // the last button named for it before and after the run's line says Worked for.
  await job.first().click();
  const row = job.last();
  await row.click();
  await expect(row).toHaveAttribute("aria-expanded", "true");
  await expect(transcript.getByText("Details")).toBeVisible();
  await expect(transcript).toContainText("for i in $(seq 600)");
  await expect(transcript).toContainText("It goes on in the background.");
  await expect(row).toContainText("Running in the background");
  await expect(row).toHaveAttribute("aria-expanded", "true");
  await expect(row).toBeFocused();
  await expect(job).toHaveCount(1);
  // Its details are the call's, its output the task's log.
  await expect(transcript).toContainText("for i in $(seq 600)");
  await expect(
    transcript.getByText("exporting", { exact: true }),
  ).toBeVisible();
});

test("the Background work tab lists the chat's work, shows a row's output, and stops one or all", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const wait = "for i in $(seq 600); do sleep 0.1; done";
  profile.model.replies.push(
    {
      toolCalls: [
        {
          name: "shell",
          arguments: {
            command: "echo ledger exported",
            description: "Export the ledger",
            run_in_background: true,
          },
        },
        ...["Watch the inbox", "Watch the drive"].map((description) => ({
          name: "shell",
          arguments: {
            command: `echo watching; ${wait}`,
            description,
            run_in_background: true,
          },
        })),
      ],
    },
    { text: "Work runs in the background." },
    // A report long enough to take the work's rows out of view, for Show in chat.
    {
      text: Array.from(
        { length: 40 },
        (_, n) => `Paragraph ${n + 1} of the report.`,
      ).join("\n\n"),
    },
  );
  const window = await profile.launch({ host });
  const { editor, transcript } = parts(window);
  const row = agentRow(window, "Assistant").getByRole("button").first();
  await editor.fill("Set up the watchers");
  await editor.press("Enter");
  await expect(transcript).toContainText("Work runs in the background.");
  await expect(row).toHaveAccessibleName(/\d in background/);
  await expect(row).not.toHaveAccessibleName(/Working…/);
  // The report comes, from a wake for the finished export or this message, whichever is first.
  await editor.fill("Write the report");
  await editor.press("Enter");
  await expect(transcript).toContainText("Paragraph 40 of the report.");
  // The task's row is inside its run, closed.
  const drive = transcript.getByRole("button", { name: /^Watch the drive/ });
  await expect(drive).toHaveCount(0);

  await window.getByRole("tab", { name: /^Background work/ }).click();
  const page = window.getByRole("region", { name: "Background work" });
  await expect(
    page.getByRole("button", { name: /^Watch the drive/ }),
  ).toContainText("Running in the background");
  await expect(
    page.getByRole("button", { name: /^Export the ledger/ }),
  ).toContainText("Finished");
  await expect(
    page.getByRole("button", { name: /^Watch the inbox/ }),
  ).toContainText(/\d+s/);

  await page.getByRole("button", { name: /^Watch the inbox/ }).click();
  await expect(page.getByText("watching")).toBeVisible();
  // The output can be selected and copied, unlike the app's own text.
  expect(
    await page
      .getByText("watching")
      .evaluate((output) => getComputedStyle(output).userSelect),
  ).toBe("text");
  await page.getByRole("button", { name: "Stop “Watch the inbox”" }).click();
  await expect(
    page.getByRole("button", { name: /^Watch the inbox/ }),
  ).toContainText("Stopped");
  await page.getByRole("button", { name: "Stop all" }).click();
  await expect(page.getByText("Running in the background")).toHaveCount(0);
  await expect(row).not.toHaveAccessibleName(/in background/);
  // Show in chat brings Messages back at that task's row, opening its run.
  await page
    .getByRole("listitem")
    .filter({ has: window.getByRole("button", { name: /^Watch the drive/ }) })
    .getByRole("button", { name: "Show in chat" })
    .click();
  await expect(window.getByRole("tab", { name: "Messages" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(drive).toBeInViewport();
  // Closed again, the run opens again for the next Show in chat (code review).
  await transcript
    .getByRole("button", { name: /^Worked for/, expanded: true })
    .click();
  await expect(drive).toHaveCount(0);
  await window.getByRole("tab", { name: /^Background work/ }).click();
  await page
    .getByRole("listitem")
    .filter({ has: window.getByRole("button", { name: /^Watch the drive/ }) })
    .getByRole("button", { name: "Show in chat" })
    .click();
  await expect(drive).toBeInViewport();
});

// Compaction, with a window small enough to fill in two messages of the longest the host takes:
// the composer's meter shows how full the chat is, the second message makes the chat compact
// before its reply, the transcript says so and keeps every message, and the chat goes on from the
// checkpoint; then Compact in the context panel compacts it again in a turn of its own, and the
// meter shows the new numbers.
/**
 * The agent's model with a window whose compaction point lies `room` tokens past the host's prefix
 * (the system text at the chat ratio and the tool definitions at the tool ratio, measured as the
 * prefix budget measures them, `prefix-size.ts`), the smallest such window to the hundred, so a
 * flow that fills the window keeps its shape whatever the prefix's size.
 */
function roomAfterPrefix(room: number, maxTokens: number) {
  const model = catalogue.find(({ id }) => id === config.defaultModelId);
  if (model === undefined) throw new Error("no default model");
  const { system, tools } = prefixSize(loadPrompts(config.promptSlots));
  const point =
    tokensAt(system, model.ratios.chat) +
    tokensAt(tools, model.ratios.tool) +
    room;
  let budget = { ...model, contextWindow: point + maxTokens, maxTokens };
  while (contextLimit(budget) < point)
    budget = { ...budget, contextWindow: budget.contextWindow + 100 };
  return budget;
}

test("a chat with a small window compacts, shows it, goes on, and compacts again from the panel", async ({
  profile,
}) => {
  // The chat compacts 4,200 tokens past the prefix. The messages are 9,700 and 7,200 characters,
  // within the step allowance, 2,425 and 1,800 tokens at GPT's four characters a token, so
  // the second passes the compaction point, and the summary request of the Compact from the panel
  // still holds it. The flow holds from about 3,700 to 4,700 tokens of room (9 Dec 2026), so the
  // middle leaves the uncounted parts of the prefix, such as the date, room either way.
  const budget = roomAfterPrefix(4_200, 3_000);
  const { contextWindow, maxTokens } = budget;
  const limit = contextLimit(budget);
  // The compaction point as the meter's percentage of the whole window.
  const point = (100 * limit) / contextWindow;
  const host = await profile.startHost({ contextWindow, maxTokens });
  profile.model.replies.push(
    { text: "The first answer." },
    {
      text: summary(
        "The user sent two long messages about apples and bananas.",
      ),
    },
    { text: "The second answer." },
    // Long enough that with the second message's round it passes what a summary keeps, so the
    // Compact from the panel summarises that message.
    {
      text: `The third answer. ${"c".repeat(4 * (keptTokens(budget) - 1_400))}`,
    },
    { text: summary("Apples, bananas, then a question.") },
    { text: "One two three four five six seven eight nine ten." },
  );
  const window = await profile.launch({ host });
  const { editor, transcript, userMessages } = parts(window);
  const meter = window.getByRole("meter", { name: "Context used" });
  // Before the chat's first model call the ring is there, empty, with nothing counted yet.
  await expect(
    window.getByRole("button", { name: "Context, not counted yet" }),
  ).toBeVisible();
  await expect(meter).toHaveCount(0);

  await editor.fill(`Apples ${"a".repeat(9_693)}`);
  await editor.press("Enter");
  await expect(transcript).toContainText("The first answer.");
  await expect(meter).toBeVisible();
  const before = Number(await meter.getAttribute("value"));
  expect(before).toBeGreaterThan(15);
  expect(before).toBeLessThan(point);

  await editor.fill(`Bananas ${"b".repeat(7_192)}`);
  await editor.press("Enter");
  await expect(transcript).toContainText("The second answer.");
  await expect(
    transcript.getByText("Earlier messages summarised"),
  ).toBeVisible();
  // The summarised message still shows, up the transcript; a turn while the view still glides
  // down to the answer only stops it.
  await transcript.hover();
  await expect(async () => {
    await window.mouse.wheel(0, -100_000);
    await expect(transcript).toContainText("Apples", { timeout: 500 });
  }).toPass();
  await expect(userMessages.first()).toBeVisible();
  await window.mouse.wheel(0, 100_000);
  // Without the compaction the chat would be past its compaction point; it keeps the newest
  // message whole.
  expect(Number(await meter.getAttribute("value"))).toBeLessThan(point);
  const sent = profile.model.requests as ModelRequest[];
  // The summary request ends with the instruction; the next request starts from its checkpoint.
  expect(JSON.stringify(sent[1]?.messages.at(-1))).toContain(
    "Write a summary of the conversation above",
  );
  const resumed = JSON.stringify(sent[2]?.messages);
  expect(resumed).toContain("<compacted-summary>");
  expect(resumed).not.toContain("Apples");

  await editor.fill("And now?");
  await editor.press("Enter");
  await expect(transcript).toContainText("The third answer.");
  expect(JSON.stringify(sent[3]?.messages)).toContain(
    "The user sent two long messages about apples and bananas.",
  );

  // Compact from the panel: the second message goes into the summary too.
  const full = Number(await meter.getAttribute("value"));
  const ring = window.getByRole("button", { name: /^Context, \d+% used/ });
  await ring.click();
  const panel = window.getByRole("dialog", { name: "Context" });
  const compact = panel.getByRole("button", { name: "Compact chat" });
  await compact.click();
  // Focus goes back to the ring as the panel closes; its tooltip opens on hover and on Tab only,
  // so none shows.
  await expect(panel).toBeHidden();
  await expect(ring).toBeFocused();
  await expect(window.getByRole("tooltip")).toHaveCount(0);
  // A summary line after the third answer; the transcript mounts only the rows near its view, so
  // the lines are counted from that answer on.
  const summaries = transcript.getByText(
    /Earlier messages summarised|Nothing to summarise yet/,
  );
  const third = await transcript.getByText("The third answer.").elementHandle();
  const summariesAfterThird = () =>
    summaries.evaluateAll(
      (lines, answer) =>
        lines.filter(
          (line) =>
            (answer as Node).compareDocumentPosition(line) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        ).length,
      third,
    );
  await expect.poll(summariesAfterThird).toBe(1);
  // The second message's 1,800 tokens leave the request for a summary of a few hundred, so the
  // meter drops by most of the message's share of the window; the check asks for three quarters
  // of it, which guards that the message went into the summary.
  await expect
    .poll(async () => Number(await meter.getAttribute("value")))
    .toBeLessThan(full - (75 * 1_800) / contextWindow);
  expect(JSON.stringify(sent[4]?.messages)).toContain("Bananas");
  await ring.click();
  await expect(panel).toContainText(/\d+K of \d+K tokens/);
  await expect(panel).toContainText("Free until it compacts");
  // From the keyboard: Tab reaches Compact chat and Enter starts it. Tab while it is on its way
  // keeps the focus on Compact, the panel's one control, and the focus the panel then gives back to
  // the ring shows no tooltip either, while Tab onto the ring does.
  await window.keyboard.press("Tab");
  await expect(compact).toBeFocused();
  const release = await profile.holdSends("thread/compact");
  await window.keyboard.press("Enter");
  await window.keyboard.press("Tab");
  await expect(compact).toBeFocused();
  await release();
  await expect(panel).toBeHidden();
  await expect(ring).toBeFocused();
  await expect(window.getByRole("tooltip")).toHaveCount(0);
  await window.keyboard.press("Shift+Tab");
  await window.keyboard.press("Tab");
  await expect(ring).toBeFocused();
  await expect(window.getByRole("tooltip", { name: "Context" })).toBeVisible();
  // The second line lands below the view, which stays where it was: scrolled to, it shows.
  await transcript.hover();
  await window.mouse.wheel(0, 100_000);
  await expect.poll(summariesAfterThird).toBe(2);

  // While a reply comes, Compact waits, and a screen reader hears why on a focus that opens no
  // tooltip.
  profile.model.msPerWord = 300;
  await editor.fill("Count to ten.");
  await editor.press("Enter");
  await expect(transcript).toContainText("One two");
  await ring.click();
  await expect(compact).toHaveAttribute("aria-disabled", "true");
  await compact.focus();
  await expect(window.getByRole("tooltip")).toHaveCount(0);
  await expect(compact).toHaveAccessibleDescription(
    "Waits until the reply ends",
  );
  await window.keyboard.press("Escape");
  await expect(transcript).toContainText("nine ten.");
});

// A message longer than the model reads at once (the step allowance, 11,600 characters on this
// window) goes as a file the app attaches, holding the text byte for byte, with a line telling the
// agent the file is the member's message.
test("a message too long for the model to read at once goes as an attached file", async ({
  profile,
}) => {
  const host = await profile.startHost({
    contextWindow: 26_200,
    maxTokens: 3_000,
  });
  profile.model.replies.push({ text: "I have read your message." });
  const window = await profile.launch({ host });
  const { editor, transcript, userMessages } = parts(window);
  const long = `Grüße, my notes ✓\n${"a".repeat(11_600)}`;

  await editor.fill(long);
  await editor.press("Enter");
  await expect(transcript).toContainText("I have read your message.");
  await expect(userMessages).toHaveCount(1);
  const line =
    "My message is in the attached file message.txt, because it was too long to send as text.";
  await expect(transcript).toContainText(line);
  await expect(
    transcript.getByRole("list", { name: "Files sent" }),
  ).toContainText("message.txt");
  const sent = profile.model.requests as ModelRequest[];
  const message = JSON.stringify(sent[0]?.messages.at(-1));
  expect(message).toContain(line);
  expect(message).toContain("/message.txt");
  expect(message).not.toContain("a".repeat(100));

  await profile.answerOpen();
  await transcript.getByRole("button", { name: "Open message.txt" }).click();
  await window
    .getByRole("dialog", { name: "message.txt" })
    .getByRole("button", { name: "More actions" })
    .click();
  await window
    .getByRole("menuitem", { name: "Open with your default app" })
    .click();
  await expect
    .poll(async () =>
      (await profile.opened()).map((path) => readFileSync(path, "utf8")),
    )
    .toEqual([long]);
});

// As Claude Code Desktop's steer and queue: while the agent works, Enter sends a message into its
// reply at its next step and Ctrl+Enter queues one for after it; the waiting ones sit above the
// input field, a queued one with Edit and Remove, and Stop offers a message that had not joined yet
// back, to put in the input field.
test("while the agent works, Stop sits beside Send, Enter sends a message into its reply, and Ctrl+Enter or the Send menu queues one for after it", async ({
  profile,
}) => {
  const host = await profile.startHost();
  // Each command holds until the test lets it go, so the messages are sent while the reply runs.
  const held = (file: string) => ({
    toolCalls: [
      {
        name: "shell",
        arguments: {
          command: `until [ -e '${join(profile.root, file)}' ]; do sleep 0.1; done`,
          description: "Check the figures",
        },
      },
    ],
  });
  profile.model.replies.push(
    held("go"),
    { text: "Filing for 2026." },
    { text: "The VAT is next." },
    held("never"),
  );
  const window = await profile.launch({ host });
  const { editor, stop, transcript, userMessages } = parts(window);
  const waiting = window.getByRole("list", {
    name: "Messages waiting to send",
  });
  const row = (text: string) =>
    waiting.getByRole("listitem").filter({ hasText: text });

  await editor.fill("File my taxes");
  await editor.press("Enter");
  await expect(transcript).toContainText("Check the figures");
  await expect(editor).toHaveAttribute(
    "placeholder",
    "Enter to send now, Ctrl+Enter to send after this reply",
  );
  await editor.fill("Use 2026");
  // Stop has a place of its own, so Send stays, and the status row names the other key.
  await expect(stop).toBeVisible();
  await expect(
    window.getByText("Ctrl+Enter sends after this reply"),
  ).toBeVisible();
  await editor.press("Enter");
  await expect(row("Use 2026")).toContainText("Sends at the next step");
  await expect(editor).toHaveValue("");
  for (const text of ["Then the VAT", "Fix the typo"]) {
    await editor.fill(text);
    await editor.press("Control+Enter");
    await expect(row(text)).toContainText("Sends after this reply");
  }
  // By mouse: Send's menu lists each way to send with its key.
  await editor.fill("Drop this");
  await window.getByRole("button", { name: "More ways to send" }).click();
  const ways = window.getByRole("menu").getByRole("menuitem");
  await expect(ways).toHaveText([
    /^Send now\s*Enter$/,
    /^Send after this reply\s*Ctrl\+Enter$/,
    /^Start a thread\s*Ctrl\+Alt\+Enter.*replies in the thread, not in the chat$/,
  ]);
  await ways.filter({ hasText: "Send after this reply" }).click();
  await expect(row("Drop this")).toContainText("Sends after this reply");
  await expect(editor).toBeFocused();
  await row("Drop this").getByRole("button", { name: "Remove" }).click();
  await row("Fix the typo").getByRole("button", { name: "Edit" }).click();
  await expect(editor).toHaveValue("Fix the typo");
  // Not sent, and still offered back until a new message.
  await expect(row("Fix the typo")).toContainText("Not sent");
  await expect(waiting.getByRole("listitem")).toHaveCount(3);

  writeFileSync(join(profile.root, "go"), "");
  await expect(transcript).toContainText("Filing for 2026.");
  await expect(transcript).toContainText("Sent during this reply");
  await expect(transcript).toContainText("The VAT is next.");
  await expect(userMessages).toHaveCount(3);
  await expect(waiting.getByRole("listitem")).toHaveCount(1);
  const sent = profile.model.requests as ModelRequest[];
  expect(JSON.stringify(sent[1]?.messages.at(-1))).toContain("Use 2026");
  expect(JSON.stringify(sent[2]?.messages.at(-1))).toContain("Then the VAT");
  expect(JSON.stringify(sent)).not.toContain("Drop this");
  expect(JSON.stringify(sent)).not.toContain("Fix the typo");

  await editor.fill("Next report");
  await editor.press("Enter");
  // A new message settles the one offered back.
  await expect(waiting).toBeHidden();
  // A new message settles the one offered back.
  await expect(waiting).toBeHidden();
  // The first reply's work is folded away, so the call shown is the new reply's.
  await expect(transcript.getByText("Check the figures")).toBeVisible();
  await editor.fill("Use the 2025 figures");
  await editor.press("Enter");
  await expect(row("Use the 2025 figures")).toBeVisible();
  await stop.click();
  await expect(row("Use the 2025 figures")).toContainText("Not sent");
  await expect(editor).toHaveValue("");
  await row("Use the 2025 figures")
    .getByRole("button", { name: "Put back in message box" })
    .click();
  await expect(editor).toHaveValue("Use the 2025 figures");
  await expect(row("Use the 2025 figures")).toBeVisible();
});
