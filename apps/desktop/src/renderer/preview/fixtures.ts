// Sample agents and their chats for the preview page (preview.html), which only the development
// server serves: a fictional accounting firm and its clients, no real firms or people. Not part of
// the app.
import {
  type Agent,
  agentColor,
  DEFAULT_AGENT_FEATURES,
  type Item,
  type McpServer,
  type Model,
  type Thread,
  type Turn,
} from "@yourterms/protocol";

export const now = Date.parse("2026-11-26T10:42:00Z");
const minutes = (n: number) => now - n * 60_000;

export const models: Model[] = [
  {
    id: "m-default",
    displayName: "GPT-6.3 Astra",
    contextWindow: 1_050_000,
    contextLimit: 895_972,
    provider: { id: "proxy", name: "ChatGPT subscription" },
    readsImages: true,
    retiresOn: null,
    shown: true,
    forAgents: true,
  },
  {
    id: "m-fast",
    displayName: "Qwen3.8 Flash",
    contextWindow: 262_144,
    contextLimit: 196_000,
    provider: { id: "openrouter", name: "OpenRouter" },
    readsImages: true,
    retiresOn: null,
    shown: true,
    forAgents: true,
  },
];

function thread(
  id: string,
  title: string,
  ageMinutes: number,
  extra: Partial<Thread> = {},
): Thread {
  return {
    id,
    title,
    agentId: `a-${id}`,
    lastMessage: { author: "agent", text: title },
    modelId: "m-default",
    pinned: false,
    archived: false,
    activeTurnId: null,
    openCards: 0,
    openQuestions: 0,
    runningTasks: 0,
    createdAt: minutes(ageMinutes + 5),
    lastActivityAt: minutes(ageMinutes),
    parent: null,
    replies: 0,
    repliers: [],
    unreadFrom: null,
    hasReply: false,
    failed: false,
    failedThreads: 0,
    ...extra,
  };
}

/** One agent per sample chat, named after it, as the list shows them. */
export function agentsOf(chats: Thread[]): Agent[] {
  return chats.map((chat, index) => ({
    id: chat.agentId,
    name: chat.title.split(/[:,]/)[0] ?? chat.title,
    color: agentColor.options[index % agentColor.options.length] ?? "amber",
    chatId: chat.id,
    modelId: chat.modelId,
    compactAt: chat.id === "t-pinned" ? 400_000 : null,
    features: DEFAULT_AGENT_FEATURES,
    primary: index === 0,
    pinned: chat.pinned,
    hidden: false,
    archived: chat.archived,
    unread: chat.id === "t-interrupted" || chat.id === "t-failed" ? 1 : 0,
    failed: chat.id === "t-failed",
    signIns: 0,
    createdAt: chat.createdAt,
  }));
}

export const threads: Thread[] = [
  // The context panel as a runner with Compact shows it.
  thread("t-done", "October purchases: Bakkerij Vervaecke", 3, {
    context: {
      tokens: 17_000,
      limit: 895_972,
      window: 1_050_000,
      reply: 128_000,
      output: 128_000,
    },
  }),
  thread("t-stream", "Summarise the new VAT circular", 1, {
    activeTurnId: "u-stream",
    openCards: 0,
  }),
  thread("t-stopped", "Depreciation table for the new oven", 40, {
    context: {
      tokens: 860_000,
      limit: 895_972,
      window: 1_050_000,
      reply: 128_000,
      output: 128_000,
    },
  }),
  thread("t-interrupted", "Payroll question, Garage Noorderpoort", 90),
  thread("t-failed", "Engagement letter 2027, draft", 200),
  // An agent that compacts at 400K, its meter filling to that point.
  thread("t-pinned", "Client onboarding questions", 2000, {
    pinned: true,
    context: {
      tokens: 300_000,
      limit: 895_972,
      window: 1_050_000,
      reply: 128_000,
      output: 128_000,
    },
  }),
  thread("t-reminder", "Reminder template for late documents", 3000),
  thread("t-archived", "Compare two lease offers for a van", 9000, {
    archived: true,
  }),
  thread("t-tools", "Tool rows: every tool, done, failed and running", 5, {
    activeTurnId: "u-tools-running",
  }),
  // Plays `octoberDay` when the page opens.
  thread("t-turn", "Assistant: October check", 0),
];

