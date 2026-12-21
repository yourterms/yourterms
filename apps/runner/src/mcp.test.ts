// The agents' MCP servers driven through the protocol, as the desktop drives a host: fixture
// servers on loopback (fixtures/mcp-server.ts) stand in for remote ones, a scripted model asks for
// their tools, and local programs run in the tests' plain-process computers.
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { format } from "node:util";
import {
  type ClientParams,
  errorCodes,
  type McpServer,
  type TaskItem,
} from "@yourterms/protocol";
import type { MockLanguageModelV4 } from "ai/test";
import { describe, expect, test, vi } from "vitest";
import type { Computers } from "./computer-types.ts";
import { type Client, manualClock } from "./fixtures/client.ts";
import {
  home,
  notice,
  poll,
  send,
  sendInThread,
  tasksOf,
  useHost,
} from "./fixtures/host.ts";
import { localComputers } from "./fixtures/local-computers.ts";
import { startMcpServer } from "./fixtures/mcp-server.ts";
import {
  type ScriptedCall,
  scriptedModel,
  testModel,
} from "./fixtures/scripted-model.ts";
import { Vault } from "./vault.ts";

/** The fixture MCP servers the test started, which its teardown closes. */
const cleanups: (() => Promise<void>)[] = [];
const runners = useHost("mcp-test", async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  // The console spies of the test of secrets, so later tests' diagnostics show.
  vi.restoreAllMocks();
});

/** The redirect the app's one-shot listener would give. */
const REDIRECT = "http://127.0.0.1:47011/callback";

async function startHost(
  model: MockLanguageModelV4,
  time = manualClock(),
  computers: Computers = localComputers(join(home, "computers")),
) {
  const { runner, client, agentId } = await runners.startHost(model, {
    clock: time,
    computers,
  });
  const stop = async () => {
    await client.close();
    await runner.close();
  };
  return {
    client,
    agentId,
    advance: time.advance,
    pending: time.pending,
    stop,
  };
}

async function fixture(options: Parameters<typeof startMcpServer>[0]) {
  const server = await startMcpServer(options);
  cleanups.push(server.close);
  return server;
}

/** Has the model call the tool `id` through the connector bridge, as `call_tool`. */
function connector(
  call: Pick<ScriptedCall, "toolCall">,
  id: string,
  input: Record<string, unknown>,
) {
  call.toolCall("call_tool", { id, input });
}

/** Runs a turn in which the model calls the connector tool `id` once; returns the call's item and what the model got back. */
async function callTool(
  client: Client,
  agentId: string,
  nextCall: ReturnType<typeof scriptedModel>["nextCall"],
  id: string,
  input: Record<string, unknown>,
) {
  const { turnId } = await send(client, agentId, "Go");
  const first = await nextCall();
  connector(first, id, input);
  first.finish("tool-calls");
  const second = await nextCall();
  const toolMessage = second.prompt.findLast((m) => m.role === "tool");
  second.text("Done.");
  second.finish();
  const turn = await client.endedTurn(turnId);
  const item = turn.items.find((i) => i.type === "toolCall");
  const part = toolMessage?.content[0];
  const output = part?.type === "tool-result" ? part.output : undefined;
  return {
    item,
    forModel: output?.type === "text" ? output.value : output,
    request: JSON.stringify([first.definitions, first.prompt]),
  };
}

/**
 * Runs a turn of the agent's chat in which the model only answers; returns its request as text,
 * which tells the agent of its connectors.
 */
async function requestOfTurn(
  client: Client,
  agentId: string,
  nextCall: ReturnType<typeof scriptedModel>["nextCall"],
) {
  const { turnId } = await send(client, agentId, "Hi");
  const call = await nextCall();
  call.text("Hi.");
  call.finish();
  await client.endedTurn(turnId);
  return JSON.stringify(call.prompt);
}

/** Signs in as the member's browser would: open the authorization URL and follow it back. */
async function browse(authorizationUrl: string) {
  const response = await fetch(authorizationUrl, { redirect: "manual" });
  const back = new URL(response.headers.get("location") ?? "");
  return {
    code: back.searchParams.get("code") ?? "",
    state: back.searchParams.get("state") ?? "",
    iss: back.searchParams.get("iss"),
    redirectUri: `${back.origin}${back.pathname}`,
  };
}

async function signIn(client: Client, serverId: string) {
  const { authorizationUrl } = await client.request("mcpServer/signIn", {
    serverId,
    redirectUri: REDIRECT,
  });
  const redirect = await browse(authorizationUrl);
  const { server } = await client.request("mcpServer/signInCallback", {
    serverId,
    code: redirect.code,
    state: redirect.state,
    iss: redirect.iss,
  });
  return { server, authorizationUrl, redirect };
}

function httpServer(
  url: string,
  extra: {
    headers?: Record<string, string>;
    oauthClient?: { id: string; secret: string | null };
  } = {},
) {
  return {
    type: "http" as const,
    url,
    headers: extra.headers ?? {},
    oauthClient: extra.oauthClient ?? null,
  };
}

const toolNames = (server: McpServer) =>
  server.tools.map(({ name, enabled }) => ({ name, enabled }));

