// Each agent's MCP servers on the host (packages/protocol/README.md, "MCP servers"). The host is
// the MCP client, through the official one (`@modelcontextprotocol/client`, which asks a server for
// progress, as the AI SDK's client does not): a remote server is reached from the runner with
// credentials no agent's computer sees, a local program (stdio) runs in the agent's own computer,
// as Grok Bot runs command servers. The servers' enabled tools reach the agent through the
// connector bridge (bridge.ts). Authentication covers every mechanism but a public client metadata
// document (CIMD), since dynamic registration works with almost every server: none, fixed headers,
// OAuth with dynamic registration or with the member's own client, and headers alongside OAuth;
// the browser sign-in is relayed by the app.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  auth,
  Client,
  isJSONRPCRequest,
  type JSONRPCMessage,
  type OAuthClientProvider,
  OAuthError,
  ProtocolError,
  SdkHttpError,
  SSEClientTransport,
  SseError,
  StreamableHTTPClientTransport,
  type Transport,
  type TransportSendOptions,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import {
  type ClientParams,
  MAX_ICON_BYTES,
  type McpServer,
} from "@yourterms/protocol";
import packageJson from "../package.json" with { type: "json" };
import {
  type Catalogue,
  type ConnectorTool,
  canonical,
  catalogueOf,
  connectorId,
  type Listed,
  titleOf,
  toolNameFits,
} from "./bridge.ts";
import type { Computers } from "./computer-types.ts";
import { isRecord } from "./continuation.ts";
import {
  atMost,
  displayUrl,
  InternalAddressError,
  isInternalUrl,
  serverFetch,
  withoutUserinfo,
} from "./mcp-fetch.ts";
import { computerTransport } from "./mcp-stdio.ts";
import { RequestError } from "./request-error.ts";
import type { Clock } from "./runner.ts";
import type { McpOAuth, McpServerRecord, Store } from "./store.ts";
import { CANCELLED, duration, NOT_SENT, UNKNOWN } from "./task-wording.ts";
import { CALL_LIMIT_MS, CALL_MOVE_MS, type ServerAnswer } from "./tasks.ts";
import {
  failed,
  imageType,
  lines,
  type Runnable,
  type ToolOutcome,
} from "./tools.ts";
import { Secret } from "./vault.ts";

/** How long connecting may take, the transport's start and the handshake included, and listing tools after. */
const CONNECT_TIMEOUT_MS = 30_000;
/**
 * The limit given to the SDK for listing tools and for calls, which have none of its own: its
 * default is a minute and cannot be turned off, so they get setTimeout's longest delay, about 24
 * days. A call's limits are the runner's (tasks.ts).
 */
const NO_TIMEOUT_MS = 2 ** 31 - 1;
/**
 * How long a call may go without an answer or progress before it is stopped, as Claude Code's: from
 * a remote server, and from a local program in the agent's computer.
 */
const REMOTE_IDLE_MS = 5 * 60_000;
const LOCAL_IDLE_MS = 30 * 60_000;
/** The wait before a failed server is tried again, doubling with each failure in a row up to the most. */
const RETRY_FIRST_MS = 60_000;
const RETRY_MOST_MS = 3_600_000;
/** An access token this close to its expiry is refreshed before it is used. */
const REFRESH_MARGIN_MS = 60_000;
/** The redirect a sign-in outside a browser sign-in would name; no such sign-in ever starts. */
const NO_REDIRECT = "http://127.0.0.1/callback";
const CLIENT = { name: "YourTerms", version: packageJson.version };

/**
 * The JSON-RPC error's data that marks one the transport made for a request whose stream ended
 * before its answer, which no server can send.
 */
const STREAM_ENDED = randomUUID();

/**
 * The abort of the call whose request is being sent, which `HttpTransport` and the SSE transport's
 * fetch (`withCallSignal`) give each HTTP send of that request: the SDK gives none before the 2026 revision, and sends a request again after a 401
 * or resumes its event stream without one.
 */
const callSignal = new AsyncLocalStorage<AbortSignal>();

/** The server wants a browser sign-in, which only the member can start. */
class NeedsSignIn extends Error {}

/** What the member reads when a server's address and credentials are gone from the vault. */
const LOST =
  "The host no longer has this connection's address and credentials: remove the connection and add it again.";

/**
 * The server's row is missing from the vault, as after the vault was moved aside: its record keeps
 * only the origin, which is not its address, so it neither connects nor signs in.
 */
class LostSecrets extends Error {}

/** A browser sign-in in progress, held in memory: a restart ends it. */
type Attempt = {
  state: string;
  redirectUri: string;
  /** What the sign-in gets; kept for the server only once it has finished. */
  oauth: McpOAuth;
  verifier?: string;
  resourceMetadataUrl?: URL;
  scope?: string;
};

/** A server's switched-off tools and all its tools as the bridge reads them, built when its record changes. */
type Offered = {
  off: Set<string>;
  tools: ConnectorTool[];
  byName: Map<string, ConnectorTool>;
};

