// Where the runner keeps its data and where clients reach it. One runner per operating-system user:
// its home directory is in the user's own data folder and only the user can open it. The agent
// host is also reached over TCP.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { BlockList, isIPv4 } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/**
 * The runner's home: its database, log and (on macOS and Linux) its socket. YOURTERMS_RUNNER_HOME,
 * an absolute path, replaces it on every system, such as for a test's own runner.
 */
export function runnerHome(): string {
  const override = process.env.YOURTERMS_RUNNER_HOME;
  if (override) {
    if (!isAbsolute(override))
      throw new Error("YOURTERMS_RUNNER_HOME must be an absolute path.");
    return override;
  }
  const home = homedir();
  switch (process.platform) {
    case "darwin":
      return join(
        home,
        "Library",
        "Application Support",
        "YourTerms",
        "runner",
      );
    case "win32":
      return join(
        process.env.LOCALAPPDATA ?? join(home, "AppData", "Local"),
        "YourTerms",
        "runner",
      );
    default:
      return join(
        process.env.XDG_DATA_HOME ?? join(home, ".local", "share"),
        "yourterms",
        "runner",
      );
  }
}

/**
 * A Unix socket inside the home on macOS and Linux, so the home's permissions guard it. Windows
 * has no socket files: a named pipe, named after the home so each user gets their own.
 */
export function runnerSocketPath(home: string): string {
  if (process.platform === "win32") {
    const key = createHash("sha256").update(home).digest("hex").slice(0, 16);
    return `\\\\.\\pipe\\yourterms-runner-${key}`;
  }
  return join(home, "runner.sock");
}

/**
 * The vault's key file the owner set in YOURTERMS_VAULT_KEY_FILE, an absolute path, such as one
 * their key tool provides; undefined keeps the generated key in the home (vault.ts).
 */
export function vaultKeyFile(env: NodeJS.ProcessEnv): string | undefined {
  const path = env.YOURTERMS_VAULT_KEY_FILE;
  // Only an absent variable keeps the generated key: an empty one is a setting gone wrong.
  if (path === undefined) return undefined;
  if (!isAbsolute(path))
    throw new Error("YOURTERMS_VAULT_KEY_FILE must be an absolute path.");
  return path;
}

/** Where the agent host listens for apps over TCP: loopback, and the machine's private address if set. */
export type HostListen = { port: number; addresses: string[] };

/** The private ranges: RFC 1918's, and carrier-grade NAT's, which tailnets such as Tailscale's use. */
const privateRanges = new BlockList();
for (const [network, prefix] of [
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["100.64.0.0", 10],
] as const)
  privateRanges.addSubnet(network, prefix, "ipv4");

/** The file in the home that keeps the port the host's first start got from the system. */
export function hostPortPath(home: string): string {
  return join(home, "port");
}

/**
 * The agent host's TCP listeners: the port its first start saved in the home, or 0 to have the
 * system pick one, on loopback and, per machine, YOURTERMS_HOST_INTERFACE (a private address,
 * docs/install.md). The host asks for no sign-in, so a public address is refused.
 */
export function hostListen(env: NodeJS.ProcessEnv, home: string): HostListen {
  const saved = hostPortPath(home);
  const port = existsSync(saved) ? Number(readFileSync(saved, "utf8")) : 0;
  const addresses = ["127.0.0.1"];
  const address = env.YOURTERMS_HOST_INTERFACE;
  if (address) {
    if (!isIPv4(address) || !privateRanges.check(address, "ipv4"))
      throw new Error(
        "YOURTERMS_HOST_INTERFACE must be a private IPv4 address of this machine, in 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16 or 100.64.0.0/10, because the host asks for no sign-in.",
      );
    addresses.push(address);
  }
  return { port, addresses };
}

/** Creates the home if needed and makes it reachable by its owner only. */
export function prepareHome(home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  // mkdir leaves an existing folder as it is and applies the umask to a new one; set it outright.
  chmodSync(home, 0o700);
}