/** The tools chat's connector, a fictional one, with its own icon as the host keeps it. */
export const servers: McpServer[] = [
  {
    id: "s-ledgerline",
    agentId: "a-t-tools",
    name: "ledgerline",
    transport: {
      type: "http",
      url: "https://mcp.ledgerline.example/mcp",
      headerNames: [],
      oauthClientId: null,
    },
    icon: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAABp0lEQVR4nO2bS1LDMBAF274PHAn2cB7Yw5HgQLCgTLkUW4q+85HfLo6SUrdGqkw5XsjI08vXT854qXy+Py73jk0OtAJ9lpSMNfamdXhIMxza8QB+lKNquKkAr/BwzLamBnhLyBg9A2bIv4AZVn/LnnUNL8ySjfnaAtITkM4yY/nvM30FmBfw8fZQ9XnTAjb4GglmBYTQpRJMCjiDLZFgTkAM8vn1O/v7TAloDQ+GBPSAByMCesGDAQE94UG5gN7woFjACHhQKmAUPCgUkAvvqhcohXfRC9SuvOleoFXZm+wFWu55c72ANDwICtAAD0ICtMCDgABN8DBYgDZ4GChAIzwMEqAVHgYI6A2vuhcYBa+yFxi98qp6AamyV9ELSO558V7AGjw0FGARHhoJsAoPDQRYhodKAdbhoUKAB3goFOAFHgoEeIKHAgFnk5C6XpuiLRBOJjW53uNrUnwIbpO6d3K9x5dmgTn/LA1/T5CI3xiRziUA8p6z85KNeQ0vzJA967UF9i9mqIKQ8aYCPEs4YovCevl9EFvU6BngoRpSDFmAVioiZ+F+AW7JOkvK0MKFAAAAAElFTkSuQmCC",
    state: "connected",
    error: null,
    tools: [],
    createdAt: minutes(60),
  },
];

/** Each host tool, the connector's tool and a skill read: input, result once done, error once failed. */
const toolCases: [
  Pick<
    Extract<Item, { type: "toolCall" }>,
    "tool" | "input" | "server" | "skill" | "target"
  >,
  string,
  string,
][] = [
  [
    {
      tool: "shell",
      input: {
        command: "pandoc report.md -o report.pdf",
        description: "Convert the report to PDF",
      },
      target: "Convert the report to PDF",
    },
    "Exit code 0",
    "Exit code 1",
  ],
  [
    {
      tool: "read_file",
      input: { path: "/workspace/ledger-2026-10.csv" },
      target: "ledger-2026-10.csv",
    },
    "42 lines",
    "No file at /workspace/ledger-2026-10.csv",
  ],
  [
    {
      tool: "write_file",
      input: { path: "reminder.md", content: "Dear client" },
      target: "reminder.md",
    },
    "12 lines",
    "Permission denied: /workspace/reminder.md",
  ],
  [
    {
      tool: "edit_file",
      input: { path: "reminder.md", old_text: "Friday", new_text: "Monday" },
      target: "reminder.md",
    },
    "1 change",
    "The text to replace is not in /workspace/reminder.md.",
  ],
  [
    { tool: "share_file", input: { path: "report.pdf" }, target: "report.pdf" },
    "Shared",
    "No file at /workspace/report.pdf",
  ],
  [
    {
      tool: "view_image",
      input: { path: "receipt-0412.jpg" },
      target: "receipt-0412.jpg",
    },
    "1200 × 1600",
    "Not an image the model can read",
  ],
  [
    {
      tool: "web_search",
      input: { query: "VAT rates Belgium 2026" },
      target: "VAT rates Belgium 2026",
    },
    "5 results",
    "The search did not answer",
  ],
  [
    {
      tool: "search_chats",
      input: { query: "late invoices" },
      target: "late invoices",
    },
    "3 results",
    "Nothing matched",
  ],
  [
    {
      tool: "read_chat_item",
      input: { id: "u-done-reply" },
      target: "October purchases: Bakkerij Vervaecke",
    },
    "18 lines",
    "No message with that ID",
  ],
  [
    { tool: "post_to_chat", input: { text: "The report is ready." } },
    "Posted",
    "Only a thread can post to the chat",
  ],
  [
    { tool: "ask_user", input: { questions: [] } },
    "Asked",
    "A card needs at least one question",
  ],
  [
    { tool: "withdraw_card", input: { id: "q-12" } },
    "Withdrawn",
    "No open card with that ID",
  ],
  [
    {
      tool: "connect_server",
      input: { name: "drive", url: "https://mcp.example.com/drive" },
      target: "drive",
    },
    "Proposed",
    "A server named drive is already connected",
  ],
  [
    { tool: "stop_task", input: { id: "task-7" }, target: "Watch the inbox" },
    "Stopped",
    "No running task with that ID",
  ],
  [
    { tool: "memory", input: { operations: [] } },
    "Memory updated",
    "Memory would pass 4,000 characters",
  ],
  [
    {
      tool: "skill",
      input: { name: "monthly-report", description: "d", method: "m" },
      target: "monthly-report",
    },
    "Skill created",
    "A skill's name is lowercase letters, digits and hyphens",
  ],
  [
    {
      tool: "install_skill",
      input: { path: "pdf-forms.zip" },
      target: "pdf-forms.zip",
    },
    "Skill created",
    "No SKILL.md in pdf-forms.zip",
  ],
  [
    {
      tool: "read_file",
      input: { path: "/home/box/skills/monthly-report/SKILL.md" },
      skill: "monthly-report",
    },
    "24 lines",
    "No file at /home/box/skills/monthly-report/SKILL.md",
  ],
  [
    {
      tool: "ledgerline__find_invoices",
      input: { supplier: "Maalderij Ter Hulst" },
      server: {
        id: "s-ledgerline",
        name: "Ledgerline",
        title: "Ledgerline",
        tool: "Find invoices",
      },
    },
    "3 lines",
    "The server refused the call",
  ],
];

