// The credentials vault's file, its key file and the sealed secret type (vault.ts).
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { Secret, Vault } from "./vault.ts";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vault-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A key file as `openssl rand -base64 32` writes one. */
const OTHER_KEY = `${Buffer.alloc(32, 7).toString("base64")}\n`;

describe("vault", () => {
  test("the file holds no plaintext secret, the key opens it again, and a removed secret is overwritten", () => {
    const vault = new Vault(dir);
    vault.put("s", { token: new Secret("plain-token-1") });
    vault.put("r", { token: new Secret("plain-token-2") });
    vault.close();
    const path = join(dir, "vault.db");
    expect(readFileSync(path, "latin1")).not.toMatch(/plain-token/);
    const raw = new DatabaseSync(path);
    const { sealed } = raw
      .prepare("SELECT sealed FROM credentials WHERE id = 'r'")
      .get() as { sealed: Uint8Array };
    raw.close();

    const reopened = new Vault(dir);
    expect(reopened.get("s")?.token?.reveal()).toBe("plain-token-1");
    reopened.delete(["r"]);
    expect(reopened.get("r")).toBeUndefined();
    reopened.close();
    expect(readFileSync(path).includes(Buffer.from(sealed))).toBe(false);
  });

  test("a missing key at its generated place is made of 32 bytes", () => {
    new Vault(dir).close();
    const keyPath = join(dir, "vault.key");
    expect(Buffer.from(readFileSync(keyPath, "utf8"), "base64")).toHaveLength(
      32,
    );
  });

  // Windows has no Unix file modes.
  test.skipIf(process.platform === "win32")(
    "a generated key is readable by the host's user only",
    () => {
      new Vault(dir).close();
      expect(statSync(join(dir, "vault.key")).mode & 0o777).toBe(0o600);
    },
  );

  test("a key file at a path the owner set that is missing is refused, naming the path, and nothing is made", () => {
    const keyPath = join(dir, "credentials", "vault-key");
    expect(() => new Vault(dir, keyPath)).toThrow(
      `The vault key file ${keyPath}, which YOURTERMS_VAULT_KEY_FILE names, does not exist.`,
    );
    expect(existsSync(keyPath)).toBe(false);
    expect(existsSync(join(dir, "vault.db"))).toBe(false);
  });

  // A folder at the key file's path was refused with Node's code alone, which names no path.
  test("a key file the owner set that cannot be read is refused, naming the path", () => {
    const keyPath = join(dir, "keys");
    mkdirSync(keyPath);
    expect(() => new Vault(dir, keyPath)).toThrow(
      `The vault key file ${keyPath} cannot be read: it must be a file this user can read.`,
    );
  });

  test("a key file the owner set opens the vault", () => {
    const keyPath = join(dir, "owner.key");
    writeFileSync(keyPath, OTHER_KEY);
    const vault = new Vault(dir, keyPath);
    vault.put("s", { token: new Secret("plain-token-1") });
    vault.close();
    expect(existsSync(join(dir, "vault.key"))).toBe(false);
    const reopened = new Vault(dir, keyPath);
    expect(reopened.get("s")?.token?.reveal()).toBe("plain-token-1");
    reopened.close();
  });

  test.each([
    { name: "another key", key: OTHER_KEY, error: "does not open" },
    { name: "no key", key: "hunter2\n", error: "does not hold a key" },
  ])(
    "a key file with $name is refused with a plain message, and the vault is left as it was",
    ({ key, error }) => {
      const vault = new Vault(dir);
      vault.put("s", { token: new Secret("plain-token-1") });
      vault.close();
      const keyPath = join(dir, "vault.key");
      const right = readFileSync(keyPath);
      const path = join(dir, "vault.db");
      const before = readFileSync(path);
      writeFileSync(keyPath, key);

      expect(() => new Vault(dir)).toThrow(error);
      expect(readFileSync(path).equals(before)).toBe(true);
      writeFileSync(keyPath, right);
      const reopened = new Vault(dir);
      expect(reopened.get("s")?.token?.reveal()).toBe("plain-token-1");
      reopened.close();
    },
  );

  // A partial restore: a check row written now would let another key in over the old rows.
  test("a vault with credentials but no check row is refused, and left as it was", () => {
    const vault = new Vault(dir);
    vault.put("s", { token: new Secret("plain-token-1") });
    vault.close();
    const path = join(dir, "vault.db");
    const raw = new DatabaseSync(path);
    raw.exec("DELETE FROM credentials WHERE id = 'check'");
    raw.close();
    const before = readFileSync(path);

    expect(() => new Vault(dir)).toThrow("not the row that checks its key");
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  // Going back to an older host: it cannot know what a newer one changed in the vault.
  test("a vault a newer host wrote is refused, naming the path, and left as it was", () => {
    const vault = new Vault(dir);
    vault.put("s", { token: new Secret("plain-token-1") });
    vault.close();
    const path = join(dir, "vault.db");
    const raw = new DatabaseSync(path);
    raw.exec("PRAGMA user_version = 1");
    raw.close();
    const before = readFileSync(path);

    expect(() => new Vault(dir)).toThrow(
      `${path} is at storage version 1, which a newer host wrote; this host knows up to 0. Run that version of the host or a later one; the vault is left as it is.`,
    );
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  test("a generated key that is gone while its vault stays is refused, naming the path, not made again", () => {
    new Vault(dir).close();
    const keyPath = join(dir, "vault.key");
    rmSync(keyPath);
    expect(() => new Vault(dir)).toThrow(
      `The vault key file ${keyPath} is missing`,
    );
    expect(existsSync(keyPath)).toBe(false);
  });

  // A data folder from before the installed host kept its key elsewhere: the key beside the data
  // must not be taken in its place, nor a new key made that would not open the vault.
  test("a vault whose key is beside it, opened with a key file the owner set that is missing, is refused and left as it was", () => {
    new Vault(dir).close();
    const besideKey = readFileSync(join(dir, "vault.key"));
    const before = readFileSync(join(dir, "vault.db"));
    const keyPath = join(dir, "etc", "vault.key");

    expect(() => new Vault(dir, keyPath)).toThrow(
      `The vault key file ${keyPath}, which YOURTERMS_VAULT_KEY_FILE names, does not exist.`,
    );
    expect(existsSync(keyPath)).toBe(false);
    expect(readFileSync(join(dir, "vault.key")).equals(besideKey)).toBe(true);
    expect(readFileSync(join(dir, "vault.db")).equals(before)).toBe(true);
  });

  // A secret handed on by mistake into a log line, an error or a protocol message gives nothing
  // away, and serialising one fails instead of sending it.
  test("a secret prints as [secret] and cannot be serialised", () => {
    const secret = new Secret("plain-token-1");
    expect(
      [`${secret}`, String(secret), inspect({ secret })].join(" "),
    ).not.toContain("plain-token-1");
    expect(inspect({ secret })).toBe("{ secret: [secret] }");
    expect(() => JSON.stringify({ secret })).toThrow(
      "A secret cannot be serialised.",
    );
  });
});