export function mcpServers({
  store,
  computers,
  clock,
  signInChanged = () => {},
}: {
  store: Store;
  /** The agents' computers, which local programs run in. */
  computers: Computers;
  clock: Clock;
  /**
   * A server came to need the member to sign in (`needed`), connected from any other state
   * (`reconnected`), which settles a sign-in left open, or was removed (`removed`), once its record
   * is saved.
   */
  signInChanged?: (
    record: McpServerRecord,
    change: "needed" | "reconnected" | "removed",
  ) => void;
}) {
  const { now } = clock;
  /** Each server's connection, from its first attempt until it closes or fails. */
  const live = new Map<string, Promise<Client>>();
  const sign = signIns({ store, now, require, connect });
  /** Each server's tools as built from its record as last read or written here. */
  const offered = new Map<string, Offered>();
  /**
   * Each agent's catalogue (bridge.ts), built when first read after a change of its servers: the
   * agents whose catalogue is current are in `fresh`, and a stale one gives its validators to the
   * next when the fingerprint did not change.
   */
  const catalogues = new Map<string, Catalogue>();
  const fresh = new Set<string>();
  /** Idle server IDs, soonest retry last. Rebuilt with the catalogue, never scanned by a turn. */
  const idle = new Map<string, string[]>();
  /** Servers whose last attempts failed: how many in a row, and when the next may start. */
  const retries = new Map<string, { failures: number; at: number }>();

  function require(serverId: string): McpServerRecord {
    const record = store.mcpServer(serverId);
    if (record === undefined)
      throw new RequestError("not_found", "No MCP server with that ID.");
    return record;
  }

  /** Changes the server as it is stored now; undefined once it was removed. */
  function update(
    serverId: string,
    change: Partial<McpServerRecord>,
  ): McpServerRecord | undefined {
    const record = store.mcpServer(serverId);
    if (record === undefined) return undefined;
    const next = { ...record, ...change };
    store.transaction(() => store.saveMcpServer(next));
    offer(next);
    if (next.state === "needs_sign_in" && record.state !== "needs_sign_in")
      signInChanged(next, "needed");
    if (next.state === "connected" && record.state !== "connected")
      signInChanged(next, "reconnected");
    return next;
  }

  function offer(record: McpServerRecord): Offered {
    const off = new Set(record.off);
    const tools = record.tools.map((listed): ConnectorTool => {
      const id = connectorId(record.name, listed.name);
      return {
        id,
        listed,
        enabled: !off.has(listed.name),
        tool: connectorTool(record, listed, id, callTool),
      };
    });
    const built = {
      off,
      tools,
      byName: new Map(tools.map((tool) => [tool.listed.name, tool])),
    };
    offered.set(record.id, built);
    fresh.delete(record.agentId);
    return built;
  }

  function forget(serverId: string, agentId: string): void {
    sign.forget(serverId);
    offered.delete(serverId);
    fresh.delete(agentId);
    retries.delete(serverId);
  }

  /** Whether the server failed lately and its next attempt is not due yet. */
  function waiting(serverId: string): boolean {
    return (retries.get(serverId)?.at ?? 0) > now();
  }

  async function disconnect(serverId: string): Promise<void> {
    const connection = live.get(serverId);
    live.delete(serverId);
    await connection?.then(
      (client) => client.close(),
      () => {},
    );
  }

  /**
   * Connects anew and lists the tools; the outcome becomes the server's state. A server that is not
   * live is marked as connecting before this first waits, so no second attempt starts beside it.
   */
  async function connect(serverId: string): Promise<void> {
    if (live.has(serverId)) await disconnect(serverId);
    const record = store.mcpServer(serverId);
    if (record === undefined) return;
    const startedAt = now();
    let tools: McpServerRecord["tools"] = [];
    let shown: Pick<McpServerRecord, "title" | "icon"> = {};
    const connecting = (async () => {
      const client = await open(
        { store, computers, clock },
        sign.mcpFetch,
        record,
      );
      // A closed transport ends the connection, so the next use connects again; a failed request
      // alone does not, so the other calls on it go on.
      client.onclose = () => {
        if (live.get(serverId) === connecting) {
          live.delete(serverId);
          idle.get(record.agentId)?.push(serverId);
        }
      };
      try {
        // Bounded as connecting is, so calls waiting for the connection never wait long.
        tools = await withinTime(clock, listTools(client));
        shown = await shownAs(
          record,
          client,
          store.mcpSecrets(serverId)?.url.reveal() ?? null,
        );
      } catch (error) {
        await client.close().catch(() => {});
        throw error;
      }
      return client;
    })();
    live.set(serverId, connecting);
    try {
      const client = await connecting;
      retries.delete(serverId);
      if (
        update(serverId, {
          state: "connected",
          error: null,
          tools,
          ...shown,
        }) === undefined
      ) {
        live.delete(serverId);
        await client.close();
      }
    } catch (error) {
      if (live.get(serverId) === connecting) live.delete(serverId);
      const change = failure(error, record);
      if (change.state === "failed") {
        const failures = (retries.get(serverId)?.failures ?? 0) + 1;
        const wait = Math.min(
          RETRY_FIRST_MS * 2 ** (failures - 1),
          RETRY_MOST_MS,
        );
        retries.set(serverId, { failures, at: startedAt + wait });
      }
      update(serverId, change);
    }
  }

  /**
   * Calls the tool and waits for the server's answer, asking it for progress (a progress token),
   * of which `progress` hears each notification, as the SDK matches it to the request;
   * `dispatched` is told just before the request goes. Rejects only once `signal` aborted.
   */
  async function callTool(
    record: McpServerRecord,
    listed: Listed,
    input: unknown,
    {
      signal,
      progress,
      dispatched,
    }: { signal: AbortSignal; progress: () => void; dispatched: () => void },
  ): Promise<ServerAnswer> {
    let client: Client | undefined;
    try {
      // The call waits for a refresh and a connection shared with other calls, which its stop or
      // limit ends for it alone.
      await untilAborted(refreshIfDue(store, now, record), signal);
      if (!live.has(record.id) && !waiting(record.id)) void connect(record.id);
      const connection = live.get(record.id);
      client = await untilAborted(
        connection?.catch(() => undefined) ?? Promise.resolve(undefined),
        signal,
      );
      if (client === undefined)
        return { outcome: failed("The server is not connected."), lost: null };
      // Checked last, as the member may turn the tool off while the call waits, and a
      // reconnection may list the tools again.
      const stale = staleCall(offered.get(record.id), listed);
      if (stale !== undefined) return { outcome: failed(stale), lost: null };
      const { name } = listed;
      signal.throwIfAborted();
      dispatched();
      const sending = client;
      // A plain request, as for listing tools: the SDK's `callTool` may list the tools again and
      // retry on its own. Each HTTP send of it carries `signal` (`HttpTransport`).
      const result = await callSignal.run(signal, () =>
        sending.request(
          {
            method: "tools/call",
            params: { name, arguments: input as Record<string, unknown> },
          },
          { signal, timeout: NO_TIMEOUT_MS, onprogress: progress },
        ),
      );
      return { outcome: resultOf(result), lost: null };
    } catch (error) {
      if (signal.aborted) throw error;
      return await callFailure(record, error, client);
    }
  }
  /**
   * A call that failed: a refusal, or no answer, which leaves what the server did unknown. A
   * failure of one request ends only that call; `client`, the connection it was sent on, if it was,
   * ends too when the server no longer knows its session.
   */
  async function callFailure(
    record: McpServerRecord,
    error: unknown,
    client: Client | undefined,
  ): Promise<ServerAnswer> {
    if (needsSignIn(error) && signsIn(record)) {
      await disconnect(record.id);
      update(record.id, { state: "needs_sign_in", error: null });
      return {
        outcome: failed("The server needs the member to sign in again."),
        lost: null,
      };
    }
    // A JSON-RPC error is the server's answer, unless the transport made it for a stream that
    // ended first; anything else left the call without one.
    if (error instanceof ProtocolError && error.data !== STREAM_ENDED)
      return {
        outcome: {
          ...failed("The server refused the call."),
          forModel: error.message,
          note: "The call failed: the server refused it, in the words of the call's output.",
        },
        lost: null,
      };
    console.error(
      `MCP call to ${record.id} failed: ${describe(error, record)}`,
    );
    const status = statusOf(error);
    // The server no longer knows the session, which every call on that connection needs; on a
    // server without sessions a 404 is the request's own. Closing it ends it as the live one, if
    // it still is (`connect`).
    if (status === 404 && client?.transport?.sessionId !== undefined)
      await client.close();
    const lost =
      error instanceof ProtocolError
        ? "the server's stream ended without it"
        : status === undefined
          ? "the connection to the server closed"
          : `its request failed with HTTP ${status}`;
    // The runner's account, outside what the server sent, of which there is none.
    return {
      outcome: {
        ...failed(`No answer: ${lost}.`),
        forModel: "",
        note: `The host was still waiting for the server's answer when ${lost}. ${UNKNOWN}`,
      },
      lost,
    };
  }

  return {
    /** Throws not_found when there is no such server. */
    agentOf: (serverId: string) => require(serverId).agentId,

    list: (agentId: string) => store.mcpServers(agentId).map(view),

    async add(params: ClientParams<"mcpServer/add">): Promise<McpServer> {
      const record = addServer(store, now, params);
      fresh.delete(params.agentId);
      await connect(record.id);
      return view(require(record.id));
    },

    async remove(serverId: string): Promise<void> {
      const record = require(serverId);
      forget(serverId, record.agentId);
      await disconnect(serverId);
      store.transaction(() => store.deleteMcpServer(serverId));
      fresh.delete(record.agentId);
      signInChanged(record, "removed");
    },

    setTool(serverId: string, tool: string, enabled: boolean): McpServer {
      const record = require(serverId);
      if (!record.tools.some((listed) => listed.name === tool))
        throw new RequestError(
          "not_found",
          "The server has no tool of that name.",
        );
      const off = record.off.filter((name) => name !== tool);
      return view(
        update(serverId, { off: enabled ? off : [...off, tool] }) ?? record,
      );
    },

    // Each returns the sign-in's promise as it is, so an answer settles in the step it would in one
    // function: a refused one before a later request's.
    /** Starts a browser sign-in and answers with the authorization URL. */
    signIn(serverId: string, redirectUri: string): Promise<string> {
      return sign.start(serverId, redirectUri);
    },

    /** Finishes the sign-in with the redirect's parameters, keeps the tokens and connects. */
    signInCallback(
      params: ClientParams<"mcpServer/signInCallback">,
    ): Promise<McpServer> {
      return sign.finish(params);
    },

    /**
     * The agent's servers as the bridge reads them now (bridge.ts), from their stored records, built
     * once per change of its servers: each with its tools under their IDs, usable when its last
     * attempt connected, the tools by ID and the connector list.
     */
    catalogue(agentId: string): Catalogue {
      const cached = catalogues.get(agentId);
      if (cached !== undefined && fresh.has(agentId)) return cached;
      const records = store.mcpServers(agentId);
      const connectors = records.map((record) => ({
        name: record.name,
        connected: record.state === "connected",
        tools: (offered.get(record.id) ?? offer(record)).tools,
      }));
      const built = catalogueOf(connectors, cached);
      const pending = records
        .filter(
          (record) => record.state !== "needs_sign_in" && !live.has(record.id),
        )
        .map((record) => record.id);
      idle.set(
        agentId,
        pending.sort(
          (a, b) => (retries.get(b)?.at ?? 0) - (retries.get(a)?.at ?? 0),
        ),
      );
      catalogues.set(agentId, built);
      fresh.add(agentId);
      return built;
    },

    /**
     * Reconnect in small batches without holding up a turn. A direct tool call can reach its
     * server immediately even when a restart left many other connections to open.
     */
    connectIdle(agentId: string): void {
      this.catalogue(agentId);
      const pending = idle.get(agentId) ?? [];
      for (let count = 0; count < 10; count++) {
        const id = pending.at(-1);
        if (id === undefined || waiting(id)) break;
        pending.pop();
        if (!live.has(id)) void connect(id);
      }
    },

    /** Disconnects the agent's servers; deleting the agent deletes them from the store. */
    async removeAgent(agentId: string): Promise<void> {
      for (const record of store.mcpServers(agentId)) {
        forget(record.id, agentId);
        await disconnect(record.id);
      }
      catalogues.delete(agentId);
      idle.delete(agentId);
    },

    async close(): Promise<void> {
      await Promise.all([...live.keys()].map(disconnect));
    },
  };
}