function toolTurn(
  id: string,
  prompt: string,
  status: "running" | "completed" | "failed" | "cancelled",
  at: number,
): Turn {
  const calls: Item[] = toolCases.map(([call, result, error], index) => ({
    type: "toolCall",
    id: `${id}-${index}`,
    ...call,
    title: `Use ${call.tool}`,
    status,
    output: status === "failed" ? error : "",
    result: status === "completed" ? result : null,
    error: status === "failed" ? error : null,
  }));
  const user: Item = { type: "userMessage", id: `${id}-user`, text: prompt };
  return status === "running"
    ? {
        id,
        submissionId: `s-${id}`,
        modelId: "m-default",
        status: "inProgress",
        startedAt: at,
        items: [user, ...calls],
      }
    : {
        id,
        submissionId: `s-${id}`,
        modelId: "m-default",
        status: "completed",
        startedAt: at,
        completedAt: at + 65_000,
        items: [
          user,
          ...calls,
          {
            type: "agentMessage",
            id: `${id}-reply`,
            text:
              status === "completed"
                ? "All done."
                : status === "failed"
                  ? "Nothing worked."
                  : "You stopped it.",
          },
        ],
      };
}

/**
 * A turn that recovered from a failed command: the command's exit 127 is a grey "· 1 failed" on
 * the run's line, its own row keeps the error mark.
 */
function recoveredTurn(id: string, at: number): Turn {
  const call = {
    type: "toolCall",
    title: "Use a tool",
    output: "",
    error: null,
  } as const;
  return {
    id,
    submissionId: `s-${id}`,
    modelId: "m-default",
    status: "completed",
    startedAt: at,
    completedAt: at + 25_000,
    items: [
      { type: "userMessage", id: `${id}-user`, text: "Check the news again" },
      {
        ...call,
        id: `${id}-shell`,
        tool: "shell",
        input: {
          command:
            'for u in https://news.example/a https://news.example/b; do curl -s "$u" | file -; done',
          description: "Check the news pages",
        },
        target: "Check the news pages",
        status: "failed",
        output:
          "bash: line 1: file: command not found\nbash: line 1: file: command not found\n",
        result: null,
        error: "Exit code 127: command not found",
      },
      {
        ...call,
        id: `${id}-search`,
        tool: "web_search",
        input: { query: "VAT circular 2027 reporting" },
        target: "VAT circular 2027 reporting",
        status: "completed",
        result: "5 results",
      },
      {
        ...call,
        id: `${id}-post`,
        tool: "post_to_chat",
        input: { text: "The circular applies from 1 January." },
        status: "completed",
        result: "Posted to the chat",
      },
      {
        type: "agentMessage",
        id: `${id}-reply`,
        text: "Not as sure as my first answer made it sound. I rechecked the reporting, and the circular applies from 1 January.",
      },
    ],
  };
}