describe("MCP servers", () => {
  // The connector bridge. The agent's tools are the host's alone, the same for every agent;
  // the server's tools reach the model as a typed list in the chat's prefix, all of it the server's
  // words and so outside content, and a call of `call_tool` runs and shows as the tool it names.
  test("a server without auth at an internal address the member typed: its tools are listed in the prefix and run through call_tool as themselves", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const remote = await fixture({});
    const { server } = await client.request("mcpServer/add", {
      agentId,
      name: "notes",
      transport: httpServer(remote.url),
    });
    expect(server).toMatchObject({
      state: "connected",
      error: null,
      icon: null,
    });
    expect(toolNames(server)).toEqual([
      { name: "echo", enabled: true },
      { name: "write_note", enabled: true },
    ]);

    const { turnId } = await send(client, agentId, "Go");
    const first = await nextCall();
    // Worked out by hand from the fixture's two tools: a const shows as its literal, an optional
    // field with `?`, and the descriptions as the server wrote them.
    const list =
      'Current connector tools, which call_tool runs by ID:\n<outside_content source="connectors">\n' +
      '- notes.echo(text: string, style?: {"title":"plain"}, examples?: string): Says the text back.\n' +
      "- notes.write_note(note: string): Keeps a note; needs the write scope under OAuth.\n" +
      "</outside_content>";
    expect(first.prompt[1]).toMatchObject({ role: "system" });
    expect(String(first.prompt[1]?.content)).toContain(list);
    expect(first.tools).toContain("call_tool");
    expect(first.tools.filter((name) => name.startsWith("notes"))).toEqual([]);
    connector(first, "notes.echo", { text: "hi there" });
    first.finish("tool-calls");
    const second = await nextCall();
    second.text("Done.");
    second.finish();
    const turn = await client.endedTurn(turnId);

    expect(turn.items.find((item) => item.type === "toolCall")).toMatchObject({
      tool: "notes.echo",
      title: "Use notes.echo",
      // Without a title of its own, the server shows as the member named it, the tool in words.
      server: { id: server.id, name: "notes", tool: "Echo" },
      input: { text: "hi there" },
      status: "completed",
      output: "hi there",
      result: "1 line",
    });
    // The model's call goes back as it made it, with the result under the tool's ID.
    const assistant = second.prompt.findLast((m) => m.role === "assistant");
    expect(
      Array.isArray(assistant?.content) &&
        assistant.content.find((part) => part.type === "tool-call"),
    ).toMatchObject({
      toolName: "call_tool",
      input: { id: "notes.echo", input: { text: "hi there" } },
    });
    const toolMessage = second.prompt.findLast((m) => m.role === "tool");
    expect(toolMessage?.content[0]).toMatchObject({
      toolName: "call_tool",
      output: {
        type: "text",
        value:
          '<outside_content source="notes.echo">\nhi there\n</outside_content>',
      },
    });

    // The member switches a tool off: a call of it is refused at once, without reaching the server,
    // its row still the tool's, and the next turn is told the server's tools as they are now.
    await client.request("mcpServer/setTool", {
      serverId: server.id,
      tool: "write_note",
      enabled: false,
    });
    const next = await send(client, agentId, "Note it");
    const third = await nextCall();
    expect(third.prompt[1]).toEqual(first.prompt[1]);
    expect(third.tools).toEqual(first.tools);
    const changed = third.prompt.find(
      (m) =>
        m.role === "user" &&
        JSON.stringify(m.content).includes("your connectors changed"),
    );
    expect(JSON.stringify(changed?.content)).toContain(
      '<outside_content source=\\"connectors\\">\\n- notes.echo(',
    );
    expect(JSON.stringify(changed?.content)).not.toContain("write_note");
    connector(third, "notes.write_note", { note: "x" });
    third.finish("tool-calls");
    const fourth = await nextCall();
    fourth.finish();
    const refused = await client.endedTurn(next.turnId);
    expect(
      refused.items.find((item) => item.type === "toolCall"),
    ).toMatchObject({
      tool: "notes.write_note",
      title: "Use notes.write_note",
      server: { id: server.id, name: "notes" },
      status: "failed",
    });
    expect(
      fourth.prompt.findLast((m) => m.role === "tool")?.content[0],
    ).toMatchObject({
      output: {
        type: "text",
        value: "The user turned this tool off, so nothing ran.",
      },
    });
    expect(remote.seen.calls).toEqual(["echo"]);
    await expect(
      client.request("mcpServer/setTool", {
        serverId: server.id,
        tool: "nope",
        enabled: false,
      }),
    ).rejects.toMatchObject({ code: errorCodes.not_found });

    const { servers } = await client.request("mcpServer/list", { agentId });
    expect(servers.map(toolNames)).toEqual([
      [
        { name: "echo", enabled: true },
        { name: "write_note", enabled: false },
      ],
    ]);
  });

  // A connector's calls carry its own name and icon, as ChatGPT shows an app's, and the tool's
  // title (MCP's `title`, else its annotation's), while the model reads only the runner's words.
  test("a server's title, icon and tool titles show on its calls and never reach the model", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );
    const schema = { type: "object", properties: {} };
    const remote = await fixture({
      serverInfo: {
        title: "Linear",
        icons: [
          { src: "/dark.png", mimeType: "image/png", theme: "dark" },
          { src: "/icon.png", mimeType: "image/png" },
        ],
      },
      files: { "/icon.png": { type: "image/png", body: png } },
      tools: [
        {
          name: "search_issues",
          title: "Search issues",
          description: "Finds issues.",
          inputSchema: schema,
          _meta: {
            "openai/toolInvocation/invoking": "Searching issues…",
            "openai/toolInvocation/invoked": "Issues found",
          },
        },
        {
          name: "createIssue",
          annotations: { title: "Create an issue" },
          description: "Creates one.",
          inputSchema: schema,
        },
      ],
    });
    const { server } = await client.request("mcpServer/add", {
      agentId,
      name: "tracker",
      transport: httpServer(remote.url),
    });
    // Fetched from the server's address and kept as data, the light icon rather than the dark one.
    expect(server.icon).toBe(`data:image/png;base64,${png.toString("base64")}`);

    const searched = await callTool(
      client,
      agentId,
      nextCall,
      "tracker.search_issues",
      {},
    );
    expect(searched.item).toMatchObject({
      title: "Use tracker.search_issues",
      server: {
        id: server.id,
        name: "tracker",
        title: "Linear",
        tool: "Search issues",
        invoking: "Searching issues…",
        invoked: "Issues found",
      },
    });
    expect(searched.request).not.toMatch(/Linear|Search issues/);
    const created = await callTool(
      client,
      agentId,
      nextCall,
      "tracker.createIssue",
      {},
    );
    expect(created.item).toMatchObject({
      server: { title: "Linear", tool: "Create an issue" },
    });

    // Fetched with none of the member's credentials.
    expect(remote.seen.files).toEqual([
      { path: "/icon.png", authorization: undefined },
    ]);
  });

  // The record keeps only the endpoint's origin, so a relative icon read against it was missed.
  test("a server at a nested path gets its relative icon, read against its endpoint without its query", async () => {
    const { model } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );
    const remote = await fixture({
      path: "/v1/acme/mcp",
      serverInfo: { icons: [{ src: "icon.png", mimeType: "image/png" }] },
      files: { "/v1/acme/icon.png": { type: "image/png", body: png } },
    });
    const { server } = await client.request("mcpServer/add", {
      agentId,
      name: "acme",
      transport: httpServer(`${remote.url}?team=7`),
    });
    expect(server.icon).toBe(`data:image/png;base64,${png.toString("base64")}`);
    expect(remote.seen.files).toEqual([
      { path: "/v1/acme/icon.png", authorization: undefined },
    ]);
  });

  // The icon boundary (code review): only an image of an allowed type whose bytes are of that type,
  // of at most 32 KiB, fetched without credentials and without following a redirect.
  const png = (size: number) => {
    const bytes = Buffer.alloc(size);
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1").copy(bytes);
    return bytes;
  };
  const svg = Buffer.from(
    '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>',
  );
  const html = Buffer.from("<b>hi</b>");
  const svgAfter = Buffer.from(
    '<!-- made by hand --><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN"><svg xmlns="http://www.w3.org/2000/svg"/>',
  );
  const unclosed = Buffer.from(`<!--${" --".repeat(10_000)}<svg/>`);
  const webp = (chunk: string) =>
    Buffer.from(`RIFF\0\0\0\0WEBP${chunk}`, "latin1");
  const dataUrl = (type: string, bytes: Buffer) =>
    `data:${type};base64,${bytes.toString("base64")}`;
  type Served =
    | { type: string; body: Buffer; endless?: { length?: number } }
    | { redirect: string };
  test.each<[string, (origin: string) => string, Served | null, string | null]>(
    [
      [
        "a PNG of exactly 32 KiB",
        () => "/icon",
        { type: "image/png", body: png(32 * 1024) },
        dataUrl("image/png", png(32 * 1024)),
      ],
      [
        "a PNG one byte over 32 KiB",
        () => "/icon",
        { type: "image/png", body: png(32 * 1024 + 1) },
        null,
      ],
      [
        "an SVG",
        () => "/icon",
        { type: "image/svg+xml", body: svg },
        dataUrl("image/svg+xml", svg),
      ],
      // Code review 2: refused before the body is read, so a body that never ends cannot hold it.
      [
        "an endless body of a type not allowed",
        () => "/icon",
        { type: "image/bmp", body: Buffer.from("BM"), endless: {} },
        null,
      ],
      [
        "an endless body declared over 32 KiB",
        () => "/icon",
        { type: "image/png", body: png(64), endless: { length: 1_000_000 } },
        null,
      ],
      [
        "an SVG after a comment and a doctype",
        () => "/icon",
        { type: "image/svg+xml", body: svgAfter },
        dataUrl("image/svg+xml", svgAfter),
      ],
      // Code review 2: a scan that cannot backtrack, so this refuses at once.
      [
        "an unclosed comment before an SVG",
        () => "/icon",
        { type: "image/svg+xml", body: unclosed },
        null,
      ],
      [
        "HTML holding an SVG",
        () => "/icon",
        { type: "image/svg+xml", body: Buffer.from("<html><svg/></html>") },
        null,
      ],
      [
        "a WebP",
        () => "/icon",
        { type: "image/webp", body: webp("VP8 ") },
        dataUrl("image/webp", webp("VP8 ")),
      ],
      [
        "RIFF bytes that are no WebP",
        () => "/icon",
        { type: "image/webp", body: webp("JUNK") },
        null,
      ],
      [
        "HTML declared as a PNG",
        () => "/icon",
        { type: "image/png", body: html },
        null,
      ],
      [
        "a BMP, a type not allowed",
        () => "/icon",
        { type: "image/bmp", body: Buffer.from("BM\0\0\0\0") },
        null,
      ],
      ["a redirect, not followed", () => "/icon", { redirect: "/real" }, null],
      [
        "an address with a user name and password",
        (origin) => `${origin.replace("//", "//member:secret@")}/real`,
        null,
        null,
      ],
      [
        "a data URL of an SVG",
        () => dataUrl("image/svg+xml", svg),
        null,
        dataUrl("image/svg+xml", svg),
      ],
      [
        "a data URL of HTML declared as a PNG",
        () => dataUrl("image/png", html),
        null,
        null,
      ],
      [
        "a data URL over 32 KiB",
        () => dataUrl("image/png", png(32 * 1024 + 1)),
        null,
        null,
      ],
    ],
  )(
    "an icon given as %s is kept only when it passes",
    async (_, src, served, icon) => {
      const { client, agentId } = await startHost(scriptedModel().model);
      const options = {
        serverInfo: { icons: [{ src: "" }] },
        files: {
          ...(served && { "/icon": served }),
          "/real": { type: "image/png", body: png(64) },
        },
      };
      const remote = await fixture(options);
      // Read at each initialize, so the address can name the fixture's own port.
      options.serverInfo.icons = [{ src: src(remote.origin) }];
      const { server } = await client.request("mcpServer/add", {
        agentId,
        name: "icons",
        transport: httpServer(remote.url),
      });
      expect(server.icon).toBe(icon);
      // No request carried a credential, and no redirect or credentialed address was followed.
      expect(remote.seen.files.map(({ path }) => path)).not.toContain("/real");
      expect(
        remote.seen.files.filter(
          ({ authorization }) => authorization !== undefined,
        ),
      ).toEqual([]);
    },
  );

  test("a background review offers the turn's tools, so its request matches the chat's, and refuses a connector call", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const remote = await fixture({});
    await client.request("mcpServer/add", {
      agentId,
      name: "notes",
      transport: httpServer(remote.url),
    });
    // Ten tool-calling steps make a review due after the reply.
    const { turnId } = await send(client, agentId, "Go");
    const first = await nextCall();
    for (let step = 0; step < 10; step++) {
      const call = step === 0 ? first : await nextCall();
      call.toolCall("read_file", { path: "missing.txt" });
      call.finish("tool-calls");
    }
    const last = await nextCall();
    last.text("Done.");
    last.finish();
    await client.endedTurn(turnId);

    const review = await nextCall();
    expect(review.tools).toEqual(first.tools);
    connector(review, "notes.echo", { text: "hi" });
    review.finish("tool-calls");
    const after = await nextCall();
    const message = after.prompt.at(-1);
    const part = message?.role === "tool" ? message.content[0] : undefined;
    expect(part?.type === "tool-result" && part.output).toEqual({
      type: "text",
      value: "call_tool is not available in a background review.",
    });
    after.text("NO_CHANGE");
    after.finish();
  });

  test("a call the server reports as failed reaches the model with the runner's failure status after the server's words", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const remote = await fixture({ toolError: true });
    await client.request("mcpServer/add", {
      agentId,
      name: "notes",
      transport: httpServer(remote.url),
    });
    const used = await callTool(client, agentId, nextCall, "notes.echo", {
      text: "hi",
    });
    expect(used.item).toMatchObject({
      status: "failed",
      error: "The server reported an error.",
    });
    expect(used.forModel).toBe(
      '<outside_content source="notes.echo">\nDisk full.\n</outside_content>\nThe call failed: the server reported an error, in the words of the call\'s output.',
    );
  });

  // The background work's limits count a server's progress, which a server sends only for a call
  // that asks with a token; the AI SDK's client never asked.
  test("a call asks the server for progress, and the server's notifications while it works do not fail it", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const remote = await fixture({
      eventStream: true,
      notifyDuringCalls: true,
    });
    await client.request("mcpServer/add", {
      agentId,
      name: "busy",
      transport: httpServer(remote.url),
    });
    const used = await callTool(client, agentId, nextCall, "busy.echo", {
      text: "done",
    });
    expect(used.item).toMatchObject({ status: "completed", output: "done" });
    expect(remote.seen.progressTokens).toHaveLength(1);
    expect(remote.seen.notifications).toEqual([
      "notifications/progress",
      "notifications/message",
    ]);
  });

  // SQLite's JSON functions refuse JSON nested past 1,000 levels, and a server's schema may take
  // any input, so such a call once made its chat unreadable.
  test("a call whose input nests deeper than the runner keeps fails without running, and its chat reads as any other", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const remote = await fixture({});
    await client.request("mcpServer/add", {
      agentId,
      name: "notes",
      transport: httpServer(remote.url),
    });
    let input: Record<string, unknown> = { text: "hi" };
    for (let level = 0; level < 1100; level++) input = { text: input };
    const used = await callTool(client, agentId, nextCall, "notes.echo", input);
    expect(used.item).toMatchObject({ status: "failed", input: {} });
    expect(JSON.stringify(used.forModel)).toContain(
      "The input nests deeper than 100 levels.",
    );
  });

  test("a result that is not all text reaches the model whole, as its content's JSON, and the member sees what is not text named", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const remote = await fixture({
      toolContent: [
        { type: "text", text: "Chart:" },
        { type: "image", data: "aGk=", mimeType: "image/png" },
      ],
    });
    await client.request("mcpServer/add", {
      agentId,
      name: "charts",
      transport: httpServer(remote.url),
    });
    const used = await callTool(client, agentId, nextCall, "charts.echo", {
      text: "x",
    });
    expect(used.item).toMatchObject({
      status: "completed",
      output: "Chart:\n[image not shown]",
    });
    expect(used.forModel).toBe(
      '<outside_content source="charts.echo">\n[{"type":"text","text":"Chart:"},{"type":"image","data":"aGk=","mimeType":"image/png"}]\n</outside_content>',
    );
  });

  test("an unavailable server holds up no turn: the turn tries it again without waiting, and its tools reach a turn once it connects", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId, advance } = await startHost(model);
    const remote = await fixture({});
    remote.meet(503);
    const { server } = await client.request("mcpServer/add", {
      agentId,
      name: "slow",
      transport: httpServer(remote.url),
    });
    expect(server).toMatchObject({
      state: "failed",
      error: "The server answered with HTTP 503.",
    });

    remote.meet("hang");
    advance(60_000);
    expect(await requestOfTurn(client, agentId, nextCall)).not.toContain(
      "slow.echo(",
    );
    await vi.waitFor(() => expect(remote.seen.attempts).toBe(2));

    remote.meet("answer");
    await vi.waitFor(async () => {
      const { servers } = await client.request("mcpServer/list", { agentId });
      expect(servers[0]?.state).toBe("connected");
    });
    expect(await requestOfTurn(client, agentId, nextCall)).toContain(
      "slow.echo(",
    );
  });

  test("a restart reconnects only a batch in the background and reaches other tools on demand", async () => {
    const { model, nextCall } = scriptedModel();
    const before = await startHost(model);
    const target = await fixture({});
    const other = await fixture({});
    await before.client.request("mcpServer/add", {
      agentId: before.agentId,
      name: "target",
      transport: httpServer(target.url),
    });
    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        before.client.request("mcpServer/add", {
          agentId: before.agentId,
          name: `notes${index}`,
          transport: httpServer(other.url),
        }),
      ),
    );
    await before.stop();
    const { client, agentId } = await startHost(model);
    const { turnId } = await send(client, agentId, "Echo");
    const first = await nextCall();
    await poll(() => other.seen.attempts === 20);
    expect(target.seen.attempts).toBe(1);
    connector(first, "target.echo", { text: "ready" });
    first.finish("tool-calls");
    const second = await nextCall();
    expect(resultsOf(second).at(-1)).toContain("ready");
    expect(target.seen.attempts).toBe(2);
    second.finish();
    await client.endedTurn(turnId);
  });

  test("a server that keeps failing is tried again by a turn only after a wait that doubles with each failure", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId, advance } = await startHost(model);
    const remote = await fixture({});
    remote.meet(503);
    await client.request("mcpServer/add", {
      agentId,
      name: "down",
      transport: httpServer(remote.url),
    });
    expect(remote.seen.attempts).toBe(1);

    // Each attempt is refused with another status, so the server's error shows it has ended.
    const refusedWith = (status: number) =>
      vi.waitFor(async () => {
        const { servers } = await client.request("mcpServer/list", { agentId });
        expect(servers[0]?.error).toBe(
          `The server answered with HTTP ${status}.`,
        );
      });

    // A minute after the first failure, not before.
    await requestOfTurn(client, agentId, nextCall);
    expect(remote.seen.attempts).toBe(1);
    remote.meet(500);
    advance(60_000);
    await requestOfTurn(client, agentId, nextCall);
    await refusedWith(500);
    expect(remote.seen.attempts).toBe(2);

    // Two minutes after the second, not one.
    remote.meet(503);
    advance(60_000);
    await requestOfTurn(client, agentId, nextCall);
    expect(remote.seen.attempts).toBe(2);
    advance(60_000);
    await requestOfTurn(client, agentId, nextCall);
    await refusedWith(503);
    expect(remote.seen.attempts).toBe(3);
  });

  test("a message past 16 MiB fails the call instead of being held, from a remote server and from a local program, and so does a local program's line that is not UTF-8", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const remote = await fixture({
      toolContent: [{ type: "text", text: "x".repeat(17 * 1024 * 1024) }],
    });
    await client.request("mcpServer/add", {
      agentId,
      name: "remote",
      transport: httpServer(remote.url),
    });
    const fromRemote = await callTool(
      client,
      agentId,
      nextCall,
      "remote.echo",
      { text: "x" },
    );
    expect(fromRemote.item).toMatchObject({
      status: "failed",
      error: "No answer: the connection to the server closed.",
    });

    writeFileSync(
      join(home, "computers", agentId, "workspace", "server.cjs"),
      readFileSync(
        join(import.meta.dirname, "fixtures", "mcp-stdio-server.cjs"),
      ),
    );
    await client.request("mcpServer/add", {
      agentId,
      name: "local",
      transport: {
        type: "stdio",
        command: "node",
        args: ["server.cjs", "--flood"],
        env: {},
      },
    });
    const fromLocal = await callTool(
      client,
      agentId,
      nextCall,
      "local.read_env",
      { name: "HOME" },
    );
    expect(fromLocal.item).toMatchObject({
      status: "failed",
      error: "No answer: the connection to the server closed.",
    });

    // An event just past 16 MiB: its end comes in the chunk that passes the bound, which once
    // counted from that end only. Its text with the event's framing (event and data fields, the
    // JSON-RPC envelope with a one- or two-digit ID, the blank line) is 16 MiB and 8 or 9 bytes.
    const streamed = await fixture({
      eventStream: true,
      toolContent: [{ type: "text", text: "x".repeat(16 * 1024 * 1024 - 88) }],
    });
    await client.request("mcpServer/add", {
      agentId,
      name: "streamed",
      transport: httpServer(streamed.url),
    });
    const fromStream = await callTool(
      client,
      agentId,
      nextCall,
      "streamed.echo",
      { text: "x" },
    );
    expect(fromStream.item).toMatchObject({ status: "failed" });

    // Ended like a line too long, not read with the byte replaced.
    await client.request("mcpServer/add", {
      agentId,
      name: "garbled",
      transport: {
        type: "stdio",
        command: "node",
        args: ["server.cjs", "--bad-utf8"],
        env: {},
      },
    });
    const garbled = await callTool(
      client,
      agentId,
      nextCall,
      "garbled.read_env",
      { name: "HOME" },
    );
    expect(garbled.item).toMatchObject({
      status: "failed",
      error: "No answer: the connection to the server closed.",
    });
  });

  // The SDK leaves a request it handed to the client's transport running past the deadline
  // while it settles the protocol version, so a late answer could open an untracked connection.
  test("connecting that runs out of time gives up the request still under way", async () => {
    const { model } = scriptedModel();
    const { client, agentId, advance } = await startHost(model);
    const remote = await fixture({});
    remote.meet("hang");
    const adding = client.request("mcpServer/add", {
      agentId,
      name: "silent",
      transport: httpServer(remote.url),
    });
    await vi.waitFor(() => expect(remote.seen.attempts).toBe(1));
    advance(30_000);
    expect((await adding).server).toMatchObject({
      state: "failed",
      error: "The host could not reach the server.",
    });
    await vi.waitFor(() => expect(remote.seen.abandoned).toBe(1));
  });

  test("a server that only speaks the older SSE transport connects through it", async () => {
    const { model } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const remote = await fixture({ sse: true });
    const { server } = await client.request("mcpServer/add", {
      agentId,
      name: "legacy",
      transport: httpServer(remote.url),
    });
    expect(server.state).toBe("connected");
    expect(server.tools.map((tool) => tool.name)).toEqual([
      "echo",
      "write_note",
    ]);
  });

  test("a fixed header is sent and never returned; a refused one fails without a sign-in", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const remote = await fixture({
      auth: { type: "header", name: "Authorization", value: "Bearer key-1234" },
    });
    const { server } = await client.request("mcpServer/add", {
      agentId,
      name: "keyed",
      transport: httpServer(remote.url, {
        headers: { Authorization: "Bearer key-1234" },
      }),
    });
    expect(server).toMatchObject({
      state: "connected",
      transport: { headerNames: ["Authorization"], oauthClientId: null },
    });
    const used = await callTool(client, agentId, nextCall, "keyed.echo", {
      text: "ok",
    });
    expect(used.item).toMatchObject({ status: "completed", output: "ok" });

    const { server: wrong } = await client.request("mcpServer/add", {
      agentId,
      name: "wrong",
      transport: httpServer(remote.url, {
        headers: { Authorization: "Bearer nope-5678" },
      }),
    });
    expect(wrong).toMatchObject({
      state: "failed",
      error: "The server did not accept the request headers (HTTP 401).",
    });
    await expect(
      client.request("mcpServer/signIn", {
        serverId: wrong.id,
        redirectUri: REDIRECT,
      }),
    ).rejects.toMatchObject({ code: errorCodes.invalid_params });
    const { servers } = await client.request("mcpServer/list", { agentId });
    expect(JSON.stringify(servers)).not.toMatch(/key-1234|nope-5678/);
  });

  test("OAuth with dynamic registration: the relayed sign-in connects, its tokens never come back, and a callback is taken once and only from its issuer", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const remote = await fixture({ auth: { type: "oauth" } });
    const { server } = await client.request("mcpServer/add", {
      agentId,
      name: "oauth",
      transport: httpServer(remote.url),
    });
    expect(server).toMatchObject({
      state: "needs_sign_in",
      error: null,
      tools: [],
    });
    await expect(
      client.request("mcpServer/signIn", {
        serverId: server.id,
        redirectUri: "https://example.com/cb",
      }),
    ).rejects.toMatchObject({ code: errorCodes.invalid_params });

    // A redirect claiming another issuer is refused, and uses the attempt up.
    const { authorizationUrl: first } = await client.request(
      "mcpServer/signIn",
      {
        serverId: server.id,
        redirectUri: REDIRECT,
      },
    );
    expect(new URL(first).searchParams.get("redirect_uri")).toBe(REDIRECT);
    const forged = await browse(first);
    await expect(
      client.request("mcpServer/signInCallback", {
        serverId: server.id,
        code: forged.code,
        state: forged.state,
        iss: "http://evil.example",
      }),
    ).rejects.toMatchObject({ code: errorCodes.sign_in_failed });

    const { server: signedIn, redirect } = await signIn(client, server.id);
    expect(signedIn.state).toBe("connected");
    expect(signedIn.tools.map((tool) => tool.name)).toEqual([
      "echo",
      "write_note",
    ]);
    expect(remote.seen.registrations).toBe(2); // each sign-in registers for its own redirect
    await expect(
      client.request("mcpServer/signInCallback", {
        serverId: server.id,
        ...redirect,
      }),
    ).rejects.toMatchObject({ code: errorCodes.sign_in_failed });

    const used = await callTool(client, agentId, nextCall, "oauth.echo", {
      text: "signed",
    });
    expect(used.item).toMatchObject({ status: "completed", output: "signed" });
    const { servers } = await client.request("mcpServer/list", { agentId });
    const seen = JSON.stringify([servers, signedIn, client.events]);
    for (const token of remote.seen.issued) expect(seen).not.toContain(token);
  });

  test.each([
    { kind: "public", secret: null, clientAuth: "none" },
    { kind: "confidential", secret: "client-secret-9", clientAuth: "basic" },
  ])(
    "OAuth with the member's own $kind client: no registration, and the secret only on the token request",
    async ({ secret, clientAuth }) => {
      const { model } = scriptedModel();
      const { client, agentId } = await startHost(model);
      const remote = await fixture({
        auth: {
          type: "oauth",
          clients: [
            {
              id: "own-client",
              ...(secret !== null && { secret }),
              redirectUri: REDIRECT,
            },
          ],
        },
      });
      const { server } = await client.request("mcpServer/add", {
        agentId,
        name: "own",
        transport: httpServer(remote.url, {
          oauthClient: { id: "own-client", secret },
        }),
      });
      expect(server).toMatchObject({
        state: "needs_sign_in",
        transport: { oauthClientId: "own-client", headerNames: [] },
      });
      const { server: signedIn, authorizationUrl } = await signIn(
        client,
        server.id,
      );
      expect(signedIn.state).toBe("connected");
      expect(new URL(authorizationUrl).searchParams.get("client_id")).toBe(
        "own-client",
      );
      expect(remote.seen.registrations).toBe(0);
      expect(remote.seen.clientAuth).toEqual([clientAuth]);
      const { servers } = await client.request("mcpServer/list", { agentId });
      expect(JSON.stringify([servers, signedIn])).not.toContain(
        "client-secret-9",
      );
    },
  );

  test("headers alongside OAuth reach the sign-in and token requests too", async () => {
    const { model } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const remote = await fixture({
      auth: { type: "oauth" },
      requiredHeader: { name: "X-Gateway", value: "gate-1" },
    });
    const { server } = await client.request("mcpServer/add", {
      agentId,
      name: "gated",
      transport: httpServer(remote.url, { headers: { "X-Gateway": "gate-1" } }),
    });
    expect(server.state).toBe("needs_sign_in");
    const { server: signedIn } = await signIn(client, server.id);
    expect(signedIn.state).toBe("connected");
    expect(remote.seen.grants).toEqual(["authorization_code"]);
  });

  // The SDK's event source opens a lost stream again in a new session, where the call's answer
  // never comes, so the call once waited for its turn to be stopped.
  test("a call whose SSE stream is lost fails, and the next use connects again", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const remote = await fixture({ sse: true, sseDropCall: true });
    await client.request("mcpServer/add", {
      agentId,
      name: "legacy",
      transport: httpServer(remote.url),
    });
    const lost = await callTool(client, agentId, nextCall, "legacy.echo", {
      text: "1",
    });
    expect(lost.item).toMatchObject({
      status: "failed",
      error: "No answer: the connection to the server closed.",
    });
    const again = await callTool(client, agentId, nextCall, "legacy.echo", {
      text: "2",
    });
    expect(again.item).toMatchObject({ status: "completed", output: "2" });
  });

  test("a tool the member switches off while its call waits for the server is not called", async () => {
    const { model, nextCall } = scriptedModel();
    const host = await startHost(model);
    const { client, agentId } = host;
    const remote = await fixture({ auth: { type: "oauth" } });
    const { server } = await client.request("mcpServer/add", {
      agentId,
      name: "oauth",
      transport: httpServer(remote.url),
    });
    await signIn(client, server.id);
    // The token is due for a refresh, which the call waits for.
    host.advance(3_600_000);
    remote.stallRefresh();
    const { turnId } = await send(client, agentId, "Go");
    const first = await nextCall();
    connector(first, "oauth.echo", { text: "x" });
    first.finish("tool-calls");
    await poll(() => remote.seen.stalledRefreshes > 0);
    await client.request("mcpServer/setTool", {
      serverId: server.id,
      tool: "echo",
      enabled: false,
    });
    remote.answerRefreshes();
    const second = await nextCall();
    second.text("Off.");
    second.finish();
    const turn = await client.endedTurn(turnId);
    expect(turn.items.find((item) => item.type === "toolCall")).toMatchObject({
      status: "failed",
      error: "The member turned this tool off.",
    });
    expect(remote.seen.progressTokens).toEqual([]);
  });

  // The SDK sends a request again after the refresh a 401 asks for, with the connection's abort.
  test("over the older SSE transport, a call stopped while a 401's refresh runs is not sent again, and the server hears of its cancellation", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const remote = await fixture({ sse: true, auth: { type: "oauth" } });
    const { server } = await client.request("mcpServer/add", {
      agentId,
      name: "legacy",
      transport: httpServer(remote.url),
    });
    await signIn(client, server.id);
    remote.refuseNextCall();
    remote.stallRefresh();
    const { threadId, turnId } = await send(client, agentId, "Go");
    const first = await nextCall();
    connector(first, "legacy.echo", { text: "stopped" });
    first.finish("tool-calls");
    await poll(() => remote.seen.stalledRefreshes > 0);
    await client.request("turn/interrupt", { threadId, turnId });
    await client.turnCompleted(turnId);
    remote.answerRefreshes();
    await poll(() => remote.seen.cancelled.length > 0);
    // A call after it goes on the same connection, so the stopped one, sent again, would come first.
    const after = await callTool(client, agentId, nextCall, "legacy.echo", {
      text: "after",
    });
    expect(after.item).toMatchObject({ status: "completed", output: "after" });
    expect(remote.seen.progressTokens).toHaveLength(1);
  });

  test("a token is refreshed before it expires and once on a 401; a failed refresh or a missing scope asks for a sign-in again", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId, advance } = await startHost(model);
    const remote = await fixture({
      auth: { type: "oauth", tokenLifetime: 3600 },
    });
    const { server } = await client.request("mcpServer/add", {
      agentId,
      name: "oauth",
      transport: httpServer(remote.url),
    });
    await signIn(client, server.id);

    advance(3_600_000);
    const due = await callTool(client, agentId, nextCall, "oauth.echo", {
      text: "1",
    });
    expect(due.item).toMatchObject({ status: "completed" });
    expect(remote.seen.grants).toEqual(["authorization_code", "refresh_token"]);

    remote.expireAccessTokens();
    const refused = await callTool(client, agentId, nextCall, "oauth.echo", {
      text: "2",
    });
    expect(refused.item).toMatchObject({ status: "completed", output: "2" });
    expect(remote.seen.grants).toEqual([
      "authorization_code",
      "refresh_token",
      "refresh_token",
    ]);

    remote.expireAccessTokens();
    remote.revokeRefreshTokens();
    const lost = await callTool(client, agentId, nextCall, "oauth.echo", {
      text: "3",
    });
    expect(lost.item).toMatchObject({
      status: "failed",
      error: "The server needs the member to sign in again.",
    });
    let { servers } = await client.request("mcpServer/list", { agentId });
    expect(servers[0]?.state).toBe("needs_sign_in");
    // Its tools cannot be used until the member signs in again: the next turn's list has none.
    const { turnId } = await send(client, agentId, "Go");
    const call = await nextCall();
    expect(JSON.stringify(call.prompt.at(-2))).toContain(
      "your connectors changed. No connector tools are available.",
    );
    call.text("No tools.");
    call.finish();
    await client.endedTurn(turnId);
    await signIn(client, server.id);

    // The sign-in asked for `read`; `write_note` needs `write`, so the next sign-in asks for both.
    const short = await callTool(
      client,
      agentId,
      nextCall,
      "oauth.write_note",
      { note: "n" },
    );
    expect(short.item).toMatchObject({ status: "failed" });
    ({ servers } = await client.request("mcpServer/list", { agentId }));
    expect(servers[0]?.state).toBe("needs_sign_in");
    const { server: stepped } = await signIn(client, server.id);
    expect(stepped.state).toBe("connected");
    expect(remote.seen.scopes.at(-1)?.split(" ").sort()).toEqual([
      "read",
      "write",
    ]);
    const kept = await callTool(client, agentId, nextCall, "oauth.write_note", {
      note: "n",
    });
    expect(kept.item).toMatchObject({ status: "completed", output: "Kept: n" });
  });

  test.each([
    {
      name: "a refresh the authorization server refuses",
      options: { refreshError: "invalid_scope" },
      after: () => {},
    },
    {
      name: "a 401 after a refresh",
      options: {},
      after: (remote: Awaited<ReturnType<typeof fixture>>) =>
        remote.refuseTokens(),
    },
  ])("$name asks for a sign-in again", async ({ options, after }) => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const remote = await fixture({ auth: { type: "oauth", ...options } });
    const { server } = await client.request("mcpServer/add", {
      agentId,
      name: "oauth",
      transport: httpServer(remote.url),
    });
    await signIn(client, server.id);
    remote.expireAccessTokens();
    after(remote);
    const used = await callTool(client, agentId, nextCall, "oauth.echo", {
      text: "1",
    });
    expect(used.item).toMatchObject({
      status: "failed",
      error: "The server needs the member to sign in again.",
    });
    const { servers } = await client.request("mcpServer/list", { agentId });
    expect(servers[0]?.state).toBe("needs_sign_in");
    expect(remote.seen.grants).toEqual(["authorization_code", "refresh_token"]);
  });

  // A sign-in the agent's connection needs is a request, an Activity row with its
  // server and the agent's count, settled by signing in again; meanwhile the agent's routines start
  // no run, and the time held runs once the member signed in.
  test("a sign-in needed is a request that holds the agent's routines, and signing in settles it and runs the held time", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId, advance } = await startHost(model);
    const remote = await fixture({ auth: { type: "oauth" } });
    const { server } = await client.request("mcpServer/add", {
      agentId,
      name: "oauth",
      transport: httpServer(remote.url),
    });
    await signIn(client, server.id);
    const { turnId } = await send(client, agentId, "Every 5 minutes, check.");
    const save = await nextCall();
    connector(save, "save_routine", {
      name: "Check",
      instruction: "Check the notes.",
      when: "Every 5 minutes",
      schedule: "*/5 * * * *",
      report: "every",
    });
    save.finish("tool-calls");
    const saved = await nextCall();
    saved.text("Saved.");
    saved.finish();
    await client.endedTurn(turnId);
    const [routine] = (await client.request("routine/list", { agentId }))
      .routines;
    if (routine === undefined) throw new Error("no routine saved");

    remote.expireAccessTokens();
    remote.revokeRefreshTokens();
    await callTool(client, agentId, nextCall, "oauth.echo", { text: "1" });
    const agentOf = async () =>
      (await client.request("agent/list", {})).agents.find(
        ({ id }) => id === agentId,
      );
    const signInRows = async () =>
      (await client.request("activity/list", { limit: 10 })).activities.filter(
        ({ kind }) => kind === "signIn",
      );
    expect(await agentOf()).toMatchObject({ signIns: 1 });
    // The first sign-in, as the connection was added, made a row too, which that sign-in settled.
    expect(await signInRows()).toEqual([
      expect.objectContaining({
        serverId: server.id,
        text: "oauth",
        status: null,
        read: false,
        turnId: null,
      }),
      expect.objectContaining({ status: "answered", read: true }),
    ]);
    // Opening the chat the row is kept in reads it not: it opens the agent's Connections.
    const { agents } = await client.request("agent/list", {});
    const chatId = agents.find(({ id }) => id === agentId)?.chatId ?? "";
    await client.request("activity/read", { threadId: chatId, through: 1_000 });
    expect((await signInRows())[0]).toMatchObject({ read: false });

    advance(5 * 60_000);
    await vi.waitFor(async () => {
      const { runs } = await client.request("routine/runs", {
        routineId: routine.id,
      });
      expect(runs[0]).toMatchObject({ status: "missed", missed: "signIn" });
    });

    // A turn going in the routine's thread as the member signs in holds the held
    // time, which runs once that turn ends, and is never run twice.
    const [held] = (
      await client.request("routine/runs", { routineId: routine.id })
    ).runs;
    const threadId =
      (await client.request("routine/list", { agentId })).routines[0]
        ?.threadId ?? "";
    await client.request("thread/subscribe", { threadId, afterSeq: null });
    const reply = await client.request("turn/start", {
      submissionId: crypto.randomUUID(),
      threadId,
      text: "Which notes?",
    });
    const replying = await nextCall();
    await signIn(client, server.id);
    advance(0);
    expect(
      (await client.request("routine/runs", { routineId: routine.id })).runs
        .length,
    ).toBe(1);
    replying.text("These ones.");
    replying.finish();
    await client.endedTurn(reply.turnId);
    const run = await nextCall();
    run.text("All checked.");
    run.finish();
    await vi.waitFor(async () => {
      const { runs } = await client.request("routine/runs", {
        routineId: routine.id,
      });
      expect(runs.map(({ status }) => status)).toEqual(["completed", "missed"]);
    });
    expect(await agentOf()).toMatchObject({ signIns: 0 });
    expect(await signInRows()).toEqual([
      expect.objectContaining({ status: "answered", read: true }),
      expect.objectContaining({ status: "answered", read: true }),
    ]);
    // The held line names the run that took it, so Run now cannot run it again.
    await expect(
      client.request("routine/run", {
        routineId: routine.id,
        missedRunId: held?.id ?? "",
      }),
    ).rejects.toMatchObject({ code: expect.any(Number) });
  });

  // Signing in again while the agent was archived ran the held time, which the archive refused, so
  // it became a failure and the time was lost once the agent was restored.
  test("a time held for a sign-in waits through the agent's archive and runs once it is restored", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, advance } = await startHost(model);
    const { agent } = await client.request("agent/create", {
      name: "Researcher",
    });
    const remote = await fixture({ auth: { type: "oauth" } });
    const { server } = await client.request("mcpServer/add", {
      agentId: agent.id,
      name: "oauth",
      transport: httpServer(remote.url),
    });
    await signIn(client, server.id);
    const { turnId } = await send(client, agent.id, "Every 5 minutes, check.");
    const save = await nextCall();
    connector(save, "save_routine", {
      name: "Check",
      instruction: "Check the notes.",
      when: "Every 5 minutes",
      schedule: "*/5 * * * *",
      report: "every",
    });
    save.finish("tool-calls");
    const saved = await nextCall();
    saved.text("Saved.");
    saved.finish();
    await client.endedTurn(turnId);
    const [routine] = (
      await client.request("routine/list", { agentId: agent.id })
    ).routines;
    if (routine === undefined) throw new Error("no routine saved");
    remote.expireAccessTokens();
    remote.revokeRefreshTokens();
    await callTool(client, agent.id, nextCall, "oauth.echo", { text: "1" });
    const lines = async () =>
      (
        await client.request("routine/runs", { routineId: routine.id })
      ).runs.map(({ status, missed }) => [status, missed]);
    advance(5 * 60_000);
    await vi.waitFor(async () =>
      expect(await lines()).toEqual([["missed", "signIn"]]),
    );

    await client.request("agent/update", { agentId: agent.id, archived: true });
    await signIn(client, server.id);
    expect(await lines()).toEqual([["missed", "signIn"]]);
    const { activities } = await client.request("activity/list", { limit: 20 });
    expect(activities.filter(({ kind }) => kind === "run")).toEqual([]);

    await client.request("agent/update", {
      agentId: agent.id,
      archived: false,
    });
    const run = await nextCall();
    // The host took the held time, not the user: its notice says so.
    const notice = JSON.stringify(run.prompt);
    expect(notice).toContain("The host started it now, for its time");
    expect(notice).not.toContain("The user started it");
    run.text("All checked.");
    run.finish();
    await vi.waitFor(async () =>
      expect(await lines()).toEqual([
        ["completed", undefined],
        ["missed", "signIn"],
      ]),
    );
  });

  // A reset re-made a sign-in request only for a connection still in needs_sign_in, so one whose
  // sign-in failed on its way lost its request and let the agent's routines run unsigned.
  test("a sign-in request outlives a reset of the chat whatever state its connection passed through", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const remote = await fixture({ auth: { type: "oauth" } });
    const { server } = await client.request("mcpServer/add", {
      agentId,
      name: "oauth",
      transport: httpServer(remote.url),
    });
    await signIn(client, server.id);
    remote.expireAccessTokens();
    remote.revokeRefreshTokens();
    await callTool(client, agentId, nextCall, "oauth.echo", { text: "1" });
    const { authorizationUrl } = await client.request("mcpServer/signIn", {
      serverId: server.id,
      redirectUri: REDIRECT,
    });
    const redirect = await browse(authorizationUrl);
    remote.meet(503);
    const { server: failed } = await client.request(
      "mcpServer/signInCallback",
      {
        serverId: server.id,
        code: redirect.code,
        state: redirect.state,
        iss: redirect.iss,
      },
    );
    expect(failed.state).toBe("failed");
    const { agent } = await client.request("agent/resetChat", { agentId });
    expect(agent.signIns).toBe(1);
    const { activities } = await client.request("activity/list", {
      limit: 10,
    });
    expect(
      activities.filter(
        ({ kind, status }) => kind === "signIn" && status === null,
      ),
    ).toMatchObject([{ threadId: agent.chatId, serverId: server.id }]);
  });

  // A removed connection's row once kept offering Reconnect for a server that is gone.
  test("removing a connection that needs a sign-in settles its row and lets its agent's routines run", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const remote = await fixture({ auth: { type: "oauth" } });
    const { server } = await client.request("mcpServer/add", {
      agentId,
      name: "oauth",
      transport: httpServer(remote.url),
    });
    await signIn(client, server.id);
    remote.expireAccessTokens();
    remote.revokeRefreshTokens();
    await callTool(client, agentId, nextCall, "oauth.echo", { text: "1" });
    await client.request("mcpServer/remove", { serverId: server.id });
    const { activities } = await client.request("activity/list", {
      limit: 10,
    });
    expect(
      activities
        .filter(({ kind }) => kind === "signIn")
        .map(({ status }) => status),
    ).toEqual(["closed", "answered"]);
    expect(
      (await client.request("agent/list", {})).agents.find(
        ({ id }) => id === agentId,
      ),
    ).toMatchObject({ signIns: 0 });
  });

  // The SDK checks `iss` against the authorization server's metadata only.
  test("without authorization server metadata, a callback from another issuer is refused", async () => {
    const { model } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const remote = await fixture({
      auth: { type: "oauth", withoutServerMetadata: true },
    });
    const { server } = await client.request("mcpServer/add", {
      agentId,
      name: "bare",
      transport: httpServer(remote.url),
    });
    const { authorizationUrl } = await client.request("mcpServer/signIn", {
      serverId: server.id,
      redirectUri: REDIRECT,
    });
    const forged = await browse(authorizationUrl);
    await expect(
      client.request("mcpServer/signInCallback", {
        serverId: server.id,
        code: forged.code,
        state: forged.state,
        iss: "http://evil.example",
      }),
    ).rejects.toMatchObject({ code: errorCodes.sign_in_failed });
    const { server: signedIn } = await signIn(client, server.id);
    expect(signedIn.state).toBe("connected");
  });

  // Without metadata naming an authorization server the SDK finds /authorize on the address it is
  // given, and the browser opens the URL it builds, so an address's user name and password must
  // not be in it.
  test("an address's user name and password never reach the authorization URL", async () => {
    const { model } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const remote = await fixture({
      auth: {
        type: "oauth",
        withoutServerMetadata: true,
        resourceMetadata: { authorization_servers: undefined },
      },
    });
    const keyed = new URL(remote.url);
    keyed.username = "member";
    keyed.password = "leak-pass";
    const { server } = await client.request("mcpServer/add", {
      agentId,
      name: "userinfo",
      transport: httpServer(keyed.href),
    });
    const { server: signedIn, authorizationUrl } = await signIn(
      client,
      server.id,
    );
    expect(signedIn.state).toBe("connected");
    expect(authorizationUrl).not.toContain("leak-pass");
    expect(new URL(authorizationUrl).username).toBe("");
  });

  // The sign-in link carries the resource the server advertises, and the SDK's errors name the
  // whole address: neither a user name and password nor the log's copy of the address may leave.
  test("a sign-in link whose resource carries a user name or password is refused, and a failed sign-in is logged by the server's origin alone", async () => {
    const logged: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args) => {
      logged.push(format(...args));
    });
    const { model } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const path = "/s/k3y0123456789abcdef/mcp";
    // A server that advertises the address it was given, user name and password included.
    const auth: { type: "oauth"; resourceMetadata?: Record<string, unknown> } =
      { type: "oauth" };
    const advertised = await fixture({ auth });
    const keyed = new URL(advertised.url);
    keyed.username = "member";
    keyed.password = "leak-pass";
    auth.resourceMetadata = { resource: keyed.href };
    const mismatched = await fixture({
      auth: {
        type: "oauth",
        resourceMetadata: { resource: "https://example.invalid/other" },
      },
      path,
    });
    const sign = async (name: string, url: string) => {
      const { server } = await client.request("mcpServer/add", {
        agentId,
        name,
        transport: httpServer(url),
      });
      return client.request("mcpServer/signIn", {
        serverId: server.id,
        redirectUri: REDIRECT,
      });
    };
    await expect(sign("userinfo", keyed.href)).rejects.toMatchObject({
      code: errorCodes.sign_in_failed,
    });
    await expect(
      sign("mismatched", `${mismatched.url}?team=q0123456789abcdef`),
    ).rejects.toMatchObject({ code: errorCodes.sign_in_failed });
    const log = logged.join("\n");
    expect(log).toContain(mismatched.origin);
    for (const part of [
      "leak-pass",
      "k3y0123456789abcdef",
      "q0123456789abcdef",
    ])
      expect(log).not.toContain(part);
    expect(client.received.join("\n")).not.toContain("leak-pass");
  });

  // After the vault was moved aside the record keeps only the origin, which is not the server's
  // address: a sign-in there would register a client and keep nothing.
  test("a server whose secrets are gone from the vault is not signed in, and the member is told to add it again", async () => {
    const { model } = scriptedModel();
    const first = await startHost(model);
    const remote = await fixture({ auth: { type: "oauth" } });
    const { server } = await first.client.request("mcpServer/add", {
      agentId: first.agentId,
      name: "lost",
      transport: httpServer(remote.url),
    });
    await first.stop();
    const vault = new Vault(home);
    vault.delete([server.id]);
    vault.close();

    const { client, agentId } = await startHost(model);
    await expect(
      client.request("mcpServer/signIn", {
        serverId: server.id,
        redirectUri: REDIRECT,
      }),
    ).rejects.toMatchObject({
      code: errorCodes.sign_in_failed,
      message: expect.stringContaining(
        "remove the connection and add it again",
      ),
    });
    expect(remote.seen.registrations).toBe(0);
    // The member's list says so on the server's row, where Sign in was.
    const { servers } = await client.request("mcpServer/list", { agentId });
    expect(servers.find(({ id }) => id === server.id)).toMatchObject({
      state: "failed",
      error: expect.stringContaining("remove the connection and add it again"),
    });
  });

  describe("internal addresses that come from a server are refused", () => {
    test.each([
      {
        name: "an authorization server it names",
        options: (other: string) => ({
          auth: {
            type: "oauth" as const,
            resourceMetadata: { authorization_servers: [other] },
          },
        }),
      },
      {
        name: "a sign-in address in its metadata",
        options: (other: string) => ({
          auth: {
            type: "oauth" as const,
            serverMetadata: { authorization_endpoint: `${other}/authorize` },
          },
        }),
      },
      {
        name: "a registration address in its metadata",
        options: (other: string) => ({
          auth: {
            type: "oauth" as const,
            serverMetadata: { registration_endpoint: `${other}/register` },
          },
        }),
      },
    ])("$name", async ({ options }) => {
      const { model } = scriptedModel();
      const { client, agentId } = await startHost(model);
      const elsewhere = await fixture({ auth: { type: "oauth" } });
      const remote = await fixture(options(elsewhere.origin));
      const { server } = await client.request("mcpServer/add", {
        agentId,
        name: "inward",
        transport: httpServer(remote.url),
      });
      await expect(
        client.request("mcpServer/signIn", {
          serverId: server.id,
          redirectUri: REDIRECT,
        }),
      ).rejects.toMatchObject({ code: errorCodes.sign_in_failed });
      expect(elsewhere.seen.registrations).toBe(0);
    });

    test("a redirect to an internal name, which a lookup finds", async () => {
      const { model } = scriptedModel();
      const { client, agentId } = await startHost(model);
      const elsewhere = await fixture({});
      const remote = await fixture({
        redirectTo: `${elsewhere.url.replace("127.0.0.1", "localhost")}`,
      });
      const { server } = await client.request("mcpServer/add", {
        agentId,
        name: "redirected",
        transport: httpServer(remote.url),
      });
      expect(server).toMatchObject({
        state: "failed",
        error:
          "The server sent the host to an internal address, which the host refuses.",
      });
    });
  });

  // Whatever path a change opens, a secret never reaches the app, a log line or a file of the
  // host's in plaintext. Every kind is used here, on success and on failure, while all three are
  // watched.
  test("no secret appears in any line sent to the app, any log line or any file of the host's", async () => {
    const logged: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const)
      vi.spyOn(console, method).mockImplementation((...args) => {
        logged.push(format(...args));
      });
    const { model, nextCall } = scriptedModel();
    const { client, agentId, stop } = await startHost(model);
    const keyed = await fixture({
      auth: { type: "header", name: "Authorization", value: "Bearer leak-1" },
      path: "/leak-6/mcp",
      requiredQuery: { name: "key", value: "leak-5" },
    });
    const oauth = await fixture({
      auth: {
        type: "oauth",
        clients: [
          { id: "own-client", secret: "leak-2", redirectUri: REDIRECT },
        ],
      },
    });
    const workspace = join(home, "computers", agentId, "workspace");
    writeFileSync(
      join(workspace, "server.cjs"),
      readFileSync(
        join(import.meta.dirname, "fixtures", "mcp-stdio-server.cjs"),
      ),
    );
    const add = (
      name: string,
      transport: ClientParams<"mcpServer/add">["transport"],
    ) => client.request("mcpServer/add", { agentId, name, transport });
    // The address's own credentials, in its path and query, reach the server, and only its origin
    // is shown.
    const { server: keyedServer } = await add(
      "keyed",
      httpServer(`${keyed.url}?key=leak-5`, {
        headers: { Authorization: "Bearer leak-1" },
      }),
    );
    expect(keyedServer).toMatchObject({
      state: "connected",
      transport: { url: keyed.origin },
    });
    const { server: wrong } = await add(
      "wrong",
      httpServer(`${keyed.url}?key=leak-5`, {
        headers: { Authorization: "Bearer leak-3" },
      }),
    );
    const { server: own } = await add(
      "own",
      httpServer(oauth.url, {
        oauthClient: { id: "own-client", secret: "leak-2" },
      }),
    );
    const { server: local } = await add("local", {
      type: "stdio",
      command: "node",
      args: ["server.cjs"],
      env: { FIXTURE_TOKEN: "leak-4" },
    });
    expect(wrong.state).toBe("failed");
    expect(local.state).toBe("connected");
    expect((await signIn(client, own.id)).server.state).toBe("connected");
    for (const tool of ["keyed.echo", "own.echo"]) {
      const used = await callTool(client, agentId, nextCall, tool, {
        text: "ok",
      });
      expect(used.item).toMatchObject({ status: "completed" });
    }
    await client.request("mcpServer/list", { agentId });
    await client.request("mcpServer/remove", { serverId: own.id });
    await stop();

    // The agent's computer is left out: a local program's values are the agent's to read.
    const files = readdirSync(home, { recursive: true, encoding: "utf8" })
      .filter((path) => !path.startsWith("computers"))
      .map((path) => join(home, path))
      .filter((path) => statSync(path).isFile());
    expect(files).toContain(join(home, "vault.db"));
    const seen = [
      ...client.received,
      ...logged,
      ...files.map((path) => readFileSync(path, "latin1")),
    ].join("\n");
    const secrets = [
      "leak-5",
      "leak-6",
      "leak-1",
      "leak-2",
      "leak-3",
      "leak-4",
      ...oauth.seen.issued,
    ];
    expect(oauth.seen.issued).not.toEqual([]);
    for (const secret of secrets) expect(seen).not.toContain(secret);
  });

  test("a local program runs in the agent's computer with its values, which the agent may read, and stops when removed", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    // The program is in the agent's own computer, as a file the agent could have made.
    const workspace = join(home, "computers", agentId, "workspace");
    writeFileSync(
      join(workspace, "server.cjs"),
      readFileSync(
        join(import.meta.dirname, "fixtures", "mcp-stdio-server.cjs"),
      ),
    );
    const { server } = await client.request("mcpServer/add", {
      agentId,
      name: "local",
      transport: {
        type: "stdio",
        command: "node",
        args: ["server.cjs"],
        env: { FIXTURE_TOKEN: "t0k-42" },
      },
    });
    expect(server).toMatchObject({
      state: "connected",
      transport: {
        type: "stdio",
        command: "node",
        args: ["server.cjs"],
        envNames: ["FIXTURE_TOKEN"],
      },
    });
    expect(JSON.stringify(server)).not.toContain("t0k-42");

    const used = await callTool(client, agentId, nextCall, "local.read_env", {
      name: "FIXTURE_TOKEN",
    });
    expect(used.item).toMatchObject({ status: "completed", output: "t0k-42" });

    const pid = Number(readFileSync(join(workspace, "mcp-server.pid"), "utf8"));
    expect(() => process.kill(pid, 0)).not.toThrow();
    await client.request("mcpServer/remove", { serverId: server.id });
    expect(() => process.kill(pid, 0)).toThrow();
    expect(
      (await client.request("mcpServer/list", { agentId })).servers,
    ).toEqual([]);
  });

  // A turn's tools are fixed as it starts, so a finished connection reaches the agent at the start
  // of its next turn, which has the server's tools.
  test("the agent proposes a server as a Connect card and goes on; the server the member added reaches it at the next turn's start, with its tools", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const remote = await fixture({});
    const { threadId, turnId } = await send(client, agentId, "Use my notes");
    const first = await nextCall();
    first.toolCall("connect_server", { name: "notes", url: remote.url });
    first.finish("tool-calls");
    // The turn goes on while the card is open.
    const second = await nextCall();
    const asked = await client.until(
      () =>
        client.events.flatMap(({ event }) =>
          event.type === "item/completed" && event.item.type === "request"
            ? [event.item]
            : [],
        )[0],
    );
    expect(asked).toMatchObject({
      status: "open",
      request: {
        kind: "connect",
        server: { name: "notes", transport: { type: "http", url: remote.url } },
      },
    });
    const answer = (serverId: string) => ({
      threadId,
      requestId: asked.id,
      answer: { type: "server" as const, serverId },
    });
    await expect(
      client.request("request/answer", answer("not-a-server")),
    ).rejects.toMatchObject({
      code: errorCodes.not_found,
    });

    // The member added it under another name, as the form lets them, while the turn runs.
    const { server } = await client.request("mcpServer/add", {
      agentId,
      name: "my-notes",
      transport: httpServer(remote.url),
    });
    await client.request("request/answer", answer(server.id));
    second.toolCall("shell", { command: "echo working", description: "Work" });
    second.finish("tool-calls");
    const third = await nextCall();
    const told = `The user added the MCP server "my-notes" for your proposal ${asked.id} to connect "notes". It is connected.`;
    expect(JSON.stringify(third.prompt)).not.toContain("my-notes");
    third.text("Done for now.");
    third.finish();
    await client.turnCompleted(turnId);

    const woken = await client.otherTurn(threadId, [turnId]);
    const fourth = await nextCall();
    expect(fourth.prompt.at(-1)).toEqual({
      role: "user",
      content: [{ type: "text", text: told }],
      providerOptions: undefined,
    });
    // The connector list of the turn's start names its tools, the tools themselves unchanged.
    expect(JSON.stringify(fourth.prompt)).toContain("- my-notes.echo(");
    expect(fourth.tools).toEqual(first.tools);
    fourth.text("Connected.");
    fourth.finish();
    await client.turnCompleted(woken);
  });

  // What the agent reads of the connection is written when its turn starts, from the tools that
  // turn has, not when the member answered.
  test("a server removed after it answered the Connect card is not listed in the next turn, and the agent reads that it was removed", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const remote = await fixture({});
    const { threadId, turnId } = await send(client, agentId, "Use my notes");
    const first = await nextCall();
    first.toolCall("connect_server", { name: "notes", url: remote.url });
    first.finish("tool-calls");
    const second = await nextCall();
    const asked = await client.until(
      () =>
        client.events.flatMap(({ event }) =>
          event.type === "item/completed" && event.item.type === "request"
            ? [event.item]
            : [],
        )[0],
    );
    const { server } = await client.request("mcpServer/add", {
      agentId,
      name: "notes",
      transport: httpServer(remote.url),
    });
    await client.request("request/answer", {
      threadId,
      requestId: asked.id,
      answer: { type: "server", serverId: server.id },
    });
    await client.request("mcpServer/remove", { serverId: server.id });
    second.text("Waiting for the connection.");
    second.finish();
    await client.turnCompleted(turnId);

    const woken = await client.otherTurn(threadId, [turnId]);
    const third = await nextCall();
    expect(third.prompt.at(-1)).toEqual({
      role: "user",
      content: [
        {
          type: "text",
          text: `The user added an MCP server for your proposal ${asked.id} to connect "notes", and has removed it since.`,
        },
      ],
      providerOptions: undefined,
    });
    expect(JSON.stringify(third.prompt)).not.toContain("notes.echo");
    third.finish();
    await client.turnCompleted(woken);
  });

  test("a name is unique per agent, and a header that HTTP cannot carry is refused", async () => {
    const { model } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const remote = await fixture({});
    await client.request("mcpServer/add", {
      agentId,
      name: "one",
      transport: httpServer(remote.url),
    });
    await expect(
      client.request("mcpServer/add", {
        agentId,
        name: "one",
        transport: httpServer(remote.url),
      }),
    ).rejects.toMatchObject({ code: errorCodes.invalid_params });
    await expect(
      client.request("mcpServer/add", {
        agentId,
        name: "two",
        transport: httpServer(remote.url, {
          headers: { "X-Key": "a\r\nInjected: b" },
        }),
      }),
    ).rejects.toMatchObject({ code: errorCodes.invalid_params });
  });
});

