import { describe, expect, it } from "vitest";
import { parseHostAddress } from "./host.ts";

// The member types the host's address, and the link connects to whatever this accepts.
describe("parseHostAddress", () => {
  it.each([
    ["devbox:4711", { host: "devbox", port: 4711 }],
    [
      " devbox.tail1234.ts.net:4711 ",
      { host: "devbox.tail1234.ts.net", port: 4711 },
    ],
    ["100.64.0.7:65535", { host: "100.64.0.7", port: 65535 }],
    ["[fd7a:115c::1]:4711", { host: "fd7a:115c::1", port: 4711 }],
    ["devbox", null],
    ["devbox:", null],
    ["devbox:0", null],
    ["devbox:65536", null],
    ["fd7a:115c::1:4711", null],
    ["http://devbox:4711", null],
    ["dev box:4711", null],
    ["", null],
  ])("%j -> %j", (text, address) => {
    expect(parseHostAddress(text)).toEqual(address);
  });
});
