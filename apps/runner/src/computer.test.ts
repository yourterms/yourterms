// How an agent's computer gets its network's subnet, through `dockerComputers().forAgent`, with
// stand-ins for the `docker` and `ip` commands on PATH, so neither the real Docker nor the
// machine's routes are touched. The containers themselves are computer.containers.test.ts's.
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { dockerComputers } from "./computer.ts";

const DOCKER = `#!/bin/sh
echo "$*" >> "$YT_STANDINS/docker.log"
case "$1 $2" in
"container inspect") exit 1 ;;
"network ls") echo n1 ;;
"network inspect")
    [ "$3" = -f ] || exit 1
    cat "$YT_STANDINS/subnets"
    [ -e "$YT_STANDINS/inspect-fails" ] && { echo "Error: No such network: n2" >&2; exit 1; } ;;
"exec -i") cat > /dev/null ;;
esac
exit 0
`;
const IP = `#!/bin/sh
[ -e "$YT_STANDINS/ip-fails" ] && { echo "Error: ip failed" >&2; exit 1; }
cat "$YT_STANDINS/routes.json"
`;

/** Tailscale's routes for many peers, over 1 MiB as `ip -j` prints them, and one in the block. */
const ROUTES = JSON.stringify([
  ...Array.from({ length: 20_000 }, (_, i) => ({
    dst: `100.${64 + (i >> 16)}.${(i >> 8) & 255}.${i & 255}`,
    dev: "tailscale0",
    table: "52",
    flags: [],
  })),
  { dst: "default", gateway: "192.168.1.1", dev: "eth0", flags: [] },
  { dst: "10.213.0.16/28", dev: "wg0", flags: [] },
]);

let dir: string;
const path = process.env.PATH;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "yourterms-computer-"));
  for (const [name, body] of [
    ["docker", DOCKER],
    ["ip", IP],
  ] as const) {
    writeFileSync(join(dir, name), body);
    chmodSync(join(dir, name), 0o755);
  }
  writeFileSync(join(dir, "routes.json"), ROUTES);
  writeFileSync(join(dir, "subnets"), "10.213.0.0/28 \n");
  process.env.PATH = `${dir}:${path}`;
  process.env.YT_STANDINS = dir;
});
afterEach(() => {
  process.env.PATH = path;
  delete process.env.YT_STANDINS;
  rmSync(dir, { recursive: true, force: true });
});

const computers = () =>
  dockerComputers({ stack: "test", subnets: "10.213.0.0/16" });
const created = () =>
  readFileSync(join(dir, "docker.log"), "utf8")
    .split("\n")
    .filter((line) => line.startsWith("network create"));

describe.skipIf(process.platform === "win32")("an agent's network", () => {
  test("takes the first subnet no Docker network or route uses, however many routes", async () => {
    expect(ROUTES.length).toBeGreaterThan(1024 * 1024);
    await computers().forAgent("a");
    expect(created()).toEqual([
      expect.stringMatching(/^network create --subnet 10\.213\.0\.32\/28 /),
    ]);
  });

  test.each([
    ["Docker's list of networks", "inspect-fails", /No such network: n2/],
    ["the route listing", "ip-fails", /ip failed/],
  ])("is not made when %s fails, which says why", async (_, fails, error) => {
    writeFileSync(join(dir, fails), "");
    await expect(computers().forAgent("a")).rejects.toThrow(error);
    expect(created()).toEqual([]);
  });
});