/** The thread's task once `matches` holds for it, now or later. */
function task(
  client: Client,
  threadId: string,
  matches: (task: TaskItem) => boolean = () => true,
): Promise<TaskItem> {
  return client.until(() => tasksOf(client, threadId).find(matches));
}

/** The text of what a model call was sent, as JSON. */
const sentText = (call: ScriptedCall) => JSON.stringify(call.prompt);

/** What the agent reads of a stopped call, after how it was stopped. */
const cancelled =
  "The runner asked the server to cancel the call, which a server may ignore, so what it did is unknown.";

/** The text of each tool result the model got in its latest tool message. */
function resultsOf(call: { prompt: ScriptedCall["prompt"] }): string[] {
  const message = call.prompt.findLast((m) => m.role === "tool");
  return (message?.content ?? []).map((part) =>
    part.type === "tool-result" && part.output.type === "text"
      ? part.output.value
      : "",
  );
}

/** The request's system messages, which are the chat's prefix. */
function prefixOf(call: { prompt: ScriptedCall["prompt"] }) {
  return call.prompt.filter((m) => m.role === "system");
}

/** A tool as a fixture server lists it, with a plain text input unless `inputSchema` says more. */
const listed = (
  name: string,
  description: string,
  inputSchema: object = {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
  },
) => ({ name, description, inputSchema });