/**
 * The browser sign-ins in progress, held in memory, and the scopes servers asked for, for their
 * next sign-in: starts and finishes a sign-in, and makes the fetch that notices a step-up.
 */
function signIns({
  store,
  now,
  require,
  connect,
}: {
  store: Store;
  now: Clock["now"];
  require: (serverId: string) => McpServerRecord;
  connect: (serverId: string) => Promise<void>;
}) {
  const attempts = new Map<string, Attempt>();
  /** Scopes a server asked for with `insufficient_scope`, for its next sign-in. */
  const wantedScopes = new Map<string, string>();

  /**
   * The server's fetch for MCP requests: a `403 insufficient_scope` ends the sign-in, so the member
   * signs in again with the scopes the server asked for added (the spec's step-up).
   */
  function mcpFetch(
    record: McpServerRecord,
    url: string,
    headers: Secret<Record<string, string>>,
  ) {
    const base = serverFetch(url, headers);
    const stepUp: typeof globalThis.fetch = async (input, init) => {
      const response = await base(input, init);
      const challenge = response.headers.get("www-authenticate") ?? "";
      if (
        response.status === 403 &&
        /error="insufficient_scope"/.test(challenge)
      ) {
        const scope = /scope="([^"]*)"/.exec(challenge)?.[1];
        if (scope !== undefined) wantedScopes.set(record.id, scope);
        await response.body?.cancel();
        throw new NeedsSignIn();
      }
      return response;
    };
    return signsIn(record) ? stepUp : base;
  }

  /** Finds the authorization server, registers unless the member gave a client, and returns where the browser goes. */
  async function startSignIn(
    record: McpServerRecord & { transport: { type: "http" } },
    attempt: Attempt,
    url: string,
  ): Promise<URL> {
    const fetch = serverFetch(url, headersOf(store, record.id));
    Object.assign(attempt, await challengeOf(url, fetch));
    const scopes = new Set(
      [attempt.scope, wantedScopes.get(record.id)]
        .join(" ")
        .split(" ")
        .filter(Boolean),
    );
    if (scopes.size > 0) attempt.scope = [...scopes].join(" ");
    let captured: URL | undefined;
    const capture = (authorizationUrl: URL) => {
      captured = authorizationUrl;
    };
    await auth(
      oauthProvider(store, now, record, attempt, { attempt, capture }),
      {
        serverUrl: withoutUserinfo(url),
        fetchFn: fetch,
        ...(attempt.resourceMetadataUrl && {
          resourceMetadataUrl: attempt.resourceMetadataUrl,
        }),
        ...(attempt.scope && { scope: attempt.scope }),
      },
    );
    if (captured === undefined) throw new Error("no authorization URL");
    checkBrowserUrl(captured);
    // An internal address that comes from a server is refused, also the one the member's browser
    // opens.
    if (
      captured.origin !== new URL(url).origin &&
      (await isInternalUrl(captured))
    )
      throw new InternalAddressError(
        `${captured.host} is an internal address.`,
      );
    return captured;
  }

  /**
   * The server's address for a sign-in. Without it the server is connected again, which fails and
   * so marks it failed with the reason, for the member's list to show, and the sign-in is refused.
   */
  async function endpointForSignIn(serverId: string): Promise<string> {
    try {
      return endpointOf(store, serverId);
    } catch (error) {
      if (!(error instanceof LostSecrets)) throw error;
      await connect(serverId);
      throw new RequestError("sign_in_failed", LOST);
    }
  }

  return {
    mcpFetch,

    /** Starts a browser sign-in and answers with the authorization URL. */
    async start(serverId: string, redirectUri: string): Promise<string> {
      const record = require(serverId);
      if (record.transport.type !== "http" || !signsIn(record))
        throw new RequestError(
          "invalid_params",
          "This server takes no browser sign-in.",
        );
      const redirect = URL.parse(redirectUri);
      if (
        redirect?.protocol !== "http:" ||
        !["127.0.0.1", "[::1]", "localhost"].includes(redirect.hostname)
      )
        throw new RequestError(
          "invalid_params",
          "The redirect is not on the loopback address.",
        );
      attempts.delete(serverId);
      const attempt: Attempt = { state: randomUUID(), redirectUri, oauth: {} };
      const url = await endpointForSignIn(serverId);
      let authorizationUrl: URL;
      try {
        authorizationUrl = await startSignIn(
          { ...record, transport: record.transport },
          attempt,
          url,
        );
      } catch (error) {
        throw signInFailed(record, error);
      }
      attempts.set(serverId, attempt);
      return authorizationUrl.href;
    },

    /** Finishes the sign-in with the redirect's parameters, keeps the tokens and connects. */
    async finish({
      serverId,
      code,
      state,
      iss,
    }: ClientParams<"mcpServer/signInCallback">): Promise<McpServer> {
      const record = require(serverId);
      const attempt = attempts.get(serverId);
      if (record.transport.type !== "http" || attempt?.state !== state)
        throw new RequestError(
          "sign_in_failed",
          "That is not the server's sign-in in progress.",
        );
      attempts.delete(serverId); // used once, whatever the outcome
      const url = await endpointForSignIn(serverId);
      // The SDK checks `iss` only against the authorization server's metadata, so a server
      // without metadata would let any `iss` through: it must name the server the sign-in found.
      const found = attempt.oauth.discovery;
      const issuer =
        found?.authorizationServerMetadata?.issuer ??
        found?.authorizationServerUrl;
      if (iss !== null && issuer !== undefined && !sameIssuer(iss, issuer))
        throw signInFailed(record, new Error(`the callback's iss is ${iss}`));
      try {
        // The authorization server is the one the sign-in found, kept in its discovery state.
        await auth(oauthProvider(store, now, record, attempt, { attempt }), {
          serverUrl: withoutUserinfo(url),
          authorizationCode: code,
          ...(iss !== null && { iss }),
          fetchFn: serverFetch(url, headersOf(store, serverId)),
        });
      } catch (error) {
        throw signInFailed(record, error);
      }
      store.transaction(() => store.saveMcpOAuth(serverId, attempt.oauth));
      wantedScopes.delete(serverId);
      await connect(serverId);
      return view(require(serverId));
    },

    /** Drops the server's sign-in in progress and the scopes it asked for. */
    forget(serverId: string): void {
      attempts.delete(serverId);
      wantedScopes.delete(serverId);
    },
  };
}