const doneReply = `## 2 October payments have no invoice

I matched the 41 outgoing payments on the October statement against the ledger in \`Purchases/2026-10\`. 38 match an invoice; these 3 need attention:

| Date | Supplier | Amount | Issue |
|---|---|--:|---|
| 3 Oct | Maalderij Ter Hulst | €1,284.60 | Invoice not received |
| 14 Oct | Verpakkingen Noordrand | €412.35 | Invoice not received |
| 27 Oct | Koeltechniek Ardel | €2,150.00 | Invoice dated 4 Nov, belongs in November |

- **Not checked:** the client's shared folder, which I could not open.
- I have drafted a reminder for the two missing invoices; it goes out only if you send it.

The ledger export I used:

\`\`\`csv
date,supplier,amount,invoice
2026-10-03,Maalderij Ter Hulst,1284.60,
2026-10-14,Verpakkingen Noordrand,412.35,
2026-10-27,Koeltechniek Ardel,2150.00,INV-2026-1187
\`\`\`

See the [VAT guidance on late invoices](https://example.com/vat/late-invoices) for the deadline.`;

export const streamReply = `### What changes on 1 January

The circular replaces the paper list of exempt services with three tests, and moves the filing deadline for quarterly returns.

1. **Scope** — only services billed to private customers are in scope; business customers keep the reverse charge.
2. **Rate** — the reduced rate of 6% now covers repairs to bicycles, shoes and clothing, whoever the customer is.
3. **Deadline** — quarterly returns are due on the 20th of the month after the quarter, not the 25th.
4. **Records** — the invoice must name the test that applies, so a reviewer can follow the choice.

### What it means for our clients

Most clients are not affected. The bakeries and the garage are: they sell repairs and services to private customers, and their invoice templates name the old exemptions.

- Update the invoice templates before the first invoice of January.
- Move the quarterly reminder in the calendar from the 18th to the 13th.
- Tell the payroll team, because the deadline change also moves the payment run.

I can draft the client letter next, in Dutch and French, if you want.`;

function completedTurn(
  id: string,
  prompt: string,
  reply: string,
  at: number,
): Turn {
  return {
    id,
    submissionId: `s-${id}`,
    modelId: "m-default",
    status: "completed",
    startedAt: at,
    completedAt: at + 20_000,
    items: [
      { type: "userMessage", id: `${id}-user`, text: prompt },
      { type: "agentMessage", id: `${id}-reply`, text: reply },
    ],
  };
}

export const turns: Record<string, Turn[]> = {
  "t-done": [
    completedTurn(
      "u-done",
      "Check the October purchase invoices for Bakkerij Vervaecke against the bank statement.\nList what's missing.",
      doneReply,
      minutes(4),
    ),
  ],
  "t-stream": [
    {
      id: "u-stream",
      submissionId: "s-stream",
      modelId: "m-default",
      status: "inProgress",
      startedAt: minutes(1),
      items: [
        {
          type: "userMessage",
          id: "u-stream-user",
          text: "Summarise the new VAT circular for the team. What changes, and who among our clients is affected?",
        },
        { type: "agentMessage", id: "u-stream-reply", text: "" },
      ],
    },
  ],
  "t-stopped": [
    {
      id: "u-stopped",
      submissionId: "s-stopped",
      modelId: "m-default",
      status: "interrupted",
      reason: "user_cancelled",
      startedAt: minutes(41),
      completedAt: minutes(40),
      items: [
        {
          type: "userMessage",
          id: "u-stopped-user",
          text: "Make a depreciation table for the new oven: €48,000, bought 1 March, five years, straight line.",
        },
        {
          type: "agentMessage",
          id: "u-stopped-reply",
          text: "| Year | Depreciation | Book value at year end |\n|---|--:|--:|\n| 2026 | €8,000.00 | €40,000.00 |\n| 2027 | €9,600.00 | €30,400.00 |\n| 2028 | €9,600.00 |",
        },
      ],
    },
  ],
  "t-interrupted": [
    {
      id: "u-interrupted",
      submissionId: "s-interrupted",
      modelId: "m-default",
      status: "interrupted",
      reason: "process_lost",
      startedAt: minutes(91),
      completedAt: minutes(90),
      items: [
        {
          type: "userMessage",
          id: "u-interrupted-user",
          text: "Can Garage Noorderpoort pay the year-end bonus in January and still deduct it in 2026?",
        },
        {
          type: "agentMessage",
          id: "u-interrupted-reply",
          text: "Yes, if two conditions hold. First, the bonus must be **certain and fixed** at the end of 2026: the decision and the amount are recorded before",
        },
      ],
    },
  ],
  "t-failed": [
    {
      id: "u-failed",
      submissionId: "s-failed",
      modelId: "m-default",
      status: "failed",
      error: {
        code: "provider_rate_limited",
        message:
          "The model provider is busy and refused this request after several tries. Try again in a few minutes.",
      },
      startedAt: minutes(201),
      completedAt: minutes(200),
      items: [
        {
          type: "userMessage",
          id: "u-failed-user",
          text: "Draft the 2027 engagement letter from last year's, with the new fee table.",
        },
      ],
    },
  ],
  "t-pinned": [
    completedTurn(
      "u-pinned",
      "Which questions do we ask a new client in the first meeting?",
      "Start with the five that decide the engagement:\n\n1. Legal form and year end.\n2. Who signs, and who sends the documents.\n3. VAT regime and filing frequency.\n4. Payroll: in-house or a social secretariat.\n5. Where the books are kept today.",
      minutes(2000),
    ),
  ],
  "t-reminder": [
    completedTurn(
      "u-reminder",
      "Write a short reminder for clients who are late with their documents.",
      "Dear client,\n\nWe have not yet received your documents for the last quarter. Could you send them by **Friday**, so we can file on time?\n\nKind regards",
      minutes(3000),
    ),
  ],
  "t-tools": [
    toolTurn("u-tools-done", "Use every tool", "completed", minutes(20)),
    toolTurn("u-tools-failed", "Use every tool again", "failed", minutes(10)),
    recoveredTurn("u-tools-recovered", minutes(7)),
    toolTurn("u-tools-stopped", "And stop them", "cancelled", minutes(5)),
    toolTurn("u-tools-running", "Once more", "running", minutes(1)),
  ],
  "t-turn": [],
  "t-archived": [
    completedTurn(
      "u-archived",
      "Compare the two lease offers for a van.",
      "The second offer is cheaper over four years by **€1,340**, because its residual value is higher.",
      minutes(9000),
    ),
  ],
};