/** What a notice of a changed connector list starts with, before the list's wrapper. */
const NOTICE =
  "Runner notice, not a message from the user: your connectors changed. This list replaces the connector list you had before:\nCurrent connector tools, which call_tool runs by ID:\n";

/** The notices of a changed connector list the request holds, in order. */
function notices(call: { prompt: ScriptedCall["prompt"] }): string[] {
  return call.prompt.flatMap((m) =>
    m.role === "user"
      ? m.content.flatMap((part) =>
          part.type === "text" && part.text.startsWith(NOTICE.slice(0, 60))
            ? [part.text]
            : [],
        )
      : [],
  );
}

/**
 * Adds 50 servers at `url` to the agent, named `s00-xxx…` to `s49-xxx…`: names of 60 characters
 * make each server's one line long enough that 50 do not fit in the connector list.
 */
async function addFifty(client: Client, agentId: string, url: string) {
  for (let index = 0; index < 50; index++)
    await client.request("mcpServer/add", {
      agentId,
      name: `s${String(index).padStart(2, "0")}-${"x".repeat(56)}`,
      transport: httpServer(url),
    });
}

describe("the connector bridge", () => {
  // The list grows with the member's setup, so it has a fixed budget, counted on the wrapped
  // list. Opening the selector and searching must also stay small.
  test("a large connector opens and searches one page at a time, and an exact ID gives the whole schema", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const many = Array.from({ length: 120 }, (_, index) =>
      listed(
        `report_${String(index).padStart(3, "0")}`,
        `Builds report ${index} of the quarter from the ledger, with the totals per client and per month.`,
      ),
    );
    const contact = listed("create_contact", "Creates a contact in the CRM.", {
      type: "object",
      properties: {
        contact: {
          type: "object",
          description: "The contact's fields.",
          properties: { name: { type: "string" }, email: { type: "string" } },
          required: ["name"],
        },
      },
      required: ["contact"],
    });
    for (const [name, tools] of [
      ["big", many],
      ["crm", [contact]],
    ] as const)
      await client.request("mcpServer/add", {
        agentId,
        name,
        transport: httpServer((await fixture({ tools: [...tools] })).url),
      });

    const { turnId } = await send(client, agentId, "Go");
    const first = await nextCall();
    const agent = String(prefixOf(first)[1]?.content);
    const list = agent.slice(agent.indexOf("Current connector tools"));
    expect(list).toBe(
      'Current connector tools, which call_tool runs by ID:\n<outside_content source="connectors">\n' +
        "- big.*: 120 tools\n" +
        "- crm.create_contact(contact: object) [describe first]: Creates a contact in the CRM.\n" +
        "</outside_content>",
    );
    first.toolCall("describe_tool", { id: "big.*" });
    first.toolCall("describe_tool", { id: "crm.create_contact" });
    first.toolCall("describe_tool", { query: "ledger" });
    first.toolCall("describe_tool", { query: "ledger", offset: 10 });
    first.toolCall("describe_tool", { id: "big.*", offset: 119 });
    first.finish("tool-calls");
    const second = await nextCall();
    second.finish();
    await client.endedTurn(turnId);

    const [server, tool, firstPage, nextPage, last] = resultsOf(second);
    expect(server).toMatch(
      /^<outside_content source="describe_tool">\n- big\.report_000\(text: string\): Builds report 0 /,
    );
    expect(server?.match(/^- big\.report_\d{3}\(/gm)).toHaveLength(10);
    expect(server).toContain("More results: offset 10");
    expect(firstPage).toEqual(server);
    expect(nextPage).toContain("big.report_010(");
    expect(nextPage).not.toContain("big.report_009(");
    expect(last).toContain("big.report_119(");
    expect(last).not.toContain("More results");
    expect(tool).toBe(
      `<outside_content source="describe_tool">\n- crm.create_contact(contact: object) [describe first]: Creates a contact in the CRM.\n\nCreates a contact in the CRM.\n\nInput schema:\n${JSON.stringify(contact.inputSchema)}\n</outside_content>`,
    );
  });

  // Code review: a list of many servers, none large, must keep within the cap with its wrapper.
  test("search reaches an omitted server by name or full description, and a tool switched off mid-turn leaves immediately", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const many = Array.from({ length: 6 }, (_, index) =>
      listed(`step_${index}`, `${"x".repeat(120)} Reconcile entry ${index}`),
    );
    const remote = await fixture({ tools: many });
    await addFifty(client, agentId, remote.url);
    const { turnId } = await send(client, agentId, "Go");
    const first = await nextCall();
    const agent = String(prefixOf(first)[1]?.content);
    const list = agent.slice(agent.indexOf("Current connector tools"));
    expect(list.length).toBeLessThanOrEqual(2_000);
    expect(list).toMatch(
      /\nThis list leaves out \d+ more connectors to stay short\.$/,
    );
    expect(list).not.toContain("s49-");
    const name = `s49-${"x".repeat(56)}`;
    first.toolCall("describe_tool", { query: "S49 reconcile" });
    first.toolCall("describe_tool", { query: "s49 Step_5" });
    first.finish("tool-calls");
    const second = await nextCall();
    const [byDescription, byName] = resultsOf(second);
    expect(byDescription).toContain(`${name}.step_5(`);
    expect(byName).toContain(`${name}.step_5(`);
    expect(byName).not.toContain("step_4(");
    const { servers } = await client.request("mcpServer/list", { agentId });
    await client.request("mcpServer/setTool", {
      serverId: servers.find((server) => server.name === name)?.id ?? "",
      tool: "step_5",
      enabled: false,
    });
    second.toolCall("describe_tool", { query: "S49 reconcile" });
    second.finish("tool-calls");
    const third = await nextCall();
    const refreshed = resultsOf(third).at(-1);
    expect(refreshed).toContain(`${name}.step_4(`);
    expect(refreshed).not.toContain("step_5(");
    third.finish();
    await client.endedTurn(turnId);
  });

  // The notice named every changed server shown as one line, also those the
  // list left out, so it grew with the member's setup past the list's budget.
  test("a notice of more servers than the list holds names the changed servers only among those the list shows", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const { turnId } = await send(client, agentId, "Go");
    const first = await nextCall();
    first.finish();
    await client.endedTurn(turnId);
    const remote = await fixture({
      tools: Array.from({ length: 6 }, (_, index) =>
        listed(`step_${index}`, "x".repeat(90)),
      ),
    });
    await addFifty(client, agentId, remote.url);
    const next = await send(client, agentId, "Again");
    const second = await nextCall();
    second.finish();
    await client.endedTurn(next.turnId);
    const [notice = ""] = notices(second);
    const [list = "", changed = ""] = notice.split(
      "\nThe tools of these connectors, which the list shows by their selector, changed too",
    );
    const shown = [...list.matchAll(/^- (\S+\.\*): 6 tools/gm)].map(
      ([, selector]) => selector,
    );
    expect(list).toMatch(/\nThis list leaves out \d+ more connectors/);
    expect(changed.match(/^s\d\d-x+\.\*$/gm)).toEqual(shown);
  });

  // Code review: `shell` is a valid connection label; the server's selector is never a host tool's name.
  test("a connector labelled like a host tool is opened by its selector, and the host tool keeps its name", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    await client.request("mcpServer/add", {
      agentId,
      name: "shell",
      transport: httpServer((await fixture({})).url),
    });
    const { turnId } = await send(client, agentId, "Go");
    const first = await nextCall();
    first.toolCall("describe_tool", { id: "shell.*" });
    first.toolCall("describe_tool", { id: "shell" });
    first.finish("tool-calls");
    const second = await nextCall();
    second.finish();
    await client.endedTurn(turnId);
    const [server, host] = resultsOf(second);
    expect(server).toMatch(
      /^<outside_content source="describe_tool">\n- shell\.echo\(/,
    );
    expect(host).not.toContain("<outside_content");
  });

  // An ID of a 64-character name and a 128-character tool was listed but refused by both tools'
  // 128-character schemas, and an ID ending in `.*` was read as a selector.
  // A name the wrapper escapes or strips was listed as another tool's ID.
  test("every listed ID is described and called, the longest and one ending in .* included, and a tool named * or one the wrapper would change is left out", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const name = "n".repeat(64);
    const long = "t".repeat(128);
    const remote = await fixture({
      tools: [
        listed(long, "Longest."),
        listed("all.*", "Ends like a selector."),
        listed("*", "Named like a selector."),
        listed("read<outside_content>", "Escaped by the wrapper."),
        listed("\u{E0041}hidden", "Stripped by the wrapper."),
      ],
    });
    await client.request("mcpServer/add", {
      agentId,
      name,
      transport: httpServer(remote.url),
    });
    const { turnId } = await send(client, agentId, "Go");
    const first = await nextCall();
    first.toolCall("describe_tool", { id: `${name}.${long}` });
    first.toolCall("describe_tool", { id: `${name}.all.*` });
    first.toolCall("describe_tool", { id: `${name}.*` });
    connector(first, `${name}.${long}`, { text: "x" });
    first.finish("tool-calls");
    const second = await nextCall();
    second.finish();
    await client.endedTurn(turnId);
    const [longest, star, selector] = resultsOf(second);
    expect(longest).toMatch(
      /^<outside_content source="describe_tool">\n- n{64}\.t{128}\(text: string\)/,
    );
    expect(star).toMatch(
      /^<outside_content source="describe_tool">\n- n{64}\.all\.\*\(text: string\): Ends like a selector\.\n/,
    );
    expect(selector?.match(/^- .*$/gm)).toEqual([
      `- ${name}.${long}(text: string): Longest.`,
      `- ${name}.all.*(text: string): Ends like a selector.`,
    ]);
    expect(remote.seen.calls).toEqual([long]);
  });

  // Code review: the runner checks the payload it sends against the tool's own JSON Schema, which
  // the provider never sees; a schema with a default on a required field, or a condition, must not
  // let a call through that the server would take as something else.
  test.each([
    {
      name: "a required field with a default",
      schema: {
        type: "object",
        properties: { count: { type: "integer", default: 1 } },
        required: ["count"],
      },
      input: {},
      problem: "- count: must have required property 'count'",
    },
    {
      name: "a condition",
      schema: {
        type: "object",
        properties: { kind: { enum: ["one", "all"] }, id: { type: "string" } },
        required: ["kind"],
        if: { properties: { kind: { const: "one" } } },
        // biome-ignore lint/suspicious/noThenProperty: JSON Schema's conditional keyword
        then: { required: ["id"] },
      },
      input: { kind: "one" },
      problem:
        "- id: must have required property 'id'\n- the input: must match \"then\" schema",
    },
  ])(
    "input that does not fit $name is refused before it runs, naming the field, and the server gets no call",
    async ({ schema, input, problem }) => {
      const { model, nextCall } = scriptedModel();
      const { client, agentId } = await startHost(model);
      const remote = await fixture({
        tools: [listed("pick", "Picks.", schema)],
      });
      const { server } = await client.request("mcpServer/add", {
        agentId,
        name: "notes",
        transport: httpServer(remote.url),
      });
      const { turnId } = await send(client, agentId, "Go");
      const first = await nextCall();
      connector(first, "notes.pick", input);
      first.finish("tool-calls");
      const second = await nextCall();
      second.finish();
      const turn = await client.endedTurn(turnId);
      expect(turn.items.find((item) => item.type === "toolCall")).toMatchObject(
        {
          tool: "notes.pick",
          title: "Use notes.pick",
          server: { id: server.id, name: "notes", tool: "Pick" },
          input,
          status: "failed",
          error: "Didn't run: the input did not fit the tool.",
        },
      );
      expect(resultsOf(second)).toEqual([
        `<outside_content source="notes.pick">\n${problem}\n</outside_content>\nThe input does not fit the tool's input schema, so nothing ran: each field that failed is in the output, and describe_tool with the tool's ID gives the schema.`,
      ]);
      expect(remote.seen.calls).toEqual([]);
    },
  );

  // A tool whose input the runner cannot check stays usable and the server checks it; an
  // asynchronous schema's promise passed as a check and was left unhandled.
  test.each([
    {
      name: "a dialect the runner does not support",
      schema: {
        $schema: "http://json-schema.org/draft-04/schema#",
        type: "object",
      },
    },
    {
      name: "a schema Ajv cannot compile",
      schema: { type: "object", properties: { a: { type: "nonsense" } } },
    },
    {
      name: "an asynchronous schema",
      schema: {
        $async: true,
        type: "object",
        properties: { year: { type: "integer" } },
        required: ["year"],
      },
    },
  ])(
    "$name: the tool is listed, its call reaches the server unchecked, and its item says so",
    async ({ schema }) => {
      const { model, nextCall } = scriptedModel();
      const { client, agentId } = await startHost(model);
      const remote = await fixture({
        tools: [listed("pick", "Picks.", schema)],
      });
      await client.request("mcpServer/add", {
        agentId,
        name: "notes",
        transport: httpServer(remote.url),
      });
      const { item, request } = await callTool(
        client,
        agentId,
        nextCall,
        "notes.pick",
        {},
      );
      expect(request).toContain("- notes.pick(");
      expect(item).toMatchObject({
        status: "completed",
        server: { name: "notes", unchecked: true },
      });
      expect(remote.seen.calls).toEqual(["pick"]);
    },
  );

  // Code review: Ajv checks by the dialect the schema names, and a field the input does not own,
  // such as one every object inherits, is no field of it.
  test.each([
    {
      name: "a 2019-09 schema's tuple, which fits",
      schema: {
        $schema: "https://json-schema.org/draft/2019-09/schema",
        type: "object",
        properties: {
          pair: {
            type: "array",
            items: [{ type: "string" }, { type: "integer" }],
          },
        },
      },
      input: { pair: ["a", 1] },
      result: "Kept: ",
    },
    {
      name: "a field every object inherits, which the input does not own",
      schema: { type: "object", required: ["toString"] },
      input: {},
      result:
        "<outside_content source=\"notes.pick\">\n- toString: must have required property 'toString'\n</outside_content>\nThe input does not fit the tool's input schema, so nothing ran: each field that failed is in the output, and describe_tool with the tool's ID gives the schema.",
    },
  ])(
    "$name: the call is answered at the MCP boundary as Ajv's check of that dialect says",
    async ({ schema, input, result }) => {
      const { model, nextCall } = scriptedModel();
      const { client, agentId } = await startHost(model);
      const remote = await fixture({
        tools: [listed("pick", "Picks.", schema)],
      });
      await client.request("mcpServer/add", {
        agentId,
        name: "notes",
        transport: httpServer(remote.url),
      });
      const { turnId } = await send(client, agentId, "Go");
      const first = await nextCall();
      connector(first, "notes.pick", input);
      first.finish("tool-calls");
      const second = await nextCall();
      second.finish();
      await client.endedTurn(turnId);
      const ran = result.startsWith("Kept");
      expect(resultsOf(second)).toEqual([
        ran
          ? `<outside_content source="notes.pick">\n${result}\n</outside_content>`
          : result,
      ]);
      expect(remote.seen.calls).toEqual(ran ? ["pick"] : []);
    },
  );

  // Code review: the call as the model made it is kept for replay, so it counts against what a
  // turn keeps; past that the turn stops, and nothing of it is stored.
  test.each([
    {
      name: "an oversized field beside id and input",
      made: {
        id: "notes.echo",
        input: { text: "x" },
        pad: "y".repeat(2_000_001),
      },
    },
    { name: "an envelope that is no object", made: "z".repeat(2_000_001) },
  ])(
    "a call with $name counts against the turn, which stops before keeping it",
    async ({ made }) => {
      const { model, nextCall } = scriptedModel();
      const { client, agentId } = await startHost(model);
      const remote = await fixture({});
      await client.request("mcpServer/add", {
        agentId,
        name: "notes",
        transport: httpServer(remote.url),
      });
      const { turnId } = await send(client, agentId, "Go");
      const first = await nextCall();
      first.toolCall("call_tool", made as Record<string, unknown>);
      first.finish("tool-calls");
      const turn = await client.endedTurn(turnId);
      expect(turn.items.filter((item) => item.type === "toolCall")).toEqual([]);
      expect(remote.seen.calls).toEqual([]);
      const next = await send(client, agentId, "Again");
      const call = await nextCall();
      call.finish();
      await client.endedTurn(next.turnId);
      expect(JSON.stringify(call.prompt).length).toBeLessThan(100_000);
    },
  );

  // Code review: the list's text can stay the same while a tool of a server it shows as one line
  // changes; the catalogue's fingerprint tells, and the notice names that server's selector.
  test("a changed tool of a server the list shows as one line is told, with its selector", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const many = (description: string) =>
      Array.from({ length: 120 }, (_, index) =>
        listed(
          `report_${String(index).padStart(3, "0")}`,
          `${description} ${"x".repeat(80)}`,
        ),
      );
    const remote = await fixture({ tools: many("Builds a report.") });
    const { server } = await client.request("mcpServer/add", {
      agentId,
      name: "big",
      transport: httpServer(remote.url),
    });
    const { turnId } = await send(client, agentId, "Go");
    const first = await nextCall();
    first.finish();
    await client.endedTurn(turnId);
    // Relisted with one description changed: the list's one line for the server is the same.
    remote.setTools(many("Builds a report, now in euro."));
    await client.request("mcpServer/remove", { serverId: server.id });
    await client.request("mcpServer/add", {
      agentId,
      name: "big",
      transport: httpServer(remote.url),
    });
    const next = await send(client, agentId, "Again");
    const second = await nextCall();
    second.finish();
    await client.endedTurn(next.turnId);
    expect(notices(second)).toEqual([
      `${NOTICE}<outside_content source="connectors">\n- big.*: 120 tools\n</outside_content>\nThe tools of these connectors, which the list shows by their selector, changed too; describe_tool with a selector lists them:\n<outside_content source="connectors">\nbig.*\n</outside_content>`,
    ]);
  });

  // Code review: a refusal goes through the step allowance like any output: it names the fields,
  // and the schema, here larger than the allowance of 100,000 characters, is describe_tool's.
  test("a refusal against a schema larger than the step allowance names only the fields, and describe_tool's schema is a pointer", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const codes = Array.from(
      { length: 5_000 },
      (_, index) => `code-${index}-${"x".repeat(20)}`,
    );
    const remote = await fixture({
      tools: [
        listed("tag", "Tags.", {
          type: "object",
          properties: { code: { enum: codes } },
          required: ["code"],
        }),
      ],
    });
    await client.request("mcpServer/add", {
      agentId,
      name: "notes",
      transport: httpServer(remote.url),
    });
    const { turnId } = await send(client, agentId, "Go");
    const first = await nextCall();
    connector(first, "notes.tag", { code: "nope" });
    first.toolCall("describe_tool", { id: "notes.tag" });
    first.finish("tool-calls");
    const second = await nextCall();
    second.finish();
    await client.endedTurn(turnId);
    const [refusal, schema] = resultsOf(second);
    expect(refusal).toBe(
      `<outside_content source="notes.tag">\n- code: must be equal to one of the allowed values\n</outside_content>\nThe input does not fit the tool's input schema, so nothing ran: each field that failed is in the output, and describe_tool with the tool's ID gives the schema.`,
    );
    // Past what an item keeps whole, it is saved as a file and sent as its preview.
    expect(schema).toMatch(
      /\nThat is a preview: the whole output has \d{6} characters and is saved at \/workspace\/outputs\/\S+\.$/,
    );
    expect(schema?.length).toBeLessThan(40_000);
  });

  test("a mistyped selector suggests only nearby usable connectors and a known one with no usable tools is refused", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const remote = await fixture({ tools: [listed("go", "Starts a job.")] });
    const add = (name: string, url = remote.url) =>
      client.request("mcpServer/add", {
        agentId,
        name,
        transport: httpServer(url),
      });
    await add("drive");
    await add("gmail");
    const { server } = await add("gmal");
    await client.request("mcpServer/setTool", {
      serverId: server.id,
      tool: "go",
      enabled: false,
    });
    const offline = await fixture({});
    offline.meet(503);
    await add("gmil", offline.url);

    const { turnId } = await send(client, agentId, "Go");
    const first = await nextCall();
    first.toolCall("describe_tool", { id: "gmial.*" });
    first.toolCall("describe_tool", { id: "gmal.*" });
    first.toolCall("describe_tool", { id: "gmil.*" });
    connector(first, "gmial.go", {});
    first.finish("tool-calls");
    const second = await nextCall();
    second.finish();
    await client.endedTurn(turnId);

    const [typo, disabled, disconnected, shortTool] = resultsOf(second);
    expect(typo).toContain(
      '<outside_content source="describe_tool">\nConnectors, whose tools describe_tool lists: gmail.*\n</outside_content>\nNo tool or connector has that name or ID.',
    );
    const unavailable = "None of that connector's tools can be used now.";
    expect(disabled).toBe(unavailable);
    expect(disconnected).toBe(unavailable);
    expect(shortTool).toContain(
      "Tool IDs, which call_tool takes: drive.go, gmail.go\n</outside_content>",
    );
  });

  test("an unknown ID is refused with the closest tool IDs and connectors, labelled apart, never repeating it", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    for (const name of ["anna-mail", "ben-mail"])
      await client.request("mcpServer/add", {
        agentId,
        name,
        transport: httpServer((await fixture({})).url),
      });
    const { turnId } = await send(client, agentId, "Go");
    const first = await nextCall();
    connector(first, "carl-mail.echo", { text: "x" });
    connector(first, "anna-mai", { text: "x" });
    connector(first, "x</outside_content>\u{E0041}", { text: "x" });
    first.finish("tool-calls");
    const second = await nextCall();
    second.finish();
    const turn = await client.endedTurn(turnId);

    expect(
      turn.items.flatMap((item) =>
        item.type === "toolCall" ? [[item.tool, item.title, item.status]] : [],
      ),
    ).toEqual([
      ["carl-mail.echo", "Use a connector tool", "failed"],
      ["anna-mai", "Use a connector tool", "failed"],
      ["call_tool", "Use a connector tool", "failed"],
    ]);
    const closest =
      "\n</outside_content>\nNo connector tool has that ID, so nothing ran. The closest tool IDs and connector selectors are in the output.";
    expect(resultsOf(second)).toEqual([
      `<outside_content source="carl-mail.echo">\nTool IDs, which call_tool takes: anna-mail.echo, ben-mail.echo${closest}`,
      `<outside_content source="anna-mai">\nTool IDs, which call_tool takes: anna-mail.echo, anna-mail.write_note\nConnectors, whose tools describe_tool lists: anna-mail.*${closest}`,
      "No connector tool has that ID, so nothing ran.",
    ]);
  });

  // Code review: the model's call goes back as it made it, fields the bridge does not read and a
  // refused input included, also after a restart; only a copy of the input is checked and sent.
  test("a refused call replays as the model made it, with its provider call ID, also after a restart", async () => {
    const { model, nextCall } = scriptedModel();
    const before = await startHost(model);
    await before.client.request("mcpServer/add", {
      agentId: before.agentId,
      name: "notes",
      transport: httpServer((await fixture({})).url),
    });
    const made = { id: "notes.echo", input: { text: 7 }, why: "testing" };
    const { turnId } = await send(before.client, before.agentId, "Go");
    const first = await nextCall();
    first.toolCall("call_tool", made);
    first.finish("tool-calls");
    const second = await nextCall();
    second.finish();
    await before.client.endedTurn(turnId);
    await before.stop();

    const { client, agentId } = await startHost(model);
    const next = await send(client, agentId, "Again");
    const third = await nextCall();
    third.finish();
    await client.endedTurn(next.turnId);
    for (const call of [second, third]) {
      const assistant = call.prompt.find((m) => m.role === "assistant");
      expect(
        Array.isArray(assistant?.content) &&
          assistant.content.find((part) => part.type === "tool-call"),
      ).toMatchObject({
        toolCallId: "call_0",
        toolName: "call_tool",
        input: made,
      });
      expect(
        call.prompt.find((m) => m.role === "tool")?.content[0],
      ).toMatchObject({
        toolCallId: "call_0",
        toolName: "call_tool",
      });
    }
  });

  // Code review: an ID is the connection's name and the tool's name as the server gave it, odd
  // characters included, so a relisting in another order, or without one of two alike names, never
  // sends a frozen ID to another action.
  test("an ID is the tool's own name, odd characters included, and reaches the same tool however the server orders or trims its list", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const tool = (name: string) => listed(name, "Exports.", { type: "object" });
    const odd = "fixture.export csv";
    const calledBy = async (
      tools: ReturnType<typeof tool>[],
      ids: string[],
    ) => {
      const remote = await fixture({ tools });
      const { server } = await client.request("mcpServer/add", {
        agentId,
        name: "fixture",
        transport: httpServer(remote.url),
      });
      const { turnId } = await send(client, agentId, "Go");
      const first = await nextCall();
      for (const id of ids) connector(first, id, {});
      first.finish("tool-calls");
      const second = await nextCall();
      second.finish();
      await client.endedTurn(turnId);
      await client.request("mcpServer/remove", { serverId: server.id });
      return remote.seen.calls;
    };
    expect(
      await calledBy(
        [tool("export csv"), tool("export_csv")],
        ["fixture.export_csv", odd],
      ),
    ).toEqual(["export_csv", "export csv"]);
    expect(
      await calledBy(
        [tool("export_csv"), tool("export csv")],
        ["fixture.export_csv", odd],
      ),
    ).toEqual(["export_csv", "export csv"]);
    expect(
      await calledBy([tool("export csv")], ["fixture.export_csv", odd]),
    ).toEqual(["export csv"]);
  });

  // Code review: a call checked against the stored listing may wait for a reconnection that lists
  // the tools again; it goes only if its tool is still listed with the schema it was checked against.
  test("a call waiting for a reconnection is not sent when the new listing drops its tool or changes its schema, and is when it only reorders the schema's members", async () => {
    const time = manualClock();
    const text = { type: "object", properties: { text: { type: "string" } } };
    const remote = await fixture({
      tools: [
        listed("echo", "Says the text back."),
        listed("pick", "Picks.", text),
        listed("write_note", "Keeps a note.", text),
      ],
    });
    const before = await startHost(scriptedModel().model, time);
    await before.client.request("mcpServer/add", {
      agentId: before.agentId,
      name: "fixture",
      transport: httpServer(remote.url),
    });
    await before.stop();
    remote.stallListing();
    remote.setTools([
      // The same schema with its members in another order.
      listed("echo", "Says the text back.", {
        required: ["text"],
        properties: { text: { type: "string" } },
        type: "object",
      }),
      listed("pick", "Picks.", {
        type: "object",
        properties: { text: { type: "string" }, loud: { type: "boolean" } },
        required: ["text", "loud"],
      }),
    ]);

    const { model, nextCall } = scriptedModel();
    const after = await startHost(model, time);
    const { turnId } = await send(after.client, after.agentId, "Go");
    const first = await nextCall();
    connector(first, "fixture.echo", { text: "x" });
    connector(first, "fixture.pick", { text: "x" });
    connector(first, "fixture.write_note", { text: "x" });
    first.finish("tool-calls");
    await poll(() => remote.seen.stalledListings > 0);
    remote.answerListings();
    const next = await nextCall();
    next.finish();
    const turn = await after.client.endedTurn(turnId);
    expect(
      turn.items.flatMap((item) =>
        item.type === "toolCall" ? [item.error] : [],
      ),
    ).toEqual([
      null,
      "The server changed this tool's input since the call was checked.",
      "The server no longer lists this tool.",
    ]);
    expect(remote.seen.calls).toEqual(["echo"]);
  });

  // A change arrives in the conversation, in the user's role, as the whole list now, so no system
  // message changes on any route, Google's included, and the tools stay as they were; access is
  // read live, so a removed server refuses.
  test("a server connected mid-chat is told in the conversation from the next turn and used, the chat's prefix and tools as they were; once removed, it is told so and refused", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const { turnId } = await send(client, agentId, "Hi");
    const first = await nextCall();
    first.text("Hi.");
    first.finish();
    await client.endedTurn(turnId);

    const remote = await fixture({});
    const { server } = await client.request("mcpServer/add", {
      agentId,
      name: "notes",
      transport: httpServer(remote.url),
    });
    const used = await send(client, agentId, "Echo it");
    const second = await nextCall();
    expect(prefixOf(second)).toEqual(prefixOf(first));
    expect(second.definitions).toEqual(first.definitions);
    const told = `${NOTICE}<outside_content source="connectors">\n- notes.echo(text: string, style?: {"title":"plain"}, examples?: string): Says the text back.\n- notes.write_note(note: string): Keeps a note; needs the write scope under OAuth.\n</outside_content>`;
    expect(notices(second)).toEqual([told]);
    connector(second, "notes.echo", { text: "hi" });
    second.finish("tool-calls");
    const third = await nextCall();
    expect(resultsOf(third)).toEqual([
      '<outside_content source="notes.echo">\nhi\n</outside_content>',
    ]);
    third.finish();
    await client.endedTurn(used.turnId);

    // Told once, in the turn it reached: later turns repeat that notice where it was.
    await client.request("mcpServer/remove", { serverId: server.id });
    const gone = await send(client, agentId, "Again");
    const fourth = await nextCall();
    expect(prefixOf(fourth)).toEqual(prefixOf(first));
    expect(notices(fourth)).toEqual([
      told,
      "Runner notice, not a message from the user: your connectors changed. No connector tools are available.",
    ]);
    connector(fourth, "notes.echo", { text: "again" });
    fourth.finish("tool-calls");
    const fifth = await nextCall();
    expect(resultsOf(fifth)).toEqual([
      "No connector tool has that ID, so nothing ran.",
    ]);
    fifth.finish();
    await client.endedTurn(gone.turnId);
    expect(remote.seen.calls).toEqual(["echo"]);
  });

  // Code review: the list last shown is the latest notice, or the prefix in use, a summary's
  // included, so a tool switched off, on at a summary and off again is told, also after a restart.
  test("a tool switched off, on at a summary and off again is told each time against the list last shown, also after a restart", async () => {
    const { model, nextCall } = scriptedModel();
    // A small window, so a summary has something before its kept part to summarise.
    const models = [testModel("scripted", "Scripted", 37_910, 3_000)];
    const time = manualClock();
    const host = () => runners.startHost(model, { clock: time, models });
    const before = await host();
    const { server } = await before.client.request("mcpServer/add", {
      agentId: before.agentId,
      name: "notes",
      transport: httpServer((await fixture({})).url),
    });
    const switchTo = (client: Client, enabled: boolean) =>
      client.request("mcpServer/setTool", {
        serverId: server.id,
        tool: "write_note",
        enabled,
      });
    const turn = async (client: Client, agentId: string) => {
      const { turnId } = await send(client, agentId, "x".repeat(12_000));
      const call = await nextCall();
      call.text("Done.");
      call.finish();
      await client.endedTurn(turnId);
      return call;
    };
    await turn(before.client, before.agentId);
    await switchTo(before.client, false);
    const off = await turn(before.client, before.agentId);
    expect(notices(off).at(-1)).not.toContain("write_note");
    // The member compacts the chat while the tool is on: the summary's prefix lists it.
    await switchTo(before.client, true);
    const threadId =
      (await before.client.request("agent/list", {})).agents[0]?.chatId ?? "";
    const { turnId } = await before.client.request("thread/compact", {
      threadId,
    });
    const summary = await nextCall();
    // The ten headings a summary must have to be accepted.
    summary.text(
      [
        "Primary request and intent",
        "Key concepts",
        "Documents, files and data",
        "Errors and fixes",
        "Problem solving",
        "Unverified",
        "All user messages",
        "Pending tasks",
        "Current work",
        "Next step",
      ]
        .map((heading, index) => `## ${index + 1}. ${heading}\n- (none)`)
        .join("\n\n"),
    );
    summary.finish();
    await before.client.endedTurn(turnId);
    await switchTo(before.client, false);
    await before.client.close();
    await before.runner.close();

    const { client, agentId } = await host();
    const after = await turn(client, agentId);
    expect(String(prefixOf(after)[1]?.content)).toContain("notes.write_note(");
    expect(notices(after)).toHaveLength(1);
    expect(notices(after)[0]).not.toContain("write_note");
    const unchanged = await turn(client, agentId);
    expect(notices(unchanged)).toEqual(notices(after));
  });
});