function view(record: McpServerRecord): McpServer {
  const { tools, off, title: _, icon, ...server } = record;
  const offSet = new Set(off);
  return {
    ...server,
    icon: icon ?? null,
    tools: tools.map(({ name, description }) => ({
      name,
      description,
      enabled: !offSet.has(name),
    })),
  };
}

/** A remote server without an `Authorization` header signs in with OAuth when it asks. */
function signsIn(record: McpServerRecord): boolean {
  return (
    record.transport.type === "http" &&
    !record.transport.headerNames.some(
      (name) => name.toLowerCase() === "authorization",
    )
  );
}

/** A remote server's address as the member gave it, credentials in it included, for the calls that reach it. */
function endpointOf(store: Store, serverId: string): string {
  const url = store.mcpSecrets(serverId)?.url.reveal();
  if (url === undefined || url === null) throw new LostSecrets();
  return url;
}

/** The server's header values, sealed, for its fetch. */
function headersOf(
  store: Store,
  serverId: string,
): Secret<Record<string, string>> {
  return store.mcpSecrets(serverId)?.headers ?? new Secret({});
}

/** The OAuth state the server keeps, read and written through to the vault, for the SDK. */
function storedOAuth(store: Store, serverId: string): { oauth: McpOAuth } {
  return {
    get oauth() {
      return store.mcpSecrets(serverId)?.oauth.reveal() ?? {};
    },
    set oauth(oauth: McpOAuth) {
      store.transaction(() => store.saveMcpOAuth(serverId, oauth));
    },
  };
}

/**
 * The SDK's view of the server's OAuth. Outside a browser sign-in (`signIn` null) it only uses
 * and refreshes what a sign-in left, and anything that would need the member throws NeedsSignIn.
 */
function oauthProvider(
  store: Store,
  now: Clock["now"],
  record: McpServerRecord,
  holder: { oauth: McpOAuth },
  signIn: { attempt: Attempt; capture?: (url: URL) => void } | null,
): OAuthClientProvider {
  const own =
    record.transport.type === "http" ? record.transport.oauthClientId : null;
  const set = (change: McpOAuth) => {
    holder.oauth = { ...holder.oauth, ...change };
  };
  const redirectUri = signIn?.attempt.redirectUri ?? NO_REDIRECT;
  return {
    get redirectUrl() {
      return redirectUri;
    },
    get clientMetadata() {
      return {
        client_name: "YourTerms",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      };
    },
    clientInformation(context) {
      // Without a sign-in's tokens there is nothing to refresh: only the member can go on.
      if (signIn === null && holder.oauth.tokens === undefined)
        throw new NeedsSignIn();
      if (own === null) return holder.oauth.client;
      // The member's own client, for the authorization server of this flow. A confidential
      // client's secret goes only on token requests, which go only to the server the sign-in
      // started with (the SDK checks the callback against it, `iss` included) or, to refresh,
      // to the server that issued the tokens, so a server cannot point the secret elsewhere.
      const secret = store.mcpSecrets(record.id)?.clientSecret.reveal() ?? null;
      return {
        client_id: own,
        ...(secret !== null && { client_secret: secret }),
        ...(context !== undefined && { issuer: context.issuer }),
      };
    },
    saveClientInformation(client) {
      if (signIn === null) throw new NeedsSignIn();
      set({ client });
    },
    tokens: () => holder.oauth.tokens,
    saveTokens(tokens) {
      set({
        tokens,
        expiresAt:
          tokens.expires_in === undefined
            ? undefined
            : now() + tokens.expires_in * 1000,
      });
    },
    redirectToAuthorization(url) {
      if (signIn?.capture === undefined) throw new NeedsSignIn();
      signIn.capture(url);
    },
    saveCodeVerifier(verifier) {
      if (signIn !== null) signIn.attempt.verifier = verifier;
    },
    codeVerifier() {
      const verifier = signIn?.attempt.verifier;
      if (verifier === undefined) throw new Error("no sign-in in progress");
      return verifier;
    },
    state: () => signIn?.attempt.state ?? randomUUID(),
    // Where the sign-in found the authorization server; refreshes go there without looking again.
    discoveryState: () => holder.oauth.discovery,
    saveDiscoveryState(discovery) {
      if (signIn !== null) set({ discovery });
    },
    invalidateCredentials(scope) {
      if (scope === "all") holder.oauth = {};
      if (scope === "client") set({ client: undefined });
      if (scope === "tokens") set({ tokens: undefined, expiresAt: undefined });
      if (scope === "discovery") set({ discovery: undefined });
    },
  };
}

