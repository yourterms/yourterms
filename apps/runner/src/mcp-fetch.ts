// How the host reaches a remote MCP server and its sign-in addresses: a fetch that refuses an
// internal address unless the member typed it, so a remote server cannot point the host's requests
// inward.
// The member's server URL is opened on purpose, internal or not; every other address comes from
// the server (its authorization server, token and registration addresses, redirects) and is
// refused when it is internal. The check is made on the address each connection actually goes to,
// so a name that resolves to an internal address is refused too, also on a second lookup.
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";
import { MAX_LINE_BYTES } from "@yourterms/protocol";
import type { Secret } from "./vault.ts";

/**
 * The most bytes one MCP message from a server may take over HTTP; past it the message fails, so a
 * server cannot make the host hold an unbounded body. The protocol's line bound (16 MiB), which the
 * stdio transport's line reader applies too (mcp-stdio.ts).
 */
const MAX_MESSAGE_BYTES = MAX_LINE_BYTES;

/** A server tried to send the host to an internal address. */
export class InternalAddressError extends Error {}

const internal = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], // this network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT, which tailnets use
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // protocol assignments
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["224.0.0.0", 3], // multicast, reserved and broadcast
] as const)
  internal.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::", 127], // unspecified and loopback
  ["::ffff:0:0", 96], // IPv4-mapped: refused whatever the IPv4 address
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["ff00::", 8], // multicast
] as const)
  internal.addSubnet(network, prefix, "ipv6");

/** Whether an IP address is on this machine, the office network or the tailnet. */
function isInternalIp(address: string): boolean {
  const family = isIP(address);
  return (
    family !== 0 && internal.check(address, family === 4 ? "ipv4" : "ipv6")
  );
}

/** Whether a URL's host is internal, by its address or by what its name resolves to now. */
export async function isInternalUrl(url: URL): Promise<boolean> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) !== 0) return isInternalIp(host);
  const addresses = await new Promise<LookupAddress[]>((resolve, reject) =>
    dnsLookup(host, { all: true }, (error, found) =>
      error ? reject(error) : resolve(found),
    ),
  );
  return addresses.some(({ address }) => isInternalIp(address));
}

/** Resolves a name as Node does, failing when any of its addresses is internal. */
const publicOnly: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "", 4);
    const refused = addresses.find(({ address }) => isInternalIp(address));
    if (refused !== undefined)
      return callback(
        new InternalAddressError(`${hostname} is an internal address.`),
        "",
        4,
      );
    if (options.all) return callback(null, addresses as never);
    const [first] = addresses;
    if (first === undefined) return callback(new Error("no address"), "", 4);
    callback(null, first.address, first.family);
  });
};

/**
 * The body's bytes, none for no body, or undefined once they pass `max`, which stops reading and
 * cancels it.
 */
