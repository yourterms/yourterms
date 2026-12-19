// The credentials vault: the host's secrets, its connectors' credentials and its model providers'
// API keys, in a file of their own, `vault.db` beside `runner.db`, so a copy of the chats'
// database gives away no connected account or model key. Each row is encrypted with
// AES-256-GCM under one key for the whole host, read from a file: the host generates that file in
// its home unless the owner names another, so any key tool (systemd-creds, a Docker or Kubernetes
// secret, a secrets manager, a TPM tool) can supply it. What the vault gives back is sealed: a
// `Secret` can be handed on, but printing it shows `[secret]`, serialising it throws, and only
// `reveal()` reads it, at the call that gives it to a library (an HTTP header, the OAuth client, a
// local program's environment, a model provider's SDK), so a bug cannot put one in a log line or a
// message.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { inspect } from "node:util";
import { storedVersion } from "./schema.ts";

/** A value the code may use but never print, log, serialise or send. */
export class Secret<T = string> {
  readonly #value: T;

  constructor(value: T) {
    this.#value = value;
  }

  /** The value itself, only where a library must be given it. */
  reveal(): T {
    return this.#value;
  }

  toJSON(): never {
    throw new Error("A secret cannot be serialised.");
  }

  toString(): string {
    return "[secret]";
  }

  [inspect.custom](): string {
    return "[secret]";
  }
}

/** What the vault keeps under one ID: named values, each sealed on its own. */
export type Sealed = Record<string, Secret<unknown>>;

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
/**
 * The row, beside the callers' (MCP server IDs, which are UUIDs, and `model-key:<provider>`), that
 * holds its own ID encrypted, so a wrong key is found on opening, not on first use.
 */
const CHECK = "check";
/**
 * The vault's storage version, the one its single table has had from the first release; a vault
 * at a higher one is refused. A change of that table gets storage steps as `runner.db`'s does
 * (the README's Storage).
 */
const VAULT_VERSION = 0;

export class Vault {
  readonly #db: DatabaseSync;
  readonly #key: Buffer;