/**
 * Refreshes the access token with what the sign-in left; throws NeedsSignIn, or the authorization
 * server's refusal, when only the member can go on. Given the runner's fetch as it is, the SDK keeps a token request's redirects within
 * the token address's origin, so the refresh token and a client secret never follow one elsewhere.
 */
async function refresh(
  store: Store,
  now: Clock["now"],
  record: McpServerRecord,
  url: string,
): Promise<void> {
  await auth(
    oauthProvider(store, now, record, storedOAuth(store, record.id), null),
    {
      serverUrl: withoutUserinfo(url),
      fetchFn: serverFetch(url, headersOf(store, record.id)),
    },
  );
}

/** Refreshes an access token that is about to expire; throws NeedsSignIn when that fails. */
async function refreshIfDue(
  store: Store,
  now: Clock["now"],
  record: McpServerRecord,
): Promise<void> {
  if (record.transport.type !== "http" || !signsIn(record)) return;
  const { tokens, expiresAt } = storedOAuth(store, record.id).oauth;
  if (
    tokens?.refresh_token === undefined ||
    expiresAt === undefined ||
    expiresAt - REFRESH_MARGIN_MS > now()
  )
    return;
  await refresh(store, now, record, endpointOf(store, record.id));
}

async function open(
  { store, computers, clock }: Parameters<typeof mcpServers>[0],
  mcpFetch: ReturnType<typeof signIns>["mcpFetch"],
  record: McpServerRecord,
): Promise<Client> {
  const secrets = store.mcpSecrets(record.id);
  if (secrets === undefined) throw new LostSecrets();
  const { transport } = record;
  if (transport.type === "stdio")
    return await connectWithin(
      clock,
      new Client(CLIENT),
      computerTransport(async () => {
        const computer = await computers.forAgent(record.agentId);
        return computer.spawn(
          transport.command,
          transport.args,
          secrets.env.reveal(),
        );
      }),
    );
  await refreshIfDue(store, clock.now, record);
  const endpoint = endpointOf(store, record.id);
  const url = new URL(endpoint);
  const options = {
    fetch: mcpFetch(record, endpoint, secrets.headers),
    // The runner's fetch follows redirects itself, checking each hop (mcp-fetch.ts).
    redirectPolicy: "follow" as const,
    // The bearer token, and a refresh after a 401 that is the runner's own: the SDK's would hand
    // the token request this redirect-following fetch.
    ...(signsIn(record) && {
      authProvider: {
        token: async () =>
          storedOAuth(store, record.id).oauth.tokens?.access_token,
        onUnauthorized: () => refresh(store, clock.now, record, endpoint),
      },
    }),
  };
  // Streamable HTTP first, asking for the newest protocol revision before the older handshake,
  // then the older SSE transport when the server refuses it.
  try {
    return await connectWithin(
      clock,
      new Client(CLIENT, { versionNegotiation: { mode: "auto" } }),
      new HttpTransport(url, options),
    );
  } catch (error) {
    const status = statusOf(error);
    if (
      status === undefined ||
      status < 400 ||
      status > 499 ||
      status === 401 ||
      status === 403
    )
      throw error;
    const client = await connectWithin(
      clock,
      new Client(CLIENT),
      new SSEClientTransport(url, {
        ...options,
        fetch: withCallSignal(options.fetch),
      }),
    );
    // A lost event stream is opened again by the SDK, but in a new session, where the answers
    // to calls already sent never come: the connection ends instead, so they fail and the next
    // use connects again.
    client.onerror = (error) => {
      if (error instanceof SseError) void client.close();
    };
    return client;
  }
}

function failure(
  error: unknown,
  record: McpServerRecord,
): Pick<McpServerRecord, "state" | "error"> {
  if (needsSignIn(error) && signsIn(record))
    return { state: "needs_sign_in", error: null };
  console.error(
    `MCP server ${record.id} did not connect: ${describe(error, record)}`,
  );
  return { state: "failed", error: reasonOf(error, record) };
}

/**
 * What a `call_tool` of the tool runs and shows once the bridge resolved it, by its ID `id`, which
 * `callTool` sends.
 */
function connectorTool(
  record: McpServerRecord,
  listed: Listed,
  id: string,
  callTool: (
    record: McpServerRecord,
    listed: Listed,
    input: unknown,
    call: { signal: AbortSignal; progress: () => void; dispatched: () => void },
  ) => Promise<ServerAnswer>,
): Runnable {
  const source = `MCP server ${record.name}`;
  // Titled by its ID in a tool name's characters, since notices, checkpoints and search results
  // give the title to the model as the runner's text.
  const title = titleOf(id);
  return {
    title: () => title,
    // The member sees the server's own words, which never reach the model.
    server: {
      id: record.id,
      name: record.name,
      ...(record.title !== undefined && { title: record.title }),
      tool: listed.title ?? inWords(listed.name),
      ...(listed.invoking !== undefined && { invoking: listed.invoking }),
      ...(listed.invoked !== undefined && { invoked: listed.invoked }),
    },
    run: async (input, call) => {
      const idleMs =
        record.transport.type === "stdio" ? LOCAL_IDLE_MS : REMOTE_IDLE_MS;
      const sent = await call.serverCall({
        title,
        source,
        idleMs,
        send: (signal, progress, dispatched) =>
          callTool(record, listed, input, {
            signal,
            progress,
            dispatched,
          }),
      });
      switch (sent.type) {
        case "answered":
          return sent.outcome;
        case "stopped":
          return stoppedAtLimit(sent, idleMs);
        case "background":
          return {
            forModel: "",
            note: `The call was still running after ${duration(CALL_MOVE_MS)}, so it goes on in the background as task ${sent.task.id}, and your turn goes on. The runner tells you what happened to the call when it ends; stop_task ends the wait for it.`,
            result: "Moved to the background",
            error: null,
          };
      }
    },
  };
}

