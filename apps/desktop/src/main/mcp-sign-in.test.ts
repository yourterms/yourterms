import type {
  ClientMethod,
  ClientParams,
  McpServer,
} from "@yourterms/protocol";
import { errorCodes } from "@yourterms/protocol";
import { expect, test } from "vitest";
import type { RunnerReply } from "../preload/bridge.ts";
import { mcpSignIn, OWN_CLIENT_PORT } from "./mcp-sign-in.ts";

function server(oauthClientId: string | null): McpServer {
  return {
    id: "srv",
    agentId: "agent",
    name: "notes",
    transport: {
      type: "http",
      url: "https://mcp.example/mcp",
      headerNames: [],
      oauthClientId,
    },
    icon: null,
    state: "needs_sign_in",
    error: null,
    tools: [],
    createdAt: 0,
  };
}

/**
 * A host that answers the sign-in requests as the protocol says: the authorization URL carries the
 * redirect it was given, or `redirectTo` when a test needs another. Records the callback relayed.
 */
function fakeHost(
  options: {
    oauthClientId?: string;
    redirectTo?: string;
    callback?: "refuse" | "failed";
  } = {},
) {
  const relayed: ClientParams<"mcpServer/signInCallback">[] = [];
  const request = async <M extends ClientMethod>(
    method: M,
    params: ClientParams<M>,
  ): Promise<RunnerReply<M>> => {
    const result = (value: unknown) =>
      ({ outcome: "result", result: value }) as RunnerReply<M>;
    if (method === "mcpServer/list")
      return result({ servers: [server(options.oauthClientId ?? null)] });
    if (method === "mcpServer/signIn") {
      const { redirectUri } = params as ClientParams<"mcpServer/signIn">;
      const url = new URL("https://auth.example/authorize");
      url.searchParams.set("redirect_uri", options.redirectTo ?? redirectUri);
      url.searchParams.set("state", "state-1");
      return result({ authorizationUrl: url.href });
    }
    relayed.push(params as ClientParams<"mcpServer/signInCallback">);
    if (options.callback === "refuse")
      return {
        outcome: "error",
        error: { code: errorCodes.sign_in_failed, message: "no" },
      } as RunnerReply<M>;
    return result({
      server: {
        ...server(null),
        state: options.callback === "failed" ? "failed" : "connected",
      },
    });
  };
  return { request, relayed };
}

/** A browser whose provider sends it straight back to the redirect with `query`. */
function browser(query: string) {
  const opened: string[] = [];
  const openBrowser = async (url: string) => {
    opened.push(url);
    const back = new URL(new URL(url).searchParams.get("redirect_uri") ?? "");
    back.search = query;
    void fetch(back);
  };
  return { opened, openBrowser };
}

test("relays the redirect's code, state and iss to the host, and the listener takes no second request", async () => {
  const host = fakeHost();
  const page = browser(
    "code=code-1&state=state-1&iss=https%3A%2F%2Fauth.example",
  );
  const outcome = await mcpSignIn({
    request: host.request,
    openBrowser: page.openBrowser,
  })("agent", "srv");

  expect(outcome).toBe("signedIn");
  expect(host.relayed).toEqual([
    {
      serverId: "srv",
      code: "code-1",
      state: "state-1",
      iss: "https://auth.example",
    },
  ]);
  const redirect =
    new URL(page.opened[0] ?? "").searchParams.get("redirect_uri") ?? "";
  expect(redirect).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  await expect(fetch(redirect)).rejects.toThrow();
});

test("a member's own OAuth client signs in on the fixed port it registered", async () => {
  const host = fakeHost({ oauthClientId: "own" });
  const page = browser("code=code-1&state=state-1");
  expect(
    await mcpSignIn({ request: host.request, openBrowser: page.openBrowser })(
      "agent",
      "srv",
    ),
  ).toBe("signedIn");
  expect(new URL(page.opened[0] ?? "").searchParams.get("redirect_uri")).toBe(
    `http://127.0.0.1:${OWN_CLIENT_PORT}/callback`,
  );
  expect(host.relayed[0]?.iss).toBeNull();
});

test.each([
  {
    name: "an error instead of a code",
    query: "error=access_denied&state=state-1",
  },
  { name: "another sign-in's state", query: "code=code-1&state=other" },
])("a redirect with $name is not relayed", async ({ query }) => {
  const host = fakeHost();
  const page = browser(query);
  expect(
    await mcpSignIn({ request: host.request, openBrowser: page.openBrowser })(
      "agent",
      "srv",
    ),
  ).toBe("notFinished");
  expect(host.relayed).toEqual([]);
});

test("an authorization URL that would not come back to the app is not opened", async () => {
  const host = fakeHost({ redirectTo: "https://elsewhere.example/callback" });
  const page = browser("code=code-1&state=state-1");
  expect(
    await mcpSignIn({ request: host.request, openBrowser: page.openBrowser })(
      "agent",
      "srv",
    ),
  ).toBe("badRedirect");
  expect(page.opened).toEqual([]);
});

// A sign-in the host took whose connection then failed resolved as signed in, so Reconnect showed no
// error while the request stayed open.
test("a sign-in whose connection did not connect comes back as not connected", async () => {
  const host = fakeHost({ callback: "failed" });
  const page = browser("code=code-1&state=state-1");
  expect(
    await mcpSignIn({ request: host.request, openBrowser: page.openBrowser })(
      "agent",
      "srv",
    ),
  ).toBe("notConnected");
});

test("the host's refusal comes back with its code", async () => {
  const host = fakeHost({ callback: "refuse" });
  const page = browser("code=code-1&state=state-1");
  expect(
    await mcpSignIn({ request: host.request, openBrowser: page.openBrowser })(
      "agent",
      "srv",
    ),
  ).toBe(`refused:${errorCodes.sign_in_failed}`);
});