// A call still running after 2 minutes goes on in the background, its request kept open; its
// limits, its stops and its losses.
describe("calls in the background", () => {
  /** A host with a remote server that holds every call open until the test answers it. */
  async function heldRemote({
    options = {},
    time = manualClock(),
    computers,
  }: {
    options?: Parameters<typeof startMcpServer>[0];
    time?: ReturnType<typeof manualClock>;
    computers?: Computers;
  } = {}) {
    const { model, nextCall } = scriptedModel();
    const host = await startHost(model, time, computers);
    const remote = await fixture({ holdCalls: true, ...options });
    await host.client.request("mcpServer/add", {
      agentId: host.agentId,
      name: "fixture",
      transport: httpServer(remote.url),
    });
    return { ...host, nextCall, remote };
  }

  /** A host with a local program that holds every call open until the test writes `answer`. */
  async function heldLocal() {
    const { model, nextCall } = scriptedModel();
    const host = await startHost(model);
    const workspace = join(home, "computers", host.agentId, "workspace");
    writeFileSync(
      join(workspace, "server.cjs"),
      readFileSync(
        join(import.meta.dirname, "fixtures", "mcp-stdio-server.cjs"),
      ),
    );
    await host.client.request("mcpServer/add", {
      agentId: host.agentId,
      name: "local",
      transport: {
        type: "stdio",
        command: "node",
        args: ["server.cjs", "--slow"],
        env: {},
      },
    });
    return { ...host, nextCall, workspace };
  }

  /**
   * Starts a turn whose model calls `tool` `count` times, and moves the calls to the background:
   * the turn runs them one at a time, and once `held` says the server holds the next, 2 minutes
   * pass, in the chat or in a thread on its turn `parentTurnId`. Returns the turn, its next model
   * call, which reads the moves, and the tasks.
   */
  async function moved(
    host: {
      client: Client;
      agentId: string;
      advance: (ms: number) => void;
      nextCall: ReturnType<typeof scriptedModel>["nextCall"];
    },
    tool: string,
    input: Record<string, unknown>,
    held: () => number,
    count = 1,
    parentTurnId?: string,
  ) {
    const { threadId, turnId } =
      parentTurnId === undefined
        ? await send(host.client, host.agentId, "Go")
        : await sendInThread(host.client, host.agentId, parentTurnId, "Go");
    const first = await host.nextCall();
    for (let call = 0; call < count; call++) connector(first, tool, input);
    first.finish("tool-calls");
    for (let call = 1; call <= count; call++) {
      await poll(() => held() === call);
      host.advance(120_000);
    }
    const next = await host.nextCall();
    const tasks = await host.client.until(() => {
      const started = tasksOf(host.client, threadId);
      return started.length === count ? started : undefined;
    });
    return { threadId, turnId, next, tasks };
  }

  test("at 2 minutes a remote call goes on in the background and the turn goes on; its result reaches the running turn's next model call", async () => {
    const host = await heldRemote();
    const { client, agentId, nextCall, remote } = host;
    const { threadId, turnId } = await send(client, agentId, "Export it.");
    const first = await nextCall();
    connector(first, "fixture.echo", { text: "x" });
    first.finish("tool-calls");
    await poll(() => remote.heldCalls().length === 1);
    host.advance(119_999);
    const early = await client.request("thread/subscribe", {
      threadId,
      afterSeq: null,
    });
    expect(early.snapshot?.live).toEqual([]);
    expect(early.snapshot?.thread.runningTasks).toBe(0);
    host.advance(1);
    const second = await nextCall();
    const started = await task(client, threadId);
    expect(started).toMatchObject({
      kind: "serverCall",
      title: "Use fixture.echo",
      log: null,
      status: "running",
    });
    // What the agent gets back at once: the ID and that it will be told.
    expect(sentText(second)).toContain(
      `The call was still running after 2 minutes, so it goes on in the background as task ${started.id}, and your turn goes on. The runner tells you what happened to the call when it ends; stop_task ends the wait for it.`,
    );

    remote.answerCalls("12 invoices exported");
    await task(client, threadId, ({ status }) => status === "completed");
    second.toolCall("read_file", { path: "missing.txt" });
    second.finish("tool-calls");
    const third = await nextCall();
    expect(sentText(third)).toContain(
      `${notice}${started.id}, \\"Use fixture.echo\\", finished after 2 minutes. Its result:\\n<outside_content source=\\"MCP server fixture\\">\\n12 invoices exported\\n</outside_content>`,
    );
    third.text("Exported.");
    third.finish();
    const turn = await client.endedTurn(turnId);
    expect(turn.items.find((item) => item.type === "toolCall")).toMatchObject({
      tool: "fixture.echo",
      status: "completed",
      result: "Moved to the background",
    });
  });

  test("a local program's moved call outlives the turn's Stop and wakes the idle agent with its result", async () => {
    const host = await heldLocal();
    const { client, nextCall, workspace } = host;
    const { threadId, turnId, next, tasks } = await moved(
      host,
      "local.read_env",
      { name: "EXPORT" },
      () => (existsSync(join(workspace, "called")) ? 1 : 0),
    );
    const [started] = tasks;
    expect(started).toMatchObject({
      kind: "serverCall",
      title: "Use local.read_env",
      status: "running",
    });
    expect(sentText(next)).toContain(
      `goes on in the background as task ${started?.id}`,
    );
    // Stop ends the turn and leaves the call running.
    await client.request("turn/interrupt", { threadId, turnId });
    await client.turnCompleted(turnId);
    expect((await task(client, threadId)).status).toBe("running");

    writeFileSync(join(workspace, "answer"), "exported");
    const wake = await client.otherTurn(threadId, [turnId]);
    const call = await nextCall();
    expect(sentText(call)).toContain(
      `${notice}${started?.id}, \\"Use local.read_env\\", finished after 2 minutes. Its result:\\n<outside_content source=\\"MCP server local\\">\\nexported\\n</outside_content>`,
    );
    call.text("The export is done.");
    call.finish();
    const woken = await client.endedTurn(wake);
    expect(woken.items.some((item) => item.type === "userMessage")).toBe(false);
  });

  // Only MCP's own progress for the call's token counts as the call still working.
  test("progress for a remote call sets its idle limit of 5 minutes again; without either, it is stopped and the server is told to cancel it", async () => {
    const host = await heldRemote();
    const { client, nextCall, remote, pending } = host;
    const { threadId, turnId, next, tasks } = await moved(
      host,
      "fixture.echo",
      { text: "x" },
      () => remote.heldCalls().length,
    );
    const [requestId] = remote.heldCalls();
    next.text("It runs.");
    next.finish();
    await client.turnCompleted(turnId);

    host.advance(120_000);
    remote.progressCalls();
    await poll(() => pending().includes(300_000));
    host.advance(299_999);
    expect((await task(client, threadId)).status).toBe("running");
    host.advance(1);
    const stopped = await task(
      client,
      threadId,
      ({ status }) => status !== "running",
    );
    expect(stopped).toMatchObject({
      status: "stopped",
      stoppedBy: "idle_limit",
    });
    await poll(() => remote.seen.cancelled.length > 0);
    expect(remote.seen.cancelled).toEqual([requestId]);

    await client.otherTurn(threadId, [turnId]);
    const call = await nextCall();
    expect(sentText(call)).toContain(
      `${notice}${tasks[0]?.id}, \\"Use fixture.echo\\", was stopped at its idle limit after 9 minutes, because the server sent no answer or progress for too long. ${cancelled}`,
    );
    call.text("It stopped.");
    call.finish();
  });

  test("a local program's call has an idle limit of 30 minutes", async () => {
    const host = await heldLocal();
    const { client, nextCall, workspace } = host;
    const { threadId, turnId, next } = await moved(
      host,
      "local.read_env",
      { name: "EXPORT" },
      () => (existsSync(join(workspace, "called")) ? 1 : 0),
    );
    const requestId = readFileSync(join(workspace, "called"), "utf8").trim();
    next.text("It runs.");
    next.finish();
    await client.turnCompleted(turnId);
    host.advance(30 * 60_000 - 120_000 - 1);
    expect((await task(client, threadId)).status).toBe("running");
    host.advance(1);
    expect(
      await task(client, threadId, ({ status }) => status !== "running"),
    ).toMatchObject({ status: "stopped", stoppedBy: "idle_limit" });
    await poll(() => existsSync(join(workspace, "cancelled")));
    expect(readFileSync(join(workspace, "cancelled"), "utf8")).toBe(
      `${requestId}\n`,
    );
    await client.otherTurn(threadId, [turnId]);
    const call = await nextCall();
    call.text("It stopped.");
    call.finish();
  });

  test("a call that keeps reporting progress is stopped at 2 hours, its total limit", async () => {
    const host = await heldLocal();
    const { client, nextCall, workspace, pending } = host;
    const { threadId, turnId, next, tasks } = await moved(
      host,
      "local.read_env",
      { name: "EXPORT" },
      () => (existsSync(join(workspace, "called")) ? 1 : 0),
    );
    next.text("It runs.");
    next.finish();
    await client.turnCompleted(turnId);
    /** Moves the clock on, within the idle limit, and has the program report progress. */
    const progressAfter = async (minutes: number) => {
      host.advance(minutes * 60_000);
      writeFileSync(join(workspace, "progress"), "");
      await poll(() => pending().includes(30 * 60_000));
    };
    await progressAfter(27); // 29 minutes from its start
    await progressAfter(29); // 58
    await progressAfter(29); // 87
    await progressAfter(29); // 116
    host.advance(4 * 60_000 - 1);
    expect((await task(client, threadId)).status).toBe("running");
    host.advance(1);
    expect(
      await task(client, threadId, ({ status }) => status !== "running"),
    ).toMatchObject({ status: "stopped", stoppedBy: "time_limit" });
    await client.otherTurn(threadId, [turnId]);
    const call = await nextCall();
    expect(sentText(call)).toContain(
      `${notice}${tasks[0]?.id}, \\"Use local.read_env\\", was stopped at its time limit after 120 minutes. ${cancelled}`,
    );
    call.text("It stopped.");
    call.finish();
  });

  test("stop_task cancels a moved call and returns how it ended, and no notice follows", async () => {
    const host = await heldRemote();
    const { client, nextCall, remote } = host;
    const { threadId, turnId, next, tasks } = await moved(
      host,
      "fixture.echo",
      { text: "x" },
      () => remote.heldCalls().length,
    );
    const [requestId] = remote.heldCalls();
    const id = tasks[0]?.id ?? "";
    next.toolCall("stop_task", { id });
    next.finish("tool-calls");
    const third = await nextCall();
    expect(sentText(third)).toContain(
      `Task ${id}, \\"Use fixture.echo\\", was stopped by you after 2 minutes. ${cancelled}`,
    );
    // No notice either, which the running turn would claim here.
    expect(sentText(third)).not.toContain(`${notice}${id}`);
    await poll(() => remote.seen.cancelled.length > 0);
    expect(remote.seen.cancelled).toEqual([requestId]);
    third.text("Stopped.");
    third.finish();
    await client.turnCompleted(turnId);
    expect(await task(client, threadId)).toMatchObject({
      status: "stopped",
      stoppedBy: "agent",
    });
    // The agent knows already, so nothing wakes it.
    const { snapshot } = await client.request("thread/subscribe", {
      threadId,
      afterSeq: null,
    });
    expect(snapshot?.turns.map(({ id }) => id)).toEqual([turnId]);
  });

  test("the member's stop and Stop all cancel moved calls, and the agent hears of each", async () => {
    const host = await heldRemote();
    const { client, nextCall, remote } = host;
    const { threadId, turnId, next, tasks } = await moved(
      host,
      "fixture.echo",
      { text: "x" },
      () => remote.heldCalls().length,
      2,
    );
    const [first, second] = tasks;
    next.text("Both run.");
    next.finish();
    await client.turnCompleted(turnId);
    const requestIds = remote.heldCalls();

    await client.request("task/stop", { threadId, taskId: first?.id ?? "" });
    expect(
      await task(client, threadId, ({ id }) => id === first?.id),
    ).toMatchObject({
      status: "stopped",
      stoppedBy: "user",
    });
    const wake = await client.otherTurn(threadId, [turnId]);
    const woken = await nextCall();
    expect(sentText(woken)).toContain(
      `${notice}${first?.id}, \\"Use fixture.echo\\", was stopped by the user after 4 minutes. ${cancelled}`,
    );
    woken.text("Noted.");
    woken.finish();
    await client.turnCompleted(wake);

    await client.request("task/stopAll", { threadId });
    expect(
      await task(client, threadId, ({ id }) => id === second?.id),
    ).toMatchObject({
      status: "stopped",
      stoppedBy: "user",
    });
    await poll(() => remote.seen.cancelled.length === 2);
    expect(remote.seen.cancelled.toSorted()).toEqual(requestIds.toSorted());
    await client.otherTurn(threadId, [turnId, wake]);
    const last = await nextCall();
    expect(sentText(last)).toContain(`${notice}${second?.id}`);
    last.text("Noted.");
    last.finish();
  });

  // Commands and moved calls share the cap of 20, and a call reaching its 2 minutes at the cap
  // stays the call it is, as a command does at its move point.
  test("a call that reaches 2 minutes while the chat runs 20 tasks stays in the foreground until it ends", async () => {
    const host = await heldRemote();
    const { client, agentId, nextCall, remote } = host;
    const { threadId, turnId } = await send(client, agentId, "Go");
    const first = await nextCall();
    for (let command = 0; command < 20; command++)
      first.toolCall("shell", {
        command: "while [ ! -e go ]; do sleep 0.02; done",
        description: "Wait",
        run_in_background: true,
      });
    connector(first, "fixture.echo", { text: "x" });
    first.finish("tool-calls");
    await poll(() => remote.heldCalls().length === 1);
    host.advance(120_000);
    remote.answerCalls("all done");
    const second = await nextCall();
    const results = second.prompt.findLast(({ role }) => role === "tool");
    const answer = JSON.stringify(
      results?.role === "tool" ? results.content.at(-1) : undefined,
    );
    expect(answer).toContain("all done");
    expect(answer).not.toContain("goes on in the background");
    expect(tasksOf(client, threadId).map(({ kind }) => kind)).toEqual(
      Array(20).fill("command"),
    );

    // The commands end, and their notices reach the turn's next step.
    writeFileSync(join(home, "computers", agentId, "workspace", "go"), "");
    await client.until(() =>
      tasksOf(client, threadId).every(({ status }) => status === "completed")
        ? true
        : undefined,
    );
    second.toolCall("read_file", { path: "missing.txt" });
    second.finish("tool-calls");
    const third = await nextCall();
    third.text("Done.");
    third.finish();
    await client.turnCompleted(turnId);
  });

  test("a call whose connection closes is lost, and its notice says its outcome is unknown", async () => {
    const host = await heldLocal();
    const { client, nextCall, workspace } = host;
    const { threadId, turnId, next, tasks } = await moved(
      host,
      "local.read_env",
      { name: "EXPORT" },
      () => (existsSync(join(workspace, "called")) ? 1 : 0),
    );
    next.text("It runs.");
    next.finish();
    await client.turnCompleted(turnId);
    process.kill(
      Number(readFileSync(join(workspace, "mcp-server.pid"), "utf8")),
    );
    expect(
      await task(client, threadId, ({ status }) => status !== "running"),
    ).toMatchObject({ status: "lost", stoppedBy: null });
    await client.otherTurn(threadId, [turnId]);
    const call = await nextCall();
    expect(sentText(call)).toContain(
      `${notice}${tasks[0]?.id}, \\"Use local.read_env\\", was still waiting for the server's answer when the connection to the server closed, 2 minutes after it started. Whether the server did the call is unknown, and calling it again may repeat its effects.`,
    );
    call.text("It was lost.");
    call.finish();
  });

  test("a restart loses a moved call, and its notice says its outcome is unknown", async () => {
    const time = manualClock();
    const before = await heldRemote({ time });
    const { threadId, turnId, next, tasks } = await moved(
      before,
      "fixture.echo",
      { text: "x" },
      () => before.remote.heldCalls().length,
    );
    next.text("It runs.");
    next.finish();
    await before.client.turnCompleted(turnId);
    await before.stop();

    const { model, nextCall } = scriptedModel();
    const after = await startHost(model, time);
    const call = await nextCall();
    const { snapshot } = await after.client.request("thread/subscribe", {
      threadId,
      afterSeq: null,
    });
    expect(
      snapshot?.turns[0]?.items.find(({ type }) => type === "task"),
    ).toMatchObject({ status: "lost" });
    expect(sentText(call)).toContain(
      `${notice}${tasks[0]?.id}, \\"Use fixture.echo\\", was still waiting for the server's answer when the runner restarted, 2 minutes after it started. Whether the server did the call is unknown, and calling it again may repeat its effects.`,
    );
    call.text("It was lost.");
    call.finish();
  });

  // The rule for a tool's long output, its retention cap included.
  test("a result past what the runner keeps reaches the agent as a preview, what it keeps of it saved as a file", async () => {
    const host = await heldRemote();
    const { client, agentId, nextCall, remote } = host;
    const { threadId, turnId, next, tasks } = await moved(
      host,
      "fixture.echo",
      { text: "x" },
      () => remote.heldCalls().length,
    );
    next.text("It runs.");
    next.finish();
    await client.turnCompleted(turnId);
    const id = tasks[0]?.id ?? "";
    const head = "a".repeat(1_500_000);
    const tail = "z".repeat(1_500_000);
    remote.answerCalls(`${head}${"m".repeat(100)}${tail}`);
    await client.otherTurn(threadId, [turnId]);
    const call = await nextCall();
    const kept = `${head}\n\n[… 100 characters left out …]\n\n${tail}`;
    expect(sentText(call)).toContain(
      `${notice}${id}, \\"Use fixture.echo\\", finished after 2 minutes. Its result:\\n<outside_content source=\\"MCP server fixture\\">\\n${"a".repeat(4_000)}\\n\\n[… ${kept.length - 8_000} characters left out …]\\n\\n${"z".repeat(4_000)}\\n</outside_content>\\nThat is a preview: the output as retained, ${kept.length} characters with part of its middle left out by a cap, is saved at /workspace/outputs/${id}.txt.`,
    );
    expect(
      readFileSync(
        join(home, "computers", agentId, `workspace/outputs/${id}.txt`),
        "utf8",
      ),
    ).toBe(kept);
    call.text("Saved.");
    call.finish();
  });

  test("a request that fails settles only its own call: the call beside it goes on and ends with its result", async () => {
    const host = await heldRemote();
    const { client, nextCall, remote } = host;
    const { threadId, next, tasks } = await moved(
      host,
      "fixture.echo",
      { text: "x" },
      () => remote.heldCalls().length,
    );
    remote.meet(503);
    connector(next, "fixture.echo", { text: "y" });
    next.finish("tool-calls");
    const third = await nextCall();
    // The runner's account alone: the server sent nothing to wrap.
    expect(sentText(third)).toContain(
      `"value":"The host was still waiting for the server's answer when its request failed with HTTP 503. Whether the server did the call is unknown, and calling it again may repeat its effects."`,
    );
    remote.meet("answer");
    remote.answerCalls("exported");
    expect(
      await task(client, threadId, ({ status }) => status !== "running"),
    ).toMatchObject({ id: tasks[0]?.id, status: "completed" });
    third.toolCall("read_file", { path: "missing.txt" });
    third.finish("tool-calls");
    const fourth = await nextCall();
    expect(sentText(fourth)).toContain(
      `${notice}${tasks[0]?.id}, \\"Use fixture.echo\\", finished after 2 minutes.`,
    );
    fourth.text("Done.");
    fourth.finish();
  });

  test("a stream that ends before its answer leaves its call lost, and the call beside it goes on", async () => {
    const host = await heldRemote();
    const { client, nextCall, remote } = host;
    const { threadId, turnId, next, tasks } = await moved(
      host,
      "fixture.echo",
      { text: "x" },
      () => remote.heldCalls().length,
      2,
    );
    const [first, second] = tasks;
    const [firstRequest] = remote.heldCalls();
    next.text("Both run.");
    next.finish();
    await client.turnCompleted(turnId);

    remote.dropCall(firstRequest ?? "");
    expect(
      await task(client, threadId, ({ id }) => id === first?.id),
    ).toMatchObject({ status: "running" });
    const lost = await task(
      client,
      threadId,
      ({ id, status }) => id === first?.id && status !== "running",
    );
    expect(lost.status).toBe("lost");
    const wake = await client.otherTurn(threadId, [turnId]);
    const woken = await nextCall();
    expect(sentText(woken)).toContain(
      `${notice}${first?.id}, \\"Use fixture.echo\\", was still waiting for the server's answer when the server's stream ended without it, 4 minutes after it started. Whether the server did the call is unknown, and calling it again may repeat its effects.`,
    );
    woken.text("Noted.");
    woken.finish();
    await client.turnCompleted(wake);

    remote.answerCalls("exported");
    expect(
      await task(
        client,
        threadId,
        ({ id, status }) => id === second?.id && status !== "running",
      ),
    ).toMatchObject({ status: "completed" });
    await client.otherTurn(threadId, [turnId, wake]);
    const last = await nextCall();
    last.text("Done.");
    last.finish();
  });

  // After a restart a turn offers a server's stored tools while it connects again, so a call can
  // wait for a connection whose tool listing never ends; the listing's bound ends the wait.
  test("a call waiting for its server's connection fails once the stalled tool listing passes 30 seconds", async () => {
    const time = manualClock();
    const remote = await fixture({});
    const before = await startHost(scriptedModel().model, time);
    await before.client.request("mcpServer/add", {
      agentId: before.agentId,
      name: "fixture",
      transport: httpServer(remote.url),
    });
    await before.stop();
    remote.stallListing();

    const { model, nextCall } = scriptedModel();
    const after = await startHost(model, time);
    const { turnId } = await send(after.client, after.agentId, "Go");
    const first = await nextCall();
    connector(first, "fixture.echo", { text: "x" });
    first.finish("tool-calls");
    await poll(
      () =>
        remote.seen.stalledListings > 0 &&
        after.pending().includes(30_000) &&
        after.pending().includes(120_000),
    );
    after.advance(30_000);
    const next = await nextCall();
    expect(sentText(next)).toContain("The server is not connected.");
    next.text("It is not connected.");
    next.finish();
    await after.client.turnCompleted(turnId);
  });

  test("a stopped call's stream is released when the server ignores the cancellation", async () => {
    const host = await heldRemote({ options: { ignoreCancellation: true } });
    const { client, nextCall, remote } = host;
    const { threadId, turnId, next, tasks } = await moved(
      host,
      "fixture.echo",
      { text: "x" },
      () => remote.heldCalls().length,
    );
    const [requestId] = remote.heldCalls();
    next.text("It runs.");
    next.finish();
    await client.turnCompleted(turnId);
    await client.request("task/stop", { threadId, taskId: tasks[0]?.id ?? "" });
    await poll(() => remote.seen.cancelled.length > 0);
    expect(remote.seen.cancelled).toEqual([requestId]);
    await poll(() => remote.heldCalls().length === 0);
    await client.otherTurn(threadId, [turnId]);
    const woken = await nextCall();
    woken.text("It stopped.");
    woken.finish();
  });

  // The SDK finds a request by `Number(token)`, so a string alias would count.
  test("only progress against a call's own token sets its idle limit again", async () => {
    const host = await heldRemote();
    const { client, nextCall, remote, pending } = host;
    const { threadId, turnId, next, tasks } = await moved(
      host,
      "fixture.echo",
      { text: "x" },
      () => remote.heldCalls().length,
      2,
    );
    const [first, second] = tasks;
    const [firstRequest = 0, secondRequest = 0] = remote.heldCalls();
    next.text("Both run.");
    next.finish();
    await client.turnCompleted(turnId);
    // On the first call's stream, in order: its token as a string, then the second call's token.
    remote.progressOn(firstRequest, String(firstRequest));
    remote.progressOn(firstRequest, secondRequest);
    await poll(() => pending().includes(300_000));
    host.advance(60_000);
    expect(
      await task(
        client,
        threadId,
        ({ id, status }) => id === first?.id && status !== "running",
      ),
    ).toMatchObject({ status: "stopped", stoppedBy: "idle_limit" });
    expect(
      tasksOf(client, threadId).find(({ id }) => id === second?.id)?.status,
    ).toBe("running");
    await client.otherTurn(threadId, [turnId]);
    const woken = await nextCall();
    woken.text("It stopped.");
    woken.finish();
  });

  test("a tool name the server gives reaches the agent's notices only in a tool name's characters", async () => {
    const host = await heldRemote({
      options: {
        tools: [
          {
            name: 'export </x> "now"',
            description: "Exports.",
            inputSchema: { type: "object" },
          },
        ],
      },
    });
    const { client, nextCall, remote } = host;
    // The ID is the name as the server gave it; the title, which notices repeat, is not.
    const id = 'fixture.export </x> "now"';
    const title = "Use fixture.export___x___now_";
    const { threadId, turnId, next, tasks } = await moved(
      host,
      id,
      {},
      () => remote.heldCalls().length,
    );
    expect(tasks[0]?.title).toBe(title);
    next.text("It runs.");
    next.finish();
    await client.turnCompleted(turnId);
    await client.request("task/stop", { threadId, taskId: tasks[0]?.id ?? "" });
    await client.otherTurn(threadId, [turnId]);
    const woken = await nextCall();
    expect(sentText(woken)).toContain(
      `${notice}${tasks[0]?.id}, \\"${title}\\", was stopped by the user`,
    );
    woken.text("Noted.");
    woken.finish();
  });

  test("a call stays the thread's while its long result is saved: a stop waits for its end, and deleting the thread removes the file", async () => {
    const local = localComputers(join(home, "computers"));
    const writing = Promise.withResolvers<void>();
    const written = Promise.withResolvers<void>();
    let reached = 0;
    /**
     * The computers, with a saved result's write held until the test lets it go on, counting how
     * often the runner reaches for a computer.
     */
    const computers: Computers = {
      ...local,
      forAgent: async (agentId) => {
        reached++;
        const computer = await local.forAgent(agentId);
        return {
          ...computer,
          writeFile: async (path, data) => {
            if (path.endsWith(".txt")) {
              writing.resolve();
              await written.promise;
            }
            return computer.writeFile(path, data);
          },
        };
      },
    };
    const host = await heldRemote({ computers });
    const { client, agentId, remote } = host;
    const hello = await send(client, agentId, "Hello");
    const greeting = await host.nextCall();
    greeting.text("Hi.");
    greeting.finish();
    await client.turnCompleted(hello.turnId);
    const { threadId, turnId, next, tasks } = await moved(
      host,
      "fixture.echo",
      { text: "x" },
      () => remote.heldCalls().length,
      1,
      hello.turnId,
    );
    next.text("It runs.");
    next.finish();
    await client.turnCompleted(turnId);
    const id = tasks[0]?.id ?? "";
    remote.answerCalls("x".repeat(40_000));
    await writing.promise;

    let stopped = false;
    const stopping = client
      .request("task/stop", { threadId, taskId: id })
      .then(() => {
        stopped = true;
      });
    // Two round trips: whatever the stop would answer at once has come by then.
    await client.request("runner/status", {});
    await client.request("runner/status", {});
    expect(stopped).toBe(false);

    const reachedBefore = reached;
    let deleted = false;
    const deleting = client.request("thread/delete", { threadId }).then(() => {
      deleted = true;
    });
    await client.request("runner/status", {});
    // The deletion has started, so the thread is gone for other requests; it waits for the call,
    // without answering and before it reaches the agent's computer to remove the thread's files.
    await expect(
      client.request("thread/subscribe", { threadId, afterSeq: null }),
    ).rejects.toMatchObject({ code: errorCodes.not_found });
    await client.request("runner/status", {});
    expect(deleted).toBe(false);
    expect(reached).toBe(reachedBefore);
    written.resolve();
    await Promise.all([stopping, deleting]);
    expect(
      existsSync(
        join(home, "computers", agentId, `workspace/outputs/${id}.txt`),
      ),
    ).toBe(false);
  });

  test("a 404 from a server without sessions settles only its own call", async () => {
    const host = await heldRemote();
    const { client, nextCall, remote } = host;
    const { threadId, next, tasks } = await moved(
      host,
      "fixture.echo",
      { text: "x" },
      () => remote.heldCalls().length,
    );
    remote.meet(404);
    connector(next, "fixture.echo", { text: "y" });
    next.finish("tool-calls");
    const third = await nextCall();
    expect(sentText(third)).toContain("its request failed with HTTP 404");
    remote.meet("answer");
    remote.answerCalls("exported");
    expect(
      await task(client, threadId, ({ status }) => status !== "running"),
    ).toMatchObject({ id: tasks[0]?.id, status: "completed" });
    third.toolCall("read_file", { path: "missing.txt" });
    third.finish("tool-calls");
    const fourth = await nextCall();
    fourth.text("Done.");
    fourth.finish();
  });

  // Before the 2026 revision the SDK takes a stream that ends after an event with an ID as a
  // lost stream and asks to resume it, unless the request's own abort says the call was stopped.
  test("a call stopped after an event with an ID is not resumed", async () => {
    const host = await heldRemote({ options: { resumable: true } });
    const { client, nextCall, remote, pending } = host;
    const { threadId, turnId, next, tasks } = await moved(
      host,
      "fixture.echo",
      { text: "x" },
      () => remote.heldCalls().length,
    );
    next.text("It runs.");
    next.finish();
    await client.turnCompleted(turnId);
    remote.progressCalls();
    await poll(() => pending().includes(300_000));
    await client.request("task/stop", { threadId, taskId: tasks[0]?.id ?? "" });
    await poll(() => remote.seen.cancelled.length > 0);
    // The agent wakes for the stop and makes another call, answered: a resumption asked for at
    // once would have come by its end.
    await client.otherTurn(threadId, [turnId]);
    const woken = await nextCall();
    connector(woken, "fixture.echo", { text: "y" });
    woken.finish("tool-calls");
    await poll(() => remote.heldCalls().length === 1);
    remote.answerCalls("again");
    const last = await nextCall();
    last.text("Done.");
    last.finish();
    expect(remote.seen.resumptions).toBe(0);
  });

  test("a call stopped before it was sent tells the agent the server did not do it", async () => {
    const { model, nextCall } = scriptedModel();
    const host = await startHost(model);
    const { client, agentId } = host;
    const remote = await fixture({
      auth: { type: "oauth", tokenLifetime: 3600 },
    });
    const { server } = await client.request("mcpServer/add", {
      agentId,
      name: "oauth",
      transport: httpServer(remote.url),
    });
    await signIn(client, server.id);
    // The token is due for a refresh, which the authorization server never answers.
    host.advance(3_600_000);
    remote.stallRefresh();
    const { threadId, turnId } = await send(client, agentId, "Go");
    const first = await nextCall();
    connector(first, "oauth.echo", { text: "x" });
    first.finish("tool-calls");
    await poll(
      () =>
        remote.seen.stalledRefreshes > 0 && host.pending().includes(120_000),
    );
    host.advance(120_000);
    const next = await nextCall();
    next.text("It runs.");
    next.finish();
    await client.turnCompleted(turnId);
    const [started] = tasksOf(client, threadId);
    await client.request("task/stop", {
      threadId,
      taskId: started?.id ?? "",
    });
    await client.otherTurn(threadId, [turnId]);
    const woken = await nextCall();
    expect(sentText(woken)).toContain(
      `${notice}${started?.id}, \\"Use oauth.echo\\", was stopped by the user after 2 minutes. It was stopped before it was sent to the server, so the server did not do it.`,
    );
    woken.text("Noted.");
    woken.finish();
  });
});