/**
 * Why the call of `listed`, checked against it, may not go now, by `current`, the server's tools as
 * they are now: the member turned it off, or the server no longer lists it, or lists it with another input
 * schema; undefined when it may.
 */
function staleCall(
  current: Offered | undefined,
  listed: Listed,
): string | undefined {
  if (current === undefined || current.off.has(listed.name))
    return "The member turned this tool off.";
  const now = current.byName.get(listed.name);
  if (now === undefined) return "The server no longer lists this tool.";
  if (canonical(now.listed.inputSchema) !== canonical(listed.inputSchema))
    return "The server changed this tool's input since the call was checked.";
  return undefined;
}

/** Checks and stores a server the member adds, not yet connected. */
function addServer(
  store: Store,
  now: Clock["now"],
  { agentId, name, transport }: ClientParams<"mcpServer/add">,
): McpServerRecord {
  if (store.mcpServers(agentId).some((server) => server.name === name))
    throw new RequestError(
      "invalid_params",
      "This agent has an MCP server of that name.",
    );
  checkValues(transport);
  const record: McpServerRecord = {
    id: randomUUID(),
    agentId,
    name,
    transport:
      transport.type === "http"
        ? {
            type: "http",
            url: displayUrl(transport.url),
            headerNames: Object.keys(transport.headers),
            oauthClientId: transport.oauthClient?.id ?? null,
          }
        : {
            type: "stdio",
            command: transport.command,
            args: transport.args,
            envNames: Object.keys(transport.env),
          },
    state: "failed",
    error: "The host has not connected to the server yet.",
    tools: [],
    off: [],
    createdAt: now(),
  };
  store.transaction(() =>
    store.addMcpServer(record, {
      url: new Secret(transport.type === "http" ? transport.url : null),
      headers: new Secret(transport.type === "http" ? transport.headers : {}),
      env: new Secret(transport.type === "stdio" ? transport.env : {}),
      clientSecret: new Secret(
        transport.type === "http"
          ? (transport.oauthClient?.secret ?? null)
          : null,
      ),
      oauth: new Secret({}),
    }),
  );
  return record;
}

/**
 * Throws for an authorization URL the member's browser must not open. It carries the resource the
 * server advertises, which OAuth needs and the member typed; neither may carry a user name or
 * password.
 */
function checkBrowserUrl(url: URL): void {
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new Error("the authorization URL is not http or https");
  const resource = URL.parse(url.searchParams.get("resource") ?? "");
  for (const address of [url, resource])
    if (
      address !== null &&
      (address.username !== "" || address.password !== "")
    )
      throw new Error("the authorization URL carries a user name or password");
  if (url.href.length > 8192)
    throw new Error("the authorization URL is too long");
}

/** Header and environment names and values, checked where the member's input enters. */
function checkValues(
  transport: ClientParams<"mcpServer/add">["transport"],
): void {
  const [values, validName, message] =
    transport.type === "http"
      ? [
          transport.headers,
          /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/,
          "A header name or value is not valid.",
        ]
      : [
          transport.env,
          /^[A-Za-z_][A-Za-z0-9_]*$/,
          "An environment variable's name or value is not valid.",
        ];
  for (const [key, value] of Object.entries(values))
    if (!validName.test(key) || /[\r\n\0]/.test(value))
      throw new RequestError("invalid_params", message);
}

/** The `401` challenge's resource metadata address and scope, which a sign-in starts from. */
async function challengeOf(
  url: string,
  fetch: typeof globalThis.fetch,
): Promise<Pick<Attempt, "resourceMetadataUrl" | "scope">> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: CLIENT,
      },
    }),
  });
  await response.body?.cancel();
  const challenge = response.headers.get("www-authenticate") ?? "";
  const metadata = /resource_metadata="([^"]*)"/.exec(challenge)?.[1];
  const scope = /scope="([^"]*)"/.exec(challenge)?.[1];
  return {
    ...(metadata && { resourceMetadataUrl: new URL(metadata, url) }),
    ...(scope && { scope }),
  };
}

