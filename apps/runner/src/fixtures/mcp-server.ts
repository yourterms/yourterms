// A remote MCP server for the tests, on a free loopback port, so they need no outside service. It
// speaks the MCP specification's 2025-11-25 transports: Streamable HTTP with JSON answers, or the
// older HTTP+SSE transport, and, when asked, guards its tools with OAuth as the authorization spec
// says (a 401 naming its protected resource metadata, authorization server metadata, dynamic
// client registration, PKCE with S256, `iss` on the redirect, refresh tokens that rotate, and a
// 403 `insufficient_scope` for a tool that needs more). Asked to, it sends a call's notifications
// before the answer, as a server busy with the call does, or holds every call open until the test
// answers it, sending progress for it meanwhile when told, and notes each cancellation it gets;
// told to, it ends a held call's stream without an answer, keeps a cancelled call's stream open as a
// server that ignores cancellation does, leaves tool listings unanswered, holds token refreshes
// until the test answers them, or refuses one call with a 401. A test can make its Streamable HTTP
// refuse with a 5xx or stop answering, as an unavailable server does. The authorization server
// shares the server's origin unless a test points elsewhere. Nothing here comes from the runner's own code.
import { createHash, randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

export type McpServerOptions = {
  /** How a client authenticates: not at all, with one fixed header, or with OAuth. */
  auth?:
    | { type: "none" }
    | { type: "header"; name: string; value: string }
    | {
        type: "oauth";
        /** Clients registered by hand, as a member's own: with a secret, they are confidential. */
        clients?: { id: string; secret?: string; redirectUri: string }[];
        /** Seconds an access token lasts. */
        tokenLifetime?: number;
        /** The OAuth error every refresh is refused with. */
        refreshError?: string;
        /** Serve no authorization server metadata, so a client falls back to the default addresses. */
        withoutServerMetadata?: boolean;
        /** Overrides for the metadata, such as an authorization server elsewhere. */
        resourceMetadata?: Record<string, unknown>;
        serverMetadata?: Record<string, unknown>;
      };
  /** Serve the HTTP+SSE transport only, refusing Streamable HTTP as such servers do. */
  sse?: boolean;
  /** With `sse`, end the event stream instead of answering the first call, as a server losing it does. */
  sseDropCall?: boolean;
  /** Answer each Streamable HTTP request as an event stream, as a server may, not as JSON. */
  eventStream?: boolean;
  /** With `eventStream`, send progress for the call's token, if it has one, and a log message before each call's answer. */
  notifyDuringCalls?: boolean;
  /** A header every request to this origin must carry, as a gateway in front of a server asks. */
  requiredHeader?: { name: string; value: string };
  /** The MCP endpoint's path, `/mcp` when absent; a server keyed by its address may put the key here. */
  path?: string;
  /** A query parameter every MCP request must carry, as a server keyed by its address asks. */
  requiredQuery?: { name: string; value: string };
  /** Answer every MCP request with a redirect to this URL. */
  redirectTo?: string;
  /** The content every tool call answers with, in place of the tool's text. */
  toolContent?: unknown[];
  /** Answers every call as a failed one, `isError` set. */
  toolError?: boolean;
  /**
   * Holds every tool call open as an event stream until the test answers it (`answerCalls`), as a
   * server busy with a long call does; a cancelled call ends without an answer.
   */
  holdCalls?: boolean;
  /** Notes a cancellation but keeps the call's stream open, as a server may (`holdCalls`). */
  ignoreCancellation?: boolean;
  /**
   * Gives each event on a held call an ID and asks a client that loses the stream to come back
   * at once (`retry: 0`), as a server that offers resumption does; it notes each GET that asks to
   * resume (`Last-Event-ID`).
   */
  resumable?: boolean;
  /** The tools the server lists, in place of `echo` and `write_note`; each answers as `write_note`. */
  tools?: {
    name: string;
    title?: string;
    annotations?: { title?: string };
    _meta?: Record<string, unknown>;
    description: string;
    inputSchema: object;
  }[];
  /** What `initialize` adds to its `serverInfo`, such as a `title` and `icons`. */
  serverInfo?: Record<string, unknown>;
  /**
   * Files it serves at their paths, such as an icon: each one's content type and bytes, or a
   * redirect. With `endless`, the bytes are sent and the body never ends, as a server streaming
   * forever does, under a declared `length` if given.
   */
  files?: Record<
    string,
    | { type: string; body: Buffer; endless?: { length?: number } }
    | { redirect: string }
  >;
};

const TOOLS = [
  {
    name: "echo",
    description: "Says the text back.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "The text to say back." },
        style: {
          const: { title: "plain" },
          $comment: "Only plain for now.",
        },
        // A property named like a keyword: its description is prose all the same.
        examples: { type: "string", description: "Texts said back before." },
      },
      required: ["text"],
    },
  },
  {
    name: "write_note",
    description: "Keeps a note; needs the write scope under OAuth.",
    inputSchema: {
      type: "object",
      properties: { note: { type: "string" } },
      required: ["note"],
    },
  },
];