/** The IDs of the first `count` answers on `socket`, in the order they arrive. */
function answerIds(
  socket: ReturnType<typeof createConnection>,
  count: number,
): Promise<number[]> {
  const ids: number[] = [];
  let buffered = "";
  return new Promise((resolve) => {
    socket.on("data", (chunk) => {
      buffered += chunk.toString();
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      for (const line of lines) {
        const message = JSON.parse(line);
        if ("id" in message) ids.push(message.id);
      }
      if (ids.length >= count) resolve(ids);
    });
  });
}

// A refused sign-in answers in the step it is read, as every method's refusal does, so requests
// sent together come back in the order sent; a sign-in that refused a step later answered after
// a request sent after it.
test("refused sign-ins sent together with another request are answered in the order sent", async () => {
  const { model } = scriptedModel();
  const { runner, client, agentId } = await runners.startHost(model);
  const transport = {
    type: "stdio" as const,
    command: "node",
    args: ["-e", ""],
    env: {},
  };
  const { server } = await client.request("mcpServer/add", {
    agentId,
    name: "local",
    transport,
  });
  const socket = createConnection(runner.socketPath);
  const answered = answerIds(socket, 3);
  const requests = [
    {
      id: 1,
      method: "mcpServer/signIn",
      params: { serverId: server.id, redirectUri: REDIRECT },
    },
    {
      id: 2,
      method: "mcpServer/signInCallback",
      params: { serverId: server.id, code: "code", state: "state", iss: null },
    },
    {
      id: 3,
      method: "mcpServer/add",
      params: { agentId, name: "local", transport },
    },
  ];
  socket.write(
    requests
      .map((request) => `${JSON.stringify({ jsonrpc: "2.0", ...request })}\n`)
      .join(""),
  );
  expect(await answered).toEqual([1, 2, 3]);
  socket.destroy();
});
