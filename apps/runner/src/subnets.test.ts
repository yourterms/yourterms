// Each agent's network gets a subnet the host picks itself, so the machine needs no Docker address
// pool: one that nothing on the machine uses yet, inside a block the host firewall covers.
import { expect, test } from "vitest";
import { agentSubnetBlock, freeSubnet } from "./subnets.ts";

test("an unused block gives its first subnet", () => {
  expect(freeSubnet("10.213.0.0/16", [])).toBe("10.213.0.0/28");
});

test.each([
  {
    case: "Docker networks and routes in use, in any order",
    used: ["10.213.0.16/28", "10.213.0.0/28", "172.17.0.0/16"],
    free: "10.213.0.32/28",
  },
  {
    case: "an address of the machine's",
    used: ["10.213.0.5"],
    free: "10.213.0.16/28",
  },
  {
    case: "a route that covers the block's start",
    block: "10.212.0.0/14",
    used: ["10.212.0.0/15"],
    free: "10.214.0.0/28",
  },
  {
    case: "a larger subnet inside the block, and a gap before it",
    used: ["10.213.0.0/28", "10.213.0.64/26"],
    free: "10.213.0.16/28",
  },
  {
    case: "IPv6 subnets and the default route",
    used: ["fd00::/64", "default", "10.213.0.0/28"],
    free: "10.213.0.16/28",
  },
])("passes over $case", ({ block = "10.213.0.0/16", used, free }) => {
  expect(freeSubnet(block, used)).toBe(free);
});

test("a block with no subnet left names a free block the host finds", () => {
  expect(() =>
    freeSubnet("10.213.0.0/27", ["10.213.0.0/28", "10.213.0.17"]),
  ).toThrow(
    /No free \/28 is left in 10\.213\.0\.0\/27.*YOURTERMS_AGENT_SUBNETS=10\.0\.0\.0\/16, which nothing/,
  );
  // A VPN that routes all of 10.0.0.0/8 covers any 10.x block, so the one named is past it.
  expect(() =>
    freeSubnet("10.213.0.0/16", ["10.0.0.0/8", "172.16.0.0/16"]),
  ).toThrow(/YOURTERMS_AGENT_SUBNETS=172\.17\.0\.0\/16, which nothing/);
  expect(() =>
    freeSubnet("10.213.0.0/16", [
      "10.0.0.0/8",
      "172.16.0.0/12",
      "192.168.0.0/16",
    ]),
  ).toThrow(/No private \/16 is free on this machine either/);
});

test("the block is the default unless YOURTERMS_AGENT_SUBNETS names another", () => {
  expect(agentSubnetBlock({})).toBe("10.213.0.0/16");
  expect(agentSubnetBlock({ YOURTERMS_AGENT_SUBNETS: "172.16.8.0/22" })).toBe(
    "172.16.8.0/22",
  );
});

test.each([
  ["a public block", "8.8.0.0/16"],
  [
    "the tailnet's range, which the agents' networks would shadow",
    "100.64.0.0/16",
  ],
  ["a block that crosses out of a private range", "172.0.0.0/8"],
  ["a block smaller than one subnet", "10.213.0.0/29"],
  ["an address that is not the block's start", "10.213.0.1/16"],
  ["an address without a prefix", "10.213.0.0"],
  ["text", "ten"],
])("refuses %s", (_, block) => {
  expect(() => agentSubnetBlock({ YOURTERMS_AGENT_SUBNETS: block })).toThrow(
    /YOURTERMS_AGENT_SUBNETS must be/,
  );
});