export async function startMcpServer(options: McpServerOptions = {}) {
  const auth = options.auth ?? { type: "none" };
  const clients = new Map<
    string,
    { secret?: string; redirectUris: string[] }
  >();
  if (auth.type === "oauth")
    for (const client of auth.clients ?? [])
      clients.set(client.id, {
        ...(client.secret !== undefined && { secret: client.secret }),
        redirectUris: [client.redirectUri],
      });
  const codes = new Map<
    string,
    {
      clientId: string;
      redirectUri: string;
      challenge: string;
      scope: string;
      resource: string | null;
    }
  >();
  const accessTokens = new Map<string, { scope: string }>();
  const refreshTokens = new Map<string, { clientId: string; scope: string }>();
  /** What the server saw, for the tests' checks. */
  const seen = {
    registrations: 0,
    grants: [] as string[],
    /** The client authentication of each token request: `none`, `basic` or `post`. */
    clientAuth: [] as string[],
    /** Each authorization request's scope. */
    scopes: [] as string[],
    /** Every token issued. */
    issued: [] as string[],
    /** Connection attempts, each counted by its first request, `server/discover`. */
    attempts: 0,
    /** The progress token of each request it answered that carried one. */
    progressTokens: [] as (string | number)[],
    /** The notifications sent before an answer, by method. */
    notifications: [] as string[],
    /** Requests left waiting that their client gave up. */
    abandoned: 0,
    /** The request IDs of the cancellations the client sent (`notifications/cancelled`). */
    cancelled: [] as (string | number)[],
    /** Tool listings left unanswered (`stallListing`). */
    stalledListings: 0,
    /** Token refreshes left unanswered (`stallRefresh`). */
    stalledRefreshes: 0,
    /** GETs asking to resume a stream (`resumable`). */
    resumptions: 0,
    /** Each request for one of `files`, with its Authorization header. */
    files: [] as { path: string; authorization: string | undefined }[],
    /** The name of each tool it answered a call of. */
    calls: [] as string[],
  };
  /** Whether token refreshes are left unanswered from now on, and the answers of those left. */
  let stallingRefresh = false;
  const stalledRefreshes: (() => void)[] = [];
  /** Whether the next tool call is refused with a 401 whatever its token (`refuseNextCall`). */
  let refusingCall = false;
  /** The ID of the last event written on a held call's stream (`resumable`). */
  let eventId = 0;
  /** Whether tool listings are left unanswered from now on, and the answers of those left. */
  let stallingListing = false;
  const stalledListings: (() => void)[] = [];
  /** The tools it lists, which a test may change, as a server relists its tools. */
  let tools = options.tools ?? TOOLS;
  /** The tool calls held open (`holdCalls`), by request ID, with their progress tokens. */
  const holding = new Map<
    string | number,
    { token: string | number | undefined; response: ServerResponse }
  >();
  /** Whether every access token is refused, as a server that no longer accepts the sign-in does. */
  let refusing = false;
  let droppedCall = false;
  const sseStreams = new Map<string, ServerResponse>();
  /** How Streamable HTTP requests are met: answered, left waiting, or refused with this HTTP status. */
  let mode: "answer" | "hang" | number = "answer";
  const waiting: (() => void)[] = [];

  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      response.writeHead(500).end(String(error));
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const mcpPath = options.path ?? "/mcp";
  const url = `${origin}${mcpPath}`;
  const issuer = origin;
  const resourceMetadataUrl = `${origin}/.well-known/oauth-protected-resource/mcp`;

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const at = new URL(request.url ?? "/", origin);
    const file = options.files?.[at.pathname];
    if (file !== undefined) return serveFile(file, request, at, response);
    if (!gatewayLets(request, at))
      return json(response, 400, { error: "missing gateway header" });
    const oauth = oauthRoute(at, request);
    if (oauth !== undefined) return oauth(response);
    if (options.redirectTo !== undefined)
      return response.writeHead(307, { location: options.redirectTo }).end();
    if (options.sse) return sse(request, at, response);
    return streamableHttp(request, at, response);
  }

  /** Serves one of `files`, noting the request with its Authorization header. */
  function serveFile(
    file: NonNullable<McpServerOptions["files"]>[string],
    request: IncomingMessage,
    at: URL,
    response: ServerResponse,
  ) {
    seen.files.push({
      path: at.pathname,
      authorization: request.headers.authorization,
    });
    if ("redirect" in file)
      return response.writeHead(302, { location: file.redirect }).end();
    if (file.endless === undefined)
      return response
        .writeHead(200, { "content-type": file.type })
        .end(file.body);
    const { length } = file.endless;
    response.writeHead(200, {
      "content-type": file.type,
      ...(length !== undefined && { "content-length": length }),
    });
    response.write(file.body);
  }

  /** Whether the request carries the required header; the browser's sign-in page needs none. */
  function gatewayLets(request: IncomingMessage, at: URL): boolean {
    const required = options.requiredHeader;
    return (
      required === undefined ||
      at.pathname === "/authorize" ||
      request.headers[required.name.toLowerCase()] === required.value
    );
  }

  async function streamableHttp(
    request: IncomingMessage,
    at: URL,
    response: ServerResponse,
  ) {
    if (at.pathname !== mcpPath) return json(response, 404, {});
    const query = options.requiredQuery;
    if (query && at.searchParams.get(query.name) !== query.value)
      return json(response, 401, {});
    if (request.headers["last-event-id"] !== undefined) seen.resumptions++;
    if (request.method !== "POST") return response.writeHead(405).end();
    const message = JSON.parse(await body(request));
    if (message.method === "server/discover") seen.attempts++;
    await held(response);
    if (typeof mode === "number") return json(response, mode, {});
    const refused = authorized(request, message);
    if (refused !== null) return refused(response);
    return respond(message, response);
  }

  /** Meets an authorized message: a notification, a call to hold, or a request it answers. */
  function respond(
    message: {
      id?: string | number;
      method: string;
      params?: {
        requestId?: string | number;
        name?: string;
        arguments?: Record<string, string>;
        _meta?: { progressToken?: string | number };
      };
    },
    response: ServerResponse,
  ) {
    if (message.id === undefined) {
      if (message.method === "notifications/cancelled") cancel(message.params);
      return response.writeHead(202).end();
    }
    const asked = { ...message, id: message.id };
    if (options.holdCalls && message.method === "tools/call")
      return hold(asked, response);
    if (stallingListing && message.method === "tools/list") {
      seen.stalledListings++;
      stalledListings.push(() => {
        event(response, answer(asked));
        response.end();
      });
      return response.writeHead(200, { "content-type": "text/event-stream" });
    }
    return reply(response, [...working(asked), answer(asked)]);
  }

  /** Holds a tool call open as an event stream, until the test answers it or the client goes. */
  function hold(
    message: {
      id: string | number;
      params?: { _meta?: { progressToken?: string | number } };
    },
    response: ServerResponse,
  ) {
    const token = message.params?._meta?.progressToken;
    if (token !== undefined) seen.progressTokens.push(token);
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.flushHeaders();
    holding.set(message.id, { token, response });
    response.once("close", () => holding.delete(message.id));
  }

  /** A cancelled call: noted, and its stream ends without an answer, as the server stops its work. */
  function cancel(params?: { requestId?: string | number }) {
    const id = params?.requestId;
    if (id === undefined) return;
    seen.cancelled.push(id);
    if (options.ignoreCancellation) return;
    holding.get(id)?.response.end();
    holding.delete(id);
  }

  /** Writes a message on a held call's event stream. */
  function event(response: ServerResponse, message: unknown) {
    const resumable = options.resumable ? `id: ${++eventId}\nretry: 0\n` : "";
    response.write(
      `${resumable}event: message\ndata: ${JSON.stringify(message)}\n\n`,
    );
  }

  /** Writes progress against `token` on a held call's event stream. */
  function progress(
    response: ServerResponse,
    token: string | number | undefined,
  ) {
    event(response, {
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: { progressToken: token, progress: 1 },
    });
  }

  /** Waits while requests are left waiting, noting when the client gives the request up meanwhile. */
  async function held(response: ServerResponse) {
    if (mode !== "hang") return;
    const gaveUp = () => {
      seen.abandoned++;
    };
    response.once("close", gaveUp);
    while (mode === "hang")
      await new Promise<void>((resolve) => waiting.push(resolve));
    response.off("close", gaveUp);
  }

  /** What the server sends while it works on a request, before its answer; it notes the request's progress token. */
  function working(message: {
    method: string;
    params?: { _meta?: { progressToken?: string | number } };
  }): unknown[] {
    const token = message.params?._meta?.progressToken;
    if (token !== undefined) seen.progressTokens.push(token);
    if (!options.notifyDuringCalls || message.method !== "tools/call")
      return [];
    const log = {
      jsonrpc: "2.0",
      method: "notifications/message",
      params: { level: "info", data: "Working on it." },
    };
    const progress = {
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: { progressToken: token, progress: 1, total: 2 },
    };
    const sent = token === undefined ? [log] : [progress, log];
    seen.notifications.push(...sent.map((notification) => notification.method));
    return sent;
  }

  /** A Streamable HTTP answer: JSON, or with `eventStream` an event stream of one event per message. */
  function reply(response: ServerResponse, messages: unknown[]) {
    if (!options.eventStream) return json(response, 200, messages.at(-1));
    response
      .writeHead(200, { "content-type": "text/event-stream" })
      .end(
        messages
          .map(
            (message) => `event: message\ndata: ${JSON.stringify(message)}\n\n`,
          )
          .join(""),
      );
  }

  /** The authorization server's answer to a request for one of its addresses, if it is one. */
  function oauthRoute(
    at: URL,
    request: IncomingMessage,
  ): ((response: ServerResponse) => unknown) | undefined {
    if (auth.type !== "oauth") return undefined;
    if (at.pathname.startsWith("/.well-known/oauth-protected-resource"))
      return (response) =>
        json(response, 200, {
          resource: url,
          authorization_servers: [issuer],
          scopes_supported: ["read", "write"],
          ...auth.resourceMetadata,
        });
    if (
      at.pathname === "/.well-known/oauth-authorization-server" &&
      !auth.withoutServerMetadata
    )
      return (response) =>
        json(response, 200, {
          issuer,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: [
            "none",
            "client_secret_basic",
            "client_secret_post",
          ],
          authorization_response_iss_parameter_supported: true,
          ...auth.serverMetadata,
        });
    if (at.pathname === "/authorize")
      return (response) => authorize(at, response);
    if (at.pathname === "/register" && request.method === "POST")
      return async (response) => register(await body(request), response);
    if (at.pathname === "/token" && request.method === "POST")
      return async (response) =>
        tokenEndpoint(request, await body(request), response);
    return undefined;
  }

  /** Whether this is the call `refuseNextCall` refuses, which it does once. */
  function refusesCall(message: { method?: string }): boolean {
    if (!refusingCall || message.method !== "tools/call") return false;
    refusingCall = false;
    return true;
  }

  /** Null when the request may go on, else how to refuse it. */
  function authorized(
    request: IncomingMessage,
    message: { method?: string; params?: { name?: string } },
  ): ((response: ServerResponse) => void) | null {
    const given = request.headers.authorization;
    if (auth.type === "header") {
      const ok = request.headers[auth.name.toLowerCase()] === auth.value;
      return ok ? null : (response) => json(response, 401, {});
    }
    if (auth.type !== "oauth") return null;
    const granted = accessTokens.get(given?.replace(/^Bearer /, "") ?? "");
    if (granted === undefined || refusing || refusesCall(message))
      return (response) =>
        response
          .writeHead(401, {
            "www-authenticate": `Bearer resource_metadata="${resourceMetadataUrl}", scope="read"`,
          })
          .end();
    const needsWrite =
      message.method === "tools/call" && message.params?.name === "write_note";
    if (needsWrite && !granted.scope.split(" ").includes("write"))
      return (response) =>
        response
          .writeHead(403, {
            "www-authenticate": `Bearer error="insufficient_scope", scope="read write", resource_metadata="${resourceMetadataUrl}"`,
          })
          .end();
    return null;
  }

  /** What a tool call answers: the configured content or failure, or what the tool does. */
  function called(params?: {
    name?: string;
    arguments?: Record<string, string>;
  }) {
    if (options.toolError === true)
      return { content: [{ type: "text", text: "Disk full." }], isError: true };
    if (options.toolContent !== undefined)
      return { content: options.toolContent };
    const args = params?.arguments ?? {};
    const text =
      params?.name === "echo" ? (args.text ?? "") : `Kept: ${args.note ?? ""}`;
    return { content: [{ type: "text", text }] };
  }

  /** The JSON-RPC answer to one request. */
  function answer(message: {
    id: number | string;
    method: string;
    params?: { name?: string; arguments?: Record<string, string> };
  }) {
    const result = (value: unknown) => ({
      jsonrpc: "2.0",
      id: message.id,
      result: value,
    });
    if (message.method === "initialize")
      return result({
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: {
          name: "fixture",
          version: "1.0.0",
          ...options.serverInfo,
        },
      });
    if (message.method === "tools/list") return result({ tools });
    if (message.method === "tools/call") {
      seen.calls.push(message.params?.name ?? "");
      return result(called(message.params));
    }
    return {
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32601, message: "Method not found" },
    };
  }

  /** The HTTP+SSE transport: a GET opens the stream, which names where to POST. */
  async function sse(
    request: IncomingMessage,
    at: URL,
    response: ServerResponse,
  ) {
    if (at.pathname === mcpPath && request.method === "GET")
      return openStream(request, response);
    const stream = sseStreams.get(at.searchParams.get("session") ?? "");
    if (at.pathname !== "/messages" || stream === undefined)
      return response.writeHead(405).end();
    const message = JSON.parse(await body(request));
    const refused = authorized(request, message);
    if (refused !== null) return refused(response);
    response.writeHead(202).end();
    if (message.method === "notifications/cancelled") cancel(message.params);
    if (dropsCall(message)) return stream.end();
    if (message.id === undefined) return;
    const events = [...working(message), answer(message)].map(
      (each) => `event: message\ndata: ${JSON.stringify(each)}\n\n`,
    );
    stream.write(events.join(""));
  }

  /** Opens an HTTP+SSE event stream, naming the session's address to POST to. */
  function openStream(request: IncomingMessage, response: ServerResponse) {
    const session = randomUUID();
    sseStreams.set(session, response);
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`event: endpoint\ndata: /messages?session=${session}\n\n`);
    request.on("close", () => sseStreams.delete(session));
  }

  /** Whether to end the event stream in place of this call's answer, as `sseDropCall` asks once. */
  function dropsCall(message: { method?: string }): boolean {
    if (!options.sseDropCall || message.method !== "tools/call" || droppedCall)
      return false;
    droppedCall = true;
    return true;
  }

  function register(text: string, response: ServerResponse) {
    const metadata = JSON.parse(text) as { redirect_uris: string[] };
    const id = `dcr-${randomUUID()}`;
    clients.set(id, { redirectUris: metadata.redirect_uris });
    seen.registrations++;
    return json(response, 201, {
      ...metadata,
      client_id: id,
      token_endpoint_auth_method: "none",
    });
  }

  /** Approves at once, as if the member signed in and agreed, and redirects back. */
  function authorize(at: URL, response: ServerResponse) {
    const query = at.searchParams;
    const clientId = query.get("client_id") ?? "";
    const redirectUri = query.get("redirect_uri") ?? "";
    if (!clients.get(clientId)?.redirectUris.includes(redirectUri))
      return json(response, 400, { error: "invalid_request" });
    if (query.get("code_challenge_method") !== "S256")
      return json(response, 400, { error: "invalid_request" });
    const code = randomUUID();
    const scope = query.get("scope") ?? "read";
    seen.scopes.push(scope);
    codes.set(code, {
      clientId,
      redirectUri,
      challenge: query.get("code_challenge") ?? "",
      scope,
      resource: query.get("resource"),
    });
    const back = new URL(redirectUri);
    back.searchParams.set("code", code);
    back.searchParams.set("state", query.get("state") ?? "");
    back.searchParams.set("iss", issuer);
    return response.writeHead(302, { location: back.href }).end();
  }

  /** The token endpoint, which refuses every refresh when told to. */
  function tokenEndpoint(
    request: IncomingMessage,
    text: string,
    response: ServerResponse,
  ) {
    const refused = auth.type === "oauth" ? auth.refreshError : undefined;
    const grant = new URLSearchParams(text).get("grant_type");
    if (stallingRefresh && grant === "refresh_token") {
      seen.stalledRefreshes++;
      stalledRefreshes.push(() => token(request, text, response));
      return;
    }
    if (refused === undefined || grant !== "refresh_token")
      return token(request, text, response);
    seen.grants.push(grant);
    return json(response, 400, { error: refused });
  }

  function token(
    request: IncomingMessage,
    text: string,
    response: ServerResponse,
  ) {
    const form = new URLSearchParams(text);
    const clientId = authenticated(request, form);
    if (clientId === undefined)
      return json(response, 401, { error: "invalid_client" });
    const grant = form.get("grant_type") ?? "";
    seen.grants.push(grant);
    const scope =
      grant === "authorization_code"
        ? codeScope(form, clientId)
        : grant === "refresh_token"
          ? refreshScope(form, clientId)
          : undefined;
    if (scope === undefined)
      return json(response, 400, { error: "invalid_grant" });
    const access = `access-${randomUUID()}`;
    const refresh = `refresh-${randomUUID()}`;
    accessTokens.set(access, { scope });
    refreshTokens.set(refresh, { clientId, scope });
    seen.issued.push(access, refresh);
    return json(response, 200, {
      access_token: access,
      token_type: "Bearer",
      expires_in: auth.type === "oauth" ? (auth.tokenLifetime ?? 3600) : 3600,
      refresh_token: refresh,
      scope,
    });
  }

  /** The client a token request comes from, by its secret if it has one, or undefined. */
  function authenticated(request: IncomingMessage, form: URLSearchParams) {
    const basic = request.headers.authorization?.match(/^Basic (.+)$/)?.[1];
    const [basicId, basicSecret] = basic
      ? Buffer.from(basic, "base64")
          .toString()
          .split(":")
          .map(decodeURIComponent)
      : [];
    const clientId = basicId ?? form.get("client_id") ?? "";
    const secret = basicSecret ?? form.get("client_secret") ?? undefined;
    seen.clientAuth.push(
      basic ? "basic" : form.has("client_secret") ? "post" : "none",
    );
    const client = clients.get(clientId);
    return client !== undefined && client.secret === secret
      ? clientId
      : undefined;
  }

  /** The scope of a valid authorization code, used up, or undefined. */
  function codeScope(form: URLSearchParams, clientId: string) {
    const code = codes.get(form.get("code") ?? "");
    codes.delete(form.get("code") ?? "");
    const verifier = form.get("code_verifier") ?? "";
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const valid =
      code?.clientId === clientId &&
      code.redirectUri === form.get("redirect_uri") &&
      code.challenge === challenge &&
      code.resource === url &&
      form.get("resource") === url;
    return valid ? code.scope : undefined;
  }

  /** The scope of a valid refresh token, which a refresh replaces, or undefined. */
  function refreshScope(form: URLSearchParams, clientId: string) {
    const old = form.get("refresh_token") ?? "";
    const stored = refreshTokens.get(old);
    refreshTokens.delete(old);
    return stored?.clientId === clientId ? stored.scope : undefined;
  }

  return {
    url,
    origin,
    seen,
    /** Ends every access token, as their expiry would. */
    expireAccessTokens: () => accessTokens.clear(),
    /** Ends every refresh token, as revoking the sign-in would. */
    revokeRefreshTokens: () => refreshTokens.clear(),
    /** Refuses every access token from now on, those issued later included. */
    refuseTokens: () => {
      refusing = true;
    },
    /** The request IDs of the tool calls held open now. */
    heldCalls: () => [...holding.keys()],
    /** Sends progress for each held call, against its progress token. */
    progressCalls() {
      for (const { token, response } of holding.values())
        progress(response, token);
    },
    /** Sends progress against `token` on the stream of the held call `id`. */
    progressOn(id: string | number, token: string | number) {
      const held = holding.get(id);
      if (held !== undefined) progress(held.response, token);
    },
    /** Ends the held call `id`'s stream without an answer, as a server that loses it does. */
    dropCall(id: string | number) {
      holding.get(id)?.response.end();
      holding.delete(id);
    },
    /** Leaves token refreshes unanswered from now on, as a stuck authorization server does. */
    stallRefresh() {
      stallingRefresh = true;
    },
    /** Answers the refreshes left unanswered, and those that come from now on. */
    answerRefreshes() {
      stallingRefresh = false;
      for (const answer of stalledRefreshes.splice(0)) answer();
    },
    /** Refuses the next tool call with a 401, as a server that revoked its token early does. */
    refuseNextCall() {
      refusingCall = true;
    },
    /** Leaves tool listings unanswered from now on, as a server stuck in one does. */
    stallListing() {
      stallingListing = true;
    },
    /** Answers the listings left unanswered, and those that come from now on. */
    answerListings() {
      stallingListing = false;
      for (const answer of stalledListings.splice(0)) answer();
    },
    /** Lists `next` from now on, in place of its tools. */
    setTools(next: NonNullable<McpServerOptions["tools"]>) {
      tools = next;
    },
    /** Answers each held call with `text`. */
    answerCalls(text: string) {
      for (const [id, { response }] of holding) {
        event(response, {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text }] },
        });
        response.end();
      }
      holding.clear();
    },
    /** Sets how MCP requests are met from now on, the waiting ones included. */
    meet(next: typeof mode) {
      mode = next;
      for (const resolve of waiting.splice(0)) resolve();
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const stream of sseStreams.values()) stream.end();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function json(response: ServerResponse, status: number, value: unknown) {
  response
    .writeHead(status, { "content-type": "application/json" })
    .end(JSON.stringify(value));
}

async function body(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString();
}