/** Plays `text` out in small pieces, as a runner's deltas would arrive; returns a stop function. */
export function streamText(
  text: string,
  onDelta: (delta: string) => void,
  onEnd: () => void,
): () => void {
  let at = 0;
  const timer = setInterval(() => {
    const size = 2 + Math.floor(Math.random() * 6);
    onDelta(text.slice(at, at + size));
    at += size;
    if (at >= text.length) {
      clearInterval(timer);
      onEnd();
    }
  }, 45);
  return () => clearInterval(timer);
}

/**
 * What a scripted turn can do to its chat (preview.tsx plays it): start a turn on a message of the
 * member's (on its way first, as a send), add or change one of its items, stream a text, wait, end
 * it, wake the agent without a message, and wait for the member's answer to a card.
 */
export type Play = {
  start: (text: string) => Promise<void>;
  add: (item: Item) => void;
  update: (id: string, change: Partial<Item>) => void;
  stream: (id: string, text: string) => Promise<void>;
  wait: (ms: number) => Promise<void>;
  end: (change?: Partial<Turn>) => void;
  wake: (woke: NonNullable<Turn["woke"]>) => void;
  /** The agent reacts to the running turn's message with `emoji`, as its `react` tool does. */
  react: (emoji: string) => void;
  /** Resolves once the member answered or closed the card in the request box. */
  answered: (requestId: string) => Promise<void>;
  /** The running turn's ID. */
  turnId: () => string;
};

let played = 0;

/** A tool call that starts running; the function it returns ends it with its result and gives its ID. */
function run(
  play: Play,
  tool: string,
  input: Record<string, unknown>,
  target?: string,
) {
  const id = `play-${++played}`;
  play.add({
    type: "toolCall",
    id,
    tool,
    title: `Use ${tool}`,
    input,
    ...(target !== undefined && { target }),
    status: "running",
    output: "",
    result: null,
    error: null,
  });
  return (result: string | null) => {
    play.update(id, { status: "completed", result } as Partial<Item>);
    return id;
  };
}

/**
 * One turn of work: reasoning, three
 * reads, a text between the calls, a command and a memory update, then the answer and a shared file.
 */
