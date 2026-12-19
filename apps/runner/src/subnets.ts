// Where each agent's Docker network takes its subnet: the host picks a free one from a block of
// its own (apps/runner/README.md, "The agent's computer"), so no Docker address pool is needed.

/** The block the agents' subnets come from, unless YOURTERMS_AGENT_SUBNETS names another. */
export const DEFAULT_AGENT_SUBNETS = "10.213.0.0/16";

/** Each agent's network holds its gateway and one computer, so a /28 (14 addresses) is plenty. */
const SUBNET_PREFIX = 28;
const SUBNET_SIZE = 2 ** (32 - SUBNET_PREFIX);

type Range = [start: number, end: number];

/** An IPv4 address or CIDR block as its first address and the one past its end; else undefined. */
function parse(cidr: string): Range | undefined {
  const match =
    /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/.exec(cidr);
  if (!match) return undefined;
  const octets = match.slice(1, 5).map(Number);
  const prefix = Number(match[5] ?? 32);
  if (octets.some((octet) => octet > 255) || prefix > 32) return undefined;
  const address = octets.reduce((sum, octet) => sum * 256 + octet, 0);
  const size = 2 ** (32 - prefix);
  const start = address - (address % size);
  return [start, start + size];
}

function format(address: number): string {
  return [24, 16, 8, 0]
    .map((shift) => Math.floor(address / 2 ** shift) % 256)
    .join(".");
}

/**
 * The private ranges the host firewall drops whatever an agent sends to (scripts/host-firewall.py),
 * so a block inside one keeps every agent off the others' networks.
 */
const FIREWALLED = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"].map(
  (cidr) => parse(cidr) as Range,
);

/** The block from YOURTERMS_AGENT_SUBNETS, or the default; refuses one the firewall does not cover. */
export function agentSubnetBlock(env: NodeJS.ProcessEnv): string {
  const block = env.YOURTERMS_AGENT_SUBNETS || DEFAULT_AGENT_SUBNETS;
  const [address] = block.split("/");
  const parsed = block.includes("/") ? parse(block) : undefined;
  if (
    !parsed ||
    format(parsed[0]) !== address ||
    parsed[1] - parsed[0] < SUBNET_SIZE ||
    !FIREWALLED.some(([low, high]) => parsed[0] >= low && parsed[1] <= high)
  )
    throw new Error(
      `YOURTERMS_AGENT_SUBNETS must be a block such as ${DEFAULT_AGENT_SUBNETS}, of /${SUBNET_PREFIX} or larger, inside 10.0.0.0/8, 172.16.0.0/12 or 192.168.0.0/16, because the host firewall keeps the agents off those ranges and so off each other's networks.`,
    );
  return block;
}

/** The start of the first `size` addresses, aligned, in `[low, high)` that overlap no range of `taken`, sorted by start. */
function firstFree(
  [low, high]: Range,
  taken: readonly Range[],
  size: number,
): number | undefined {
  let start = low;
  for (const [from, to] of taken) {
    if (from >= start + size) break;
    if (to > start) start = Math.ceil(to / size) * size;
  }
  return start + size <= high ? start : undefined;
}

/** The size of the block the error suggests when none is left: the default's. */
const SUGGESTED_PREFIX = 16;

/**
 * The first /28 of `block` that overlaps none of `used`, what this machine already uses: Docker's
 * networks' subnets and its routes' destinations. Entries that are not IPv4 are passed over. It
 * walks `used` once in order, so its cost grows with the machine's networks and routes, not with
 * the block's size. When none is left, the error names a free /16 from the same view, so the
 * owner sets one the host itself finds free.
 */
export function freeSubnet(block: string, used: readonly string[]): string {
  const taken = used
    .map(parse)
    .filter((range) => range !== undefined)
    .sort((a, b) => a[0] - b[0]);
  const start = firstFree(parse(block) as Range, taken, SUBNET_SIZE);
  if (start !== undefined) return `${format(start)}/${SUBNET_PREFIX}`;
  const size = 2 ** (32 - SUGGESTED_PREFIX);
  const free = FIREWALLED.map((range) => firstFree(range, taken, size)).find(
    (found) => found !== undefined,
  );
  throw new Error(
    `No free /${SUBNET_PREFIX} is left in ${block} for a new agent's network: Docker's networks and this machine's routes use all of it. ${
      free === undefined
        ? "No private /16 is free on this machine either"
        : `Set YOURTERMS_AGENT_SUBNETS=${format(free)}/${SUGGESTED_PREFIX}, which nothing on this machine uses now`
    } (help/installing.md, If an agent's computer cannot be made).`,
  );
}