export async function atMost(
  body: ReadableStream<Uint8Array> | null,
  max: number,
): Promise<Buffer | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body ?? []) {
    size += chunk.length;
    // Leaving the loop cancels the stream.
    if (size > max) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * A server's address as it is shown and stored outside the vault: its origin alone, because the
 * user name, password, path and query may each carry a key.
 */
export function displayUrl(url: string): string {
  return new URL(url).origin;
}

/** The address without its user name and password, for OAuth discovery, whose URLs reach the browser. */
export function withoutUserinfo(url: string): string {
  const bare = new URL(url);
  bare.username = "";
  bare.password = "";
  return bare.href;
}

/** One request of a fetch, redirects included. */
type Hop = {
  url: URL;
  method: string;
  headers: Headers;
  body: RequestInit["body"];
};

/**
 * A fetch for one server: requests to the member's `serverUrl` origin go as asked, with the
 * member's `headers` added; every other origin must be public. Redirects are followed by hand so
 * each hop is checked, and no credential follows one to another origin.
 */
export function serverFetch(
  serverUrl: string,
  headers: Secret<Record<string, string>>,
): typeof fetch {
  const origin = new URL(serverUrl).origin;
  return async (input, init = {}) => {
    let hop: Hop = {
      url: new URL(input instanceof Request ? input.url : input),
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body: init.body,
    };
    for (let count = 0; ; count++) {
      const own = hop.url.origin === origin;
      const sent = own ? withHeaders(hop, headers) : hop;
      const response = await fetchOnce(sent, init.signal, own);
      const next = redirect(response, hop, init.redirect ?? "follow", count);
      if (next === null) return response;
      await response.body?.cancel();
      hop = next;
    }
  };
}

/** The hop with the member's headers added where it has none of the same name. */
function withHeaders(hop: Hop, headers: Secret<Record<string, string>>): Hop {
  const sent = new Headers(hop.headers);
  for (const [name, value] of Object.entries(headers.reveal()))
    if (!sent.has(name)) sent.set(name, value);
  return { ...hop, headers: sent };
}

/** The request a redirect leads to, as fetch makes it, or null when the response is the answer. */
function redirect(
  response: Response,
  hop: Hop,
  mode: RequestRedirect,
  count: number,
): Hop | null {
  const location = response.headers.get("location");
  const { status } = response;
  if (status < 300 || status > 399 || location === null || mode === "manual")
    return null;
  if (mode === "error" || count === 10)
    throw new TypeError(`The server redirected to ${location}.`);
  const toGet =
    status === 303 ||
    ((status === 301 || status === 302) && hop.method === "POST");
  const url = new URL(location, hop.url);
  const headers = new Headers(hop.headers);
  if (toGet) headers.delete("content-type");
  if (url.origin !== hop.url.origin) headers.delete("authorization");
  return {
    url,
    method: toGet ? "GET" : hop.method,
    headers,
    body: toGet ? undefined : hop.body,
  };
}

/** One HTTP request without following redirects; `trusted` lets it reach an internal address. */
async function fetchOnce(
  { url, method, headers, body }: Hop,
  signal: AbortSignal | null | undefined,
  trusted: boolean,
): Promise<Response> {
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new TypeError(`${url.protocol} is not http or https.`);
  const literal = url.hostname.replace(/^\[|\]$/g, "");
  if (!trusted && isInternalIp(literal))
    throw new InternalAddressError(`${url.host} is an internal address.`);
  if (
    body != null &&
    typeof body !== "string" &&
    !(body instanceof URLSearchParams)
  )
    throw new TypeError("Only text bodies are sent.");
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const outgoing = request(
      url,
      {
        method,
        headers: Object.fromEntries(headers),
        ...(signal != null && { signal }),
        ...(!trusted && { lookup: publicOnly }),
      },
      (incoming) => {
        const received = new Headers();
        for (let i = 0; i < incoming.rawHeaders.length; i += 2)
          received.append(
            incoming.rawHeaders[i] as string,
            incoming.rawHeaders[i + 1] as string,
          );
        const status = incoming.statusCode ?? 500;
        const empty = method === "HEAD" || [204, 205, 304].includes(status);
        if (empty) incoming.resume();
        const events = /^text\/event-stream/i.test(
          received.get("content-type") ?? "",
        );
        resolve(
          new Response(
            empty
              ? null
              : (
                  Readable.toWeb(incoming) as ReadableStream<Uint8Array>
                ).pipeThrough(bounded(events)),
            { status, statusText: incoming.statusMessage, headers: received },
          ),
        );
      },
    );
    outgoing.on("error", reject);
    outgoing.end(body == null ? undefined : String(body));
  });
}

/**
 * Fails a body once more than MAX_MESSAGE_BYTES of one message have come: in an event stream each
 * event, which a blank line ends, else the whole body. A stream whose lines end in a bare CR has no
 * blank line by this count, so it is bounded whole.
 */
function bounded(events: boolean): TransformStream<Uint8Array, Uint8Array> {
  /** The bytes of the message so far. */
  let bytes = 0;
  /** The previous chunk's last two bytes, for a blank line split between chunks. */
  let tail = Buffer.alloc(0);
  return new TransformStream({
    transform(chunk, controller) {
      let over = false;
      if (events) {
        const seen = Buffer.concat([tail, chunk]);
        // Each event that ends in this chunk is checked whole before the count starts again.
        let from = tail.length;
        for (const end of blankLineEnds(seen)) {
          over ||= bytes + end - from > MAX_MESSAGE_BYTES;
          bytes = 0;
          from = end;
        }
        bytes += seen.length - from;
        tail = seen.subarray(-2);
      } else bytes += chunk.length;
      if (over || bytes > MAX_MESSAGE_BYTES)
        controller.error(
          new Error("The server sent a message longer than 16 MiB."),
        );
      else controller.enqueue(chunk);
    },
  });
}

/** Where each blank line in `bytes` ends: after `\n\n` or `\n\r\n`. */
function* blankLineEnds(bytes: Buffer): Generator<number> {
  for (let at = bytes.indexOf(10); at !== -1; at = bytes.indexOf(10, at + 1)) {
    if (bytes[at + 1] === 10) yield at + 2;
    else if (bytes[at + 1] === 13 && bytes[at + 2] === 10) yield at + 3;
  }
}
