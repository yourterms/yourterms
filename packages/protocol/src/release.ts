// Checks a release's signed list of SHA-256 sums for an update channel, as the app's and the host's
// updaters do before they install anything (docs/releasing.md#the-signed-list). Node only: it uses
// node:crypto.
import { createHash, createPublicKey, verify } from "node:crypto";
import releaseKeys from "./release-key.json" with { type: "json" };

/** The update channels (docs/releasing.md#where-releases-live-and-the-channels). */
export type Channel = "latest" | "stable";

// Each channel's keys sign in their own namespace (`ssh-keygen -Y sign -n`), so a signature made
// for anything else never passes.
const NAMESPACE: Record<Channel, string> = {
  latest: "yourterms-latest",
  stable: "yourterms-stable",
};

// Each channel's public keys, `ssh-ed25519 …` lines: Latest's for the release automation, Stable's
// the approval key's, which a workflow uses once the maintainer approves on GitHub, and his own and
// his backup's.
const KEYS: Record<Channel, readonly string[]> = releaseKeys;

/**
 * Returns the SHA-256 (lowercase hex) of each file named in `sums`, the bytes of a release's
 * SHA256SUMS, once a key of `channel` in release-key.json signed those bytes:
 * - Stable takes only a stable key's signature, which promotion adds to the release's notes
 *   (`notes`, the release's `body` in GitHub's API);
 * - Latest takes that, or a latest key's signature in SHA256SUMS.sig (`signature`, its text).
 *
 * Throws when no such signature holds, or when `sums` is not a list of sums. `keys` are
 * release-key.json's, unless a stand-in release server's (the desktop app's end-to-end flows).
 */
export function readSignedSums(
  channel: Channel,
  sums: Uint8Array,
  release: { notes: string; signature?: string },
  keys: Record<Channel, readonly string[]> = KEYS,
): Map<string, string> {
  // Each block from its BEGIN line to the next END line with no BEGIN between, so an unfinished
  // block before a whole one does not swallow it.
  const blocks =
    release.notes.match(
      /-----BEGIN SSH SIGNATURE-----(?:(?!-----BEGIN SSH SIGNATURE-----)[\s\S])*?-----END SSH SIGNATURE-----/g,
    ) ?? [];
  const signed =
    blocks.some((block) => signedByChannel(sums, block, keys, "stable")) ||
    (channel === "latest" &&
      release.signature !== undefined &&
      signedByChannel(sums, release.signature, keys, "latest"));
  if (!signed) {
    throw new Error(`no ${channel} key signed this release's SHA256SUMS`);
  }
  const text = Buffer.from(sums).toString("utf8");
  const byName = new Map<string, string>();
  for (const line of text.split("\n").slice(0, -1)) {
    const [, sum, name] =
      /^([0-9a-f]{64}) {2}([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(line) ?? [];
    if (!sum || !name || byName.has(name)) {
      throw new Error(`SHA256SUMS: not a sum line: ${JSON.stringify(line)}`);
    }
    byName.set(name, sum);
  }
  if (!text.endsWith("\n") || byName.size === 0)
    throw new Error("SHA256SUMS: not a list of sums");
  return byName;
}

/** Whether one of `channel`'s keys signed `message` in its namespace; a malformed signature is
 * none, so a broken block in the notes cannot hide a good one. */
function signedByChannel(
  message: Uint8Array,
  armored: string,
  keys: Record<Channel, readonly string[]>,
  channel: Channel,
): boolean {
  return keys[channel].some((publicKey) => {
    try {
      return signedBy(message, armored, publicKey, NAMESPACE[channel]);
    } catch {
      return false;
    }
  });
}

/** Whether `armored`, an OpenSSH signature (`ssh-keygen -Y sign`), is `publicKey`'s Ed25519
 * signature of `message` in `namespace`. The format is OpenSSH's PROTOCOL.sshsig:
 * https://github.com/openssh/openssh-portable/blob/master/PROTOCOL.sshsig */
function signedBy(
  message: Uint8Array,
  armored: string,
  publicKey: string,
  expectedNamespace: string,
): boolean {
  const [type, base64] = publicKey.trim().split(/\s+/);
  if (type !== "ssh-ed25519" || !base64) return false;
  const keyBlob = new Reader(Buffer.from(base64, "base64"));
  keyBlob.string(); // the key type again
  const key = keyBlob.string();

  const body = armored.replace(/-----(BEGIN|END) SSH SIGNATURE-----/g, "");
  const blob = new Reader(Buffer.from(body, "base64"));
  const preamble = blob.bytes(6).toString("latin1");
  const version = blob.bytes(4).readUInt32BE();
  const signer = new Reader(blob.string());
  const namespace = blob.string();
  const reserved = blob.string();
  const hash = blob.string();
  const signatureBlob = new Reader(blob.string());
  if (
    preamble !== "SSHSIG" ||
    version !== 1 ||
    signer.string().toString("latin1") !== "ssh-ed25519" ||
    !signer.string().equals(key) ||
    namespace.toString("latin1") !== expectedNamespace ||
    hash.toString("latin1") !== "sha512" ||
    signatureBlob.string().toString("latin1") !== "ssh-ed25519"
  ) {
    return false;
  }
  const signedData = Buffer.concat([
    Buffer.from("SSHSIG"),
    sshString(namespace),
    sshString(reserved),
    sshString(hash),
    sshString(createHash("sha512").update(message).digest()),
  ]);
  const jwk = { kty: "OKP", crv: "Ed25519", x: key.toString("base64url") };
  return verify(
    null,
    signedData,
    createPublicKey({ key: jwk, format: "jwk" }),
    signatureBlob.string(),
  );
}

function sshString(bytes: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

/** Reads SSH wire-format fields; reading past the end throws, as for a cut-off signature. */
class Reader {
  #at = 0;
  readonly #buffer: Buffer;
  constructor(buffer: Buffer) {
    this.#buffer = buffer;
  }
  bytes(count: number): Buffer {
    if (this.#at + count > this.#buffer.length)
      throw new Error("SHA256SUMS.sig: cut off");
    this.#at += count;
    return this.#buffer.subarray(this.#at - count, this.#at);
  }
  string(): Buffer {
    return this.bytes(this.bytes(4).readUInt32BE());
  }
}
