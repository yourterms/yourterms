// The agent host's address for the agents view: `--host=<address:port>` on the command line, else
// the one the member saved, kept in the app's user data.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { app } from "electron";

export type HostAddress = { host: string; port: number };

/**
 * Reads `<host>:<port>`, with an IPv6 host in brackets (`[fd7a::1]:4711`); null for anything else.
 * The text comes from the member or the command line.
 */
export function parseHostAddress(text: string): HostAddress | null {
  const match = /^(?:\[([0-9a-fA-F:.]+)\]|([^\s:[\]/]+)):(\d{1,5})$/.exec(
    text.trim(),
  );
  const host = match?.[1] ?? match?.[2];
  const port = Number(match?.[3]);
  if (host === undefined || !(port >= 1 && port <= 65535)) return null;
  return { host, port };
}

/** `<host>:<port>` as the member reads and types it. */
export function formatHostAddress({ host, port }: HostAddress): string {
  return host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
}

const savedFile = () => path.join(app.getPath("userData"), "host.json");

/** The address to start with: `--host`, else the saved one; null when neither is set or valid. */
export function initialHostAddress(): HostAddress | null {
  if (app.commandLine.hasSwitch("host")) {
    const address = parseHostAddress(app.commandLine.getSwitchValue("host"));
    if (address) return address;
    console.error("host: --host is not <address:port>; using the saved one");
  }
  try {
    const saved: unknown = JSON.parse(readFileSync(savedFile(), "utf8"));
    const text = (saved as { address?: unknown } | null)?.address;
    return typeof text === "string" ? parseHostAddress(text) : null;
  } catch {
    return null; // none saved yet, or a file the app did not write
  }
}

export function saveHostAddress(address: HostAddress): void {
  writeFileSync(
    savedFile(),
    `${JSON.stringify({ address: formatHostAddress(address) })}\n`,
  );
}
