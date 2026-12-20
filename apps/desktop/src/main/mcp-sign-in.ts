// The browser sign-in to an agent's MCP server, relayed as Hermes Desktop does for a remote backend
// (packages/protocol/README.md, "Sign-in"). The host keeps the
// PKCE verifier, exchanges the code and keeps the tokens; the app only opens a one-shot listener on
// the loopback address, opens the system browser at the host's authorization URL, and relays what
// the browser brings back. No token reaches this machine.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { ClientMethod, ClientParams } from "@yourterms/protocol";
import type { McpSignInFailure, RunnerReply } from "../preload/bridge.ts";
import { isWebLink } from "./links.ts";

/**
 * The port the app listens on for a member's own OAuth client, whose redirect URI they register
 * with the provider as `http://127.0.0.1:47155/callback`. Other sign-ins take a free port.
 */
export const OWN_CLIENT_PORT = 47155;
/** How long the app waits for the browser, as Hermes does. */
const WAIT_MS = 5 * 60_000;

type Request = <M extends ClientMethod>(
  method: M,
  params: ClientParams<M>,
) => Promise<RunnerReply<M>>;

/** What became of a sign-in: done, or why not. */
type McpSignInOutcome = "signedIn" | McpSignInFailure;

/**
 * `startMcpSignIn(agentId, serverId)` on the host link `request`, opening pages with
 * `openBrowser`. A new sign-in ends the one in progress, as the host replaces its attempt.
 */
export function mcpSignIn({
  request,
  openBrowser,
}: {
  request: Request;
  openBrowser: (url: string) => Promise<void>;
}) {
  let endCurrent = () => {};

  return async function startMcpSignIn(
    agentId: string,
    serverId: string,
  ): Promise<McpSignInOutcome> {
    endCurrent();
    const listed = await request("mcpServer/list", { agentId });
    if (listed.outcome !== "result") return failure(listed);
    const server = listed.result.servers.find((s) => s.id === serverId);
    const ownClient =
      server?.transport.type === "http" &&
      server.transport.oauthClientId !== null;
    const listener = await listen(ownClient ? OWN_CLIENT_PORT : 0).catch(
      () => null,
    );
    if (listener === null) return "noListener";
    endCurrent = listener.end;
    try {
      return await relay(serverId, listener);
    } finally {
      listener.end();
    }
  };

  /** Asks the host to start, opens the browser and relays what it brings back. */
  async function relay(
    serverId: string,
    listener: Awaited<ReturnType<typeof listen>>,
  ): Promise<McpSignInOutcome> {
    const started = await request("mcpServer/signIn", {
      serverId,
      redirectUri: listener.redirectUri,
    });
    if (started.outcome !== "result") return failure(started);
    const authorization = new URL(started.result.authorizationUrl);
    // Only a page that comes back to this listener is opened.
    if (
      !isWebLink(authorization.href) ||
      authorization.searchParams.get("redirect_uri") !== listener.redirectUri
    )
      return "badRedirect";
    await openBrowser(authorization.href);
    const back = await listener.callback;
    const code = back?.get("code");
    const state = back?.get("state");
    if (!code || !state || state !== authorization.searchParams.get("state"))
      return "notFinished";
    const finished = await request("mcpServer/signInCallback", {
      serverId,
      code,
      state,
      iss: back?.get("iss") || null,
    });
    if (finished.outcome !== "result") return failure(finished);
    return finished.result.server.state === "connected"
      ? "signedIn"
      : "notConnected";
  }
}

function failure(reply: RunnerReply<ClientMethod>): McpSignInFailure {
  return reply.outcome === "error" ? `refused:${reply.error.code}` : "notSent";
}

/**
 * A listener on 127.0.0.1 that takes one request to `/callback`, answers the browser and closes.
 * `callback` settles with its query, or null when it ends first: replaced, or after `WAIT_MS`.
 */
async function listen(port: number) {
  const done = Promise.withResolvers<URLSearchParams | null>();
  const server = createServer((request, response) => {
    const at = new URL(request.url ?? "/", "http://127.0.0.1");
    if (at.pathname !== "/callback") {
      response.writeHead(404).end();
      return;
    }
    const finished = at.searchParams.has("code");
    response
      .writeHead(200, { "content-type": "text/html; charset=utf-8" })
      .end(
        `<!doctype html><title>YourTerms</title><p>${
          finished
            ? "Signed in. You can close this tab and go back to YourTerms."
            : "The sign-in was not finished. You can close this tab and try again in YourTerms."
        }</p>`,
      );
    done.resolve(at.searchParams);
    end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const timer = setTimeout(() => done.resolve(null), WAIT_MS);
  function end() {
    clearTimeout(timer);
    done.resolve(null);
    server.close();
  }
  const { port: bound } = server.address() as AddressInfo;
  return {
    redirectUri: `http://127.0.0.1:${bound}/callback`,
    callback: done.promise,
    end,
  };
}