async function listTools(client: Client): Promise<McpServerRecord["tools"]> {
  const tools: McpServerRecord["tools"] = [];
  const names = new Set<string>();
  let cursor: string | undefined;
  do {
    // Page by page, not through the SDK's `listTools`, which stops at 64 pages and keeps the list
    // to check results against the tools' output schemas, which the runner does not do.
    const page = await client.request(
      { method: "tools/list", params: cursor === undefined ? {} : { cursor } },
      { timeout: NO_TIMEOUT_MS },
    );
    // A tool whose name makes no ID (`toolNameFits`) is left out, as one the protocol cannot carry.
    for (const tool of page.tools)
      if (toolNameFits(tool.name) && !names.has(tool.name)) {
        names.add(tool.name);
        tools.push({
          name: tool.name,
          title: shownText(tool.title ?? tool.annotations?.title, 128),
          // The Apps SDK's status text while a call runs and after, as ChatGPT, Codex and Grok Bot show it.
          invoking: shownText(metaText(tool._meta, INVOKING), 64),
          invoked: shownText(metaText(tool._meta, INVOKED), 64),
          description: tool.description ?? "",
          inputSchema: tool.inputSchema,
        });
      }
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return tools;
}

/**
 * The server's title and icon from its metadata, as ChatGPT shows an app's name and icon on its
 * calls. An icon is kept as a `data:` URL: one the server sends so, or for a remote server
 * one fetched from its address without credentials, from its own origin or a public one, as
 * `serverFetch` allows. A local program's icon at an address is not fetched, so the host reaches no
 * address a program in the agent's computer names. An icon kept before is not fetched again. A
 * relative icon address is read against the endpoint the member gave (`endpoint`, from the vault),
 * as the server means it, not the origin the record keeps.
 */
async function shownAs(
  record: McpServerRecord,
  client: Client,
  endpoint: string | null,
): Promise<Pick<McpServerRecord, "title" | "icon">> {
  const info = client.getServerVersion();
  return {
    title: shownText(info?.title, 64),
    icon:
      record.icon ??
      (await iconOf(
        info?.icons?.find(({ theme }) => theme !== "dark")?.src,
        record,
        endpoint,
      )),
  };
}

/** How long fetching a server's icon may take. */
const ICON_TIMEOUT_MS = 5_000;
const ICON_TYPES = /^image\/(png|jpeg|webp|gif|svg\+xml)$/;
const DATA_ICON = /^data:(image\/[a-z+]+);base64,([A-Za-z0-9+/]*={0,2})$/;

/**
 * The icon at `src` as a `data:` URL, when it is an image of an allowed type whose bytes are that
 * type, of at most `MAX_ICON_BYTES`. One at an address is fetched only for a remote server, with no
 * credentials: none of the member's headers, an address with a user name or password refused, and
 * a redirect not followed, so the request never goes on to another address. Its status, type and
 * declared size are checked before its body is read, and the read stops once the body passes the
 * limit.
 */
async function iconOf(
  src: string | undefined,
  record: McpServerRecord,
  endpoint: string | null,
): Promise<string | undefined> {
  if (src === undefined) return undefined;
  const data = DATA_ICON.exec(src);
  if (data) {
    const [, type = "", base64 = ""] = data;
    return base64.length <= Math.ceil(MAX_ICON_BYTES / 3) * 4
      ? iconData(type, Buffer.from(base64, "base64"))
      : undefined;
  }
  if (record.transport.type !== "http") return undefined;
  try {
    // Without the endpoint's credentials, query or fragment, which a relative address would carry.
    const base = new URL(endpoint ?? record.transport.url);
    base.username = "";
    base.password = "";
    base.search = "";
    base.hash = "";
    const url = new URL(src, base);
    if (url.username !== "" || url.password !== "") return undefined;
    const response = await serverFetch(record.transport.url, new Secret({}))(
      url,
      {
        redirect: "manual",
        signal: AbortSignal.timeout(ICON_TIMEOUT_MS),
      },
    );
    const type = response.headers.get("content-type")?.split(";")[0]?.trim();
    // Refused before the body is read: a failure, a type not allowed, or a declared size past
    // the limit (code review 2).
    const declared = Number(response.headers.get("content-length") ?? 0);
    if (
      !response.ok ||
      type === undefined ||
      !ICON_TYPES.test(type) ||
      declared > MAX_ICON_BYTES ||
      response.body === null
    ) {
      await response.body?.cancel();
      return undefined;
    }
    const bytes = await atMost(response.body, MAX_ICON_BYTES);
    return bytes && iconData(type, bytes);
  } catch {
    // An icon that cannot be fetched leaves the server without one; it connects all the same.
    return undefined;
  }
}

/**
 * Whether `text` is an SVG document: after a byte order mark, white space, an XML declaration,
 * comments and a doctype, its first element is `<svg`. One pass that only moves forward, each step
 * an `indexOf` from where the last ended, so no text can make it backtrack (code review 2). The
 * icon is shown in an `<img>`, where an SVG runs no script and loads nothing, as the SVG spec's
 * secure static mode says; MCP asks clients to support SVG icons beside PNG and JPEG.
 */
function isSvg(text: string): boolean {
  let at = text.startsWith("\uFEFF") ? 1 : 0;
  for (;;) {
    while (/\s/.test(text.charAt(at))) at++;
    const head = text.slice(at, at + 9).toLowerCase();
    const part = PROLOG.find(([open]) => head.startsWith(open));
    if (part === undefined) return /^<svg[\s>/]/i.test(text.slice(at, at + 5));
    const [open, close] = part;
    const end = text.indexOf(close, at + open.length);
    // An unclosed declaration, comment or doctype is no SVG.
    if (end === -1) return false;
    at = end + close.length;
  }
}

/** What may come before an SVG's `<svg>` element: each opener with its closer. */
const PROLOG = [
  ["<?xml", "?>"],
  ["<!--", "-->"],
  ["<!doctype", ">"],
] as const;

/** `bytes` as a `data:` URL of `type`, when the type is allowed and the bytes are of it. */
function iconData(type: string, bytes: Buffer): string | undefined {
  const fits =
    ICON_TYPES.test(type) &&
    bytes.length <= MAX_ICON_BYTES &&
    (type === "image/svg+xml"
      ? isSvg(bytes.toString("utf8"))
      : imageType(bytes) === type);
  return fits ? `data:${type};base64,${bytes.toString("base64")}` : undefined;
}

const INVOKING = "openai/toolInvocation/invoking";
const INVOKED = "openai/toolInvocation/invoked";

/** A text in a tool's `_meta`, or undefined. */
function metaText(meta: unknown, key: string): string | undefined {
  const value = isRecord(meta) ? meta[key] : undefined;
  return typeof value === "string" ? value : undefined;
}

/** A server's text to show, its white space collapsed and cut at `max`; undefined when empty. */
function shownText(text: string | undefined, max: number): string | undefined {
  const shown = text?.replace(/\s+/g, " ").trim().slice(0, max).trim();
  return shown ? shown : undefined;
}

/** A tool's name in words, as Hermes words an MCP call's action: `search_issues` is "Search issues". */
function inWords(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[\s_.-]+/g, " ")
    .trim()
    .toLowerCase()
    .slice(0, 128);
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : name;
}

type Part = Record<string, unknown>;

function contentOf(result: object): Part[] {
  return "content" in result && Array.isArray(result.content)
    ? result.content
    : [];
}

/** A content part's text, if it is text or a resource with text. */
function partText(part: Part): string | undefined {
  if (part.type === "text") return String(part.text);
  const resource = part.resource as Part | undefined;
  if (part.type === "resource" && typeof resource?.text === "string")
    return resource.text;
  return undefined;
}

/** A call stopped at a limit in the foreground, which only a call kept there at the cap reaches. */
function stoppedAtLimit(
  stopped: { by: "idle_limit" | "time_limit"; dispatched: boolean },
  idleMs: number,
): ToolOutcome {
  const after = stopped.dispatched ? CANCELLED : NOT_SENT;
  const idle = duration(idleMs);
  const limit = duration(CALL_LIMIT_MS);
  // The runner's account goes outside the result, of which there is none.
  return stopped.by === "idle_limit"
    ? {
        ...failed(
          `Stopped: no answer or progress from the server for ${idle}.`,
        ),
        forModel: "",
        note: `The call was stopped because the server sent no answer or progress for ${idle}, its idle limit. ${after}`,
      }
    : {
        ...failed(`Stopped after ${limit}, its time limit.`),
        forModel: "",
        note: `The call was stopped after ${limit}, its time limit. ${after}`,
      };
}

/** A tool's result as the model and the user get it, with the runner's line after a failure. */
function resultOf(result: object): ToolOutcome {
  const whole = originalOf(result);
  const text = textOf(result);
  if ("isError" in result && result.isError === true)
    return {
      ...failed("The server reported an error."),
      forModel: whole,
      // The runner's status, outside the server's own text.
      note: "The call failed: the server reported an error, in the words of the call's output.",
      output: text,
    };
  return { forModel: whole, output: text, result: lines(text), error: null };
}

/**
 * A tool result whole, for the model, before anything is turned into a label: its text when every
 * part is text, else the JSON of its content (or of its structured content when it has none).
 */