export async function workTurn(play: Play, prompt: string): Promise<void> {
  await play.start(prompt);
  await play.wait(900);
  play.add({
    type: "reasoning",
    id: `play-${++played}`,
    text: "The bank statement and the ledger export are in the workspace. I'll read both, then the invoice index.",
  });
  await play.wait(1400);
  let done = run(play, "read_file", { path: "october.csv" }, "october.csv");
  await play.wait(1100);
  done("212 lines");
  done = run(
    play,
    "read_file",
    { path: "ledger-2026-10.csv" },
    "ledger-2026-10.csv",
  );
  await play.wait(900);
  done("1,104 lines");
  done = run(
    play,
    "read_file",
    { path: "invoices/index.md" },
    "invoices/index.md",
  );
  await play.wait(800);
  done("48 lines");
  await play.stream(
    `play-${++played}`,
    "The statement has 41 outgoing payments and 38 match an invoice. I'm checking the other three against the supplier list.",
  );
  await play.wait(400);
  done = run(
    play,
    "shell",
    {
      command: "python3 match.py --month 2026-10",
      description: "Match the payments",
    },
    "Match the payments",
  );
  await play.wait(1600);
  done(null);
  done = run(play, "memory", { action: "add" });
  await play.wait(900);
  const saved = done("Memory updated");
  play.add({ type: "memoryChanged", id: `play-${++played}`, callId: saved });
  await play.wait(500);
  await play.stream(
    `play-${++played}`,
    "The October figures are ready: **one payment has no invoice**.\n\n- 3 Oct, Maalderij Ter Hulst, €1,284.60: invoice not received.\n- The two others belong to November and are booked there.\n\nI noted in memory that this client sends invoices late.",
  );
  play.add({
    type: "sharedFile",
    id: `play-${++played}`,
    file: {
      id: `file-${played}`,
      name: "october-check.md",
      path: "/workspace/october-check.md",
      size: 1840,
      mediaType: "text/markdown",
    },
  });
  play.end();
}

/**
 * The preview's scripted day in one chat: a turn of work, after which the background review saves
 * to memory and makes a skill (a system line); a question the member answers or skips in the
 * request box, asked in a run beside a background export (the wake by the answer shows no line);
 * the export finishing, which wakes the agent under a system line; and thanks, which the agent
 * answers with a reaction.
 */
export async function octoberDay(play: Play): Promise<void> {
  await workTurn(play, "Finish the October check for Bakkerij Vervaecke");
  await play.wait(1500);
  // The background review, after the turn has ended, as the host marks its lines.
  const after = { after: play.turnId() };
  play.add({ type: "memoryChanged", id: `play-${++played}`, review: after });
  play.add({
    type: "skillChanged",
    id: `play-${++played}`,
    review: after,
    name: "monthly-check",
    change: "created",
  });
  // A skill the review could not clear says so in the line's grey.
  play.add({
    type: "skillNotCleared",
    id: `play-${++played}`,
    review: after,
    name: "client-notes",
  });
  await play.wait(2000);
  await play.start(
    "Export the October ledger, and ask me where the team outing should go",
  );
  await play.wait(1200);
  const asked = play.turnId();
  const done = run(
    play,
    "shell",
    {
      command: "python3 export.py --month 2026-10",
      description: "Export the October ledger",
      run_in_background: true,
    },
    "Export the October ledger",
  );
  await play.wait(700);
  const started = done("Started in the background");
  const exportId = `play-${++played}`;
  const exportStarted = Date.now();
  play.add({
    type: "task",
    id: exportId,
    kind: "command",
    title: "Export the October ledger",
    log: `/workspace/outputs/${exportId}.log`,
    status: "running",
    stoppedBy: null,
    exitCode: null,
    startedAt: exportStarted,
    endedAt: null,
    callId: started,
  });
  // Waits from the moment the card shows, so an answer given at once is not missed.
  const answered = play.answered("q-outing");
  play.add({
    type: "request",
    id: "q-outing",
    request: {
      kind: "question",
      question: "Where should the team go for the outing on 12 December?",
      options: [
        { id: "ghent", label: "Ghent" },
        { id: "bruges", label: "Bruges" },
        { id: "antwerp", label: "Antwerp" },
      ],
    },
    status: "open",
    answer: null,
  });
  await play.wait(600);
  await play.stream(
    `play-${++played}`,
    "The export runs in the background. I'm waiting for your pick.",
  );
  play.end();
  await answered;
  await play.wait(500);
  play.wake([{ turnId: asked, itemId: "q-outing" }]);
  await play.wait(800);
  play.end({ silent: true });
  await play.wait(1500);
  play.update(exportId, {
    status: "completed",
    exitCode: 0,
    endedAt: Date.now(),
  } as Partial<Item>);
  play.wake([{ turnId: asked, itemId: exportId }]);
  await play.wait(900);
  await play.stream(
    `play-${++played}`,
    "The October ledger is exported to `ledger-2026-10.xlsx`.",
  );
  play.end();
  await play.wait(2000);
  await play.start("thanks");
  await play.wait(1200);
  play.react("🙏");
  play.end({ silent: true });
}