  /**
   * Opens `vault.db` in `dir` with the key in `keyFile`, the owner's, or else `vault.key` in `dir`,
   * which is generated, readable by this user only, when neither it nor the vault exists yet.
   * Refuses, naming the path, a key file that is missing or holds no key, a key that does not open
   * the vault, a vault with credentials but no check row, and one whose version is above
   * `VAULT_VERSION`, which it leaves as they are.
   */
  constructor(dir: string, keyFile?: string) {
    const path = join(dir, "vault.db");
    const keyPath = keyFile ?? join(dir, "vault.key");
    // Read without writing, before anything is made, so a vault this host refuses stays as it was.
    const version = storedVersion(path);
    if (version > VAULT_VERSION)
      throw new Error(
        `${path} is at storage version ${version}, which a newer host wrote; this host knows up to ${VAULT_VERSION}. Run that version of the host or a later one; the vault is left as it is.`,
      );
    if (!existsSync(keyPath)) {
      if (keyFile !== undefined)
        throw new Error(
          `The vault key file ${keyPath}, which YOURTERMS_VAULT_KEY_FILE names, does not exist.`,
        );
      if (existsSync(path))
        throw new Error(
          `The vault key file ${keyPath} is missing, so ${path} cannot be opened: put back the key file it was made with.`,
        );
      writeKey(keyPath);
    }
    this.#key = readKey(keyPath);
    this.#db = new DatabaseSync(path);
    try {
      // One transaction: a new vault has its check row from its first commit. secure_delete
      // overwrites a removed or replaced secret in the file. EXTRA: a write is on disk, the
      // journal's removal that commits it included, before the runner's database relies on it;
      // writes are rare.
      this.#db.exec(`
        PRAGMA secure_delete = ON;
        PRAGMA synchronous = EXTRA;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS credentials (id TEXT PRIMARY KEY, sealed BLOB NOT NULL) STRICT;
      `);
      const check = this.#db
        .prepare("SELECT sealed FROM credentials WHERE id = ?")
        .get(CHECK) as { sealed: Uint8Array } | undefined;
      if (check !== undefined && !opens(this.#key, check.sealed))
        throw new Error(
          `The key in ${keyPath} does not open ${path}. Put back the key file the vault was made with; the vault is left as it is.`,
        );
      if (check === undefined) {
        // Credentials without the check row, as a partial restore leaves them, may be under
        // another key: a check row written now would let that key in.
        const held = this.#db
          .prepare("SELECT 1 FROM credentials WHERE id != ? LIMIT 1")
          .get(CHECK);
        if (held !== undefined)
          throw new Error(
            `${path} holds credentials but not the row that checks its key, so it cannot tell whether ${keyPath} opens it; the vault is left as it is.`,
          );
        this.#write(CHECK, CHECK);
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      this.#db.close();
      throw error;
    }
  }

  get(id: string): Sealed | undefined {
    const row = this.#db
      .prepare("SELECT sealed FROM credentials WHERE id = ?")
      .get(id) as { sealed: Uint8Array } | undefined;
    if (row === undefined) return undefined;
    const plain = JSON.parse(decrypt(this.#key, id, row.sealed));
    return Object.fromEntries(
      Object.entries(plain).map(([name, value]) => [name, new Secret(value)]),
    );
  }

  /** Keeps `values` under `id`, in place of what it held. */
  put(id: string, values: Sealed): void {
    const plain = Object.fromEntries(
      Object.entries(values).map(([name, value]) => [name, value.reveal()]),
    );
    this.#write(id, JSON.stringify(plain));
  }

  /** Removes what each of `ids` held, in one statement and so one durable commit. */
  delete(ids: string[]): void {
    this.#db
      .prepare(
        "DELETE FROM credentials WHERE id IN (SELECT value FROM json_each(?))",
      )
      .run(JSON.stringify(ids));
  }

  close(): void {
    this.#db.close();
  }

  #write(id: string, plain: string): void {
    this.#db
      .prepare("INSERT OR REPLACE INTO credentials (id, sealed) VALUES (?, ?)")
      .run(id, encrypt(this.#key, id, plain));
  }
}

/**
 * Writes a new key, readable by this user only, durably before anything is encrypted with it: to a
 * temporary file that is synced, then linked into place, which never replaces a key already there,
 * and the folder synced, so a power loss leaves the whole key or none.
 */
function writeKey(path: string): void {
  const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    const text = `${randomBytes(KEY_BYTES).toString("base64")}\n`;
    // A short write, as on a full disk, must not put part of a key in place.
    if (writeSync(fd, text) !== Buffer.byteLength(text))
      throw new Error(
        `The vault key could not be written in full to ${temporary}.`,
      );
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  // A link never replaces: a key another start put there first stays, and this one fails.
  try {
    linkSync(temporary, path);
  } finally {
    unlinkSync(temporary);
  }
  // Windows cannot open a folder to sync it.
  if (process.platform !== "win32") {
    const folder = openSync(dirname(path), "r");
    try {
      fsyncSync(folder);
    } finally {
      closeSync(folder);
    }
  }
}

function readKey(path: string): Buffer {
  let text: string;
  try {
    text = readFileSync(path, "utf8").trim();
  } catch (error) {
    throw new Error(
      `The vault key file ${path} cannot be read: it must be a file this user can read.`,
      { cause: error },
    );
  }
  const key = Buffer.from(text, "base64");
  if (key.length !== KEY_BYTES || key.toString("base64") !== text)
    throw new Error(
      `The vault key file ${path} does not hold a key: it must be 32 random bytes in base64, as \`openssl rand -base64 32\` prints.`,
    );
  return key;
}

/** The nonce, the ciphertext and the tag; the row's ID is bound in, so a row cannot be moved to another. */
function encrypt(key: Buffer, id: string, plain: string): Buffer {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(id));
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, body, cipher.getAuthTag()]);
}

/** Throws when the key or the ID is not the one `sealed` was made with, or it was changed. */
function decrypt(key: Buffer, id: string, sealed: Uint8Array): string {
  const bytes = Buffer.from(sealed);
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    bytes.subarray(0, NONCE_BYTES),
  );
  decipher.setAAD(Buffer.from(id));
  decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
  return Buffer.concat([
    decipher.update(bytes.subarray(NONCE_BYTES, bytes.length - TAG_BYTES)),
    decipher.final(),
  ]).toString("utf8");
}

/** Whether `key` decrypts the check row; GCM's tag fails for any other key. */
function opens(key: Buffer, check: Uint8Array): boolean {
  try {
    decrypt(key, CHECK, check);
    return true;
  } catch {
    return false;
  }
}