function originalOf(result: object): string {
  const content = contentOf(result);
  if (content.length === 0 && "structuredContent" in result)
    return JSON.stringify(result.structuredContent);
  const texts = content.map(partText);
  return texts.every((text) => text !== undefined)
    ? texts.join("\n")
    : JSON.stringify(content);
}

/** A tool result as text for the member: what is not text is named, not shown. */
function textOf(result: object): string {
  const content = contentOf(result);
  if (content.length === 0 && "structuredContent" in result)
    return JSON.stringify(result.structuredContent);
  return content
    .map((part) => {
      const text = partText(part);
      if (text !== undefined) return text;
      const uri = part.uri ?? (part.resource as Part | undefined)?.uri;
      return uri === undefined
        ? `[${String(part.type)} not shown]`
        : `[resource ${String(uri)}]`;
    })
    .join("\n");
}

/** The error and its causes. */
function chain(error: unknown): unknown[] {
  const found: unknown[] = [];
  for (
    let e = error;
    e !== undefined && found.length < 10;
    e = (e as Error)?.cause
  )
    found.push(e);
  return found;
}

/**
 * Streamable HTTP whose request fails when the server's event stream for it ends before the
 * answer, as with the AI SDK's client before: the SDK alone leaves the request waiting for good.
 */
class HttpTransport extends StreamableHTTPClientTransport {
  override send(message: JSONRPCMessage, options?: TransportSendOptions) {
    // A call's request goes with the call's abort, so its stop ends its HTTP exchange, a send of it
    // again after a 401 and a resumption of its stream (`callSignal`).
    const requestSignal =
      options?.requestSignal ??
      (isJSONRPCRequest(message) ? callSignal.getStore() : undefined);
    return super.send(message, {
      ...options,
      ...(requestSignal !== undefined && { requestSignal }),
      onRequestStreamEnd: () => {
        options?.onRequestStreamEnd?.();
        // An answer that came first has settled the request, which then ignores this one.
        if (isJSONRPCRequest(message))
          this.onmessage?.({
            jsonrpc: "2.0",
            id: message.id,
            error: {
              code: -32000,
              message: "The server's stream ended before its answer.",
              data: STREAM_ENDED,
            },
          });
      },
    });
  }
}

/**
 * The fetch of the older SSE transport, whose sends the SDK makes with the connection's abort
 * alone: a call's request, also when sent again after a 401, goes with the call's abort too
 * (`callSignal`), so a stopped call is not sent again.
 */
function withCallSignal(
  fetch: typeof globalThis.fetch,
): typeof globalThis.fetch {
  return (input, init) => {
    const call = callSignal.getStore();
    if (call === undefined) return fetch(input, init);
    const signal = init?.signal ? AbortSignal.any([init.signal, call]) : call;
    return fetch(input, { ...init, signal });
  };
}

/**
 * A client connected over `transport` within CONNECT_TIMEOUT_MS, the transport's start included;
 * past it, or on a failure, the transport is closed, which ends a request still under way. The
 * transport itself, because the SDK hands it to the client only once the protocol version is
 * settled.
 */
async function connectWithin(
  clock: Clock,
  client: Client,
  transport: Transport,
): Promise<Client> {
  try {
    await withinTime(clock, client.connect(transport));
    exactProgress(transport);
    return client;
  } catch (error) {
    await transport.close().catch(() => {});
    throw error;
  }
}

/** `work`, or a rejection once CONNECT_TIMEOUT_MS passed on the runner's clock. */
async function withinTime<T>(clock: Clock, work: Promise<T>): Promise<T> {
  let cancel = () => {};
  const timedOut = new Promise<never>((_, reject) => {
    cancel = clock.setTimeout(
      () => reject(new Error(`no answer in ${CONNECT_TIMEOUT_MS} ms`)),
      CONNECT_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([work, timedOut]);
  } finally {
    cancel();
  }
}

/**
 * Lets through only progress whose token is a number, as each token the SDK sends is: the SDK
 * finds a request by `Number(token)`, so a string such as "07" would count as progress of the
 * request whose token is 7.
 */
function exactProgress(transport: Transport): void {
  const deliver = transport.onmessage;
  transport.onmessage = (message, extra) => {
    if (
      "method" in message &&
      message.method === "notifications/progress" &&
      typeof message.params?.progressToken !== "number"
    )
      return;
    deliver?.(message, extra);
  };
}

/** `promise`, or a rejection with the signal's reason once `signal` aborts, whichever comes first. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

/** Whether two issuers are the same, allowing one trailing `/` as the SDK does. */
function sameIssuer(a: string, b: string): boolean {
  return a.replace(/\/$/, "") === b.replace(/\/$/, "");
}

/** The HTTP status the server answered with, if the error came from one. */
function statusOf(error: unknown): number | undefined {
  return chain(error).find((e) => e instanceof SdkHttpError)?.status;
}

/**
 * Whether, for a server that signs in with OAuth, only a new sign-in can go on: the SDK or the
 * runner said so, a refresh failed at the authorization server, or a 401 came after a refresh.
 */
function needsSignIn(error: unknown): boolean {
  return (
    statusOf(error) === 401 ||
    chain(error).some(
      (e) =>
        e instanceof NeedsSignIn ||
        e instanceof UnauthorizedError ||
        e instanceof OAuthError,
    )
  );
}

/** Why a connection failed, in words safe to show: never the server's own text. */
function reasonOf(error: unknown, record: McpServerRecord): string {
  const errors = chain(error);
  if (errors.some((e) => e instanceof LostSecrets)) return LOST;
  if (errors.some((e) => e instanceof InternalAddressError))
    return "The server sent the host to an internal address, which the host refuses.";
  const status = statusOf(error);
  if (status === 401 && record.transport.type === "http")
    return "The server did not accept the request headers (HTTP 401).";
  if (status !== undefined) return `The server answered with HTTP ${status}.`;
  if (record.transport.type === "stdio")
    return "The program ended or did not answer; run it in the agent's computer to see why.";
  return "The host could not reach the server.";
}

function signInFailed(record: McpServerRecord, error: unknown): RequestError {
  console.error(
    `MCP sign-in for ${record.id} failed: ${describe(error, record)}`,
  );
  return new RequestError(
    "sign_in_failed",
    chain(error).some((e) => e instanceof InternalAddressError)
      ? "A sign-in address from the server is internal, which the host refuses."
      : "The host could not sign in with the server's authorization server.",
  );
}

/**
 * An error for the host's log: its class, its HTTP status if any and the server's origin, never its
 * message or causes, which may hold the server's whole address or its words.
 */
function describe(error: unknown, record: McpServerRecord): string {
  const status = statusOf(error);
  return [
    error instanceof Error ? error.name : typeof error,
    ...(status === undefined ? [] : [`HTTP ${status}`]),
    ...(record.transport.type === "http" ? [record.transport.url] : []),
  ].join(", ");
}
