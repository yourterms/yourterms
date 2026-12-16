// Where the agent host listens: it asks for no sign-in, so it takes loopback and a private address
// of the machine's, on a LAN or a tailnet, and refuses a public one.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { hostListen, vaultKeyFile } from "./paths.ts";

/** A home with no saved port, never created, so the port is 0 and nothing is left behind. */
const home = join(tmpdir(), "yourterms-paths-absent");

test("without an address set, the host listens on loopback only", () => {
  expect(hostListen({}, home)).toEqual({ port: 0, addresses: ["127.0.0.1"] });
});

test.each([
  "10.1.1.2",
  "172.16.0.2",
  "172.31.255.254",
  "192.168.1.2",
  "100.64.0.7",
])("a private address, %s, is listened on beside loopback", (address) => {
  expect(hostListen({ YOURTERMS_HOST_INTERFACE: address }, home)).toEqual({
    port: 0,
    addresses: ["127.0.0.1", address],
  });
});

test.each(["8.8.8.8", "172.32.0.1"])(
  "a public address, %s, is refused",
  (address) => {
    expect(() =>
      hostListen({ YOURTERMS_HOST_INTERFACE: address }, home),
    ).toThrow("must be a private IPv4 address");
  },
);

// An empty value, as from a variable that expanded to nothing, generated a key beside the data.
test.each([
  ["absent", {}, undefined],
  [
    "an absolute path",
    { YOURTERMS_VAULT_KEY_FILE: "/run/credentials/key" },
    "/run/credentials/key",
  ],
])("a vault key file setting that is %s is taken", (_, env, path) => {
  expect(vaultKeyFile(env)).toBe(path);
});

test.each(["", "key"])("a vault key file setting of %j is refused", (path) => {
  expect(() => vaultKeyFile({ YOURTERMS_VAULT_KEY_FILE: path })).toThrow(
    "YOURTERMS_VAULT_KEY_FILE must be an absolute path.",
  );
});
