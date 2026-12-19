// Checks a release's signed list of SHA-256 sums, as the app's and the host's updaters do before
// they install anything (docs/releasing.md#the-signed-list). Node only: it uses node:crypto.
import { createHash, createPublicKey, verify } from "node:crypto";
import releaseKey from "./release-key.json" with { type: "json" };

/** The founder's public release key, an OpenSSH `ssh-ed25519` line; empty until the key exists. */
export const RELEASE_PUBLIC_KEY: string = releaseKey.publicKey;
/** The namespace the release key signs in, so a signature it makes for anything else never passes. */
export const RELEASE_SIGNATURE_NAMESPACE = "yourterms-release";

/**
 * Returns the SHA-256 (lowercase hex) of each file named in `sums`, the bytes of a release's
 * SHA256SUMS, once `signature`, the text of its SHA256SUMS.sig, shows that `publicKey` signed
 * those bytes. Throws when it does not, or when `sums` is not a list of sums.
 */
export function readSignedSums(
  sums: Uint8Array,
  signature: string,
  publicKey: string = RELEASE_PUBLIC_KEY,
): Map<string, string> {
  if (!signedBy(sums, signature, publicKey)) {
    throw new Error(
      "SHA256SUMS.sig is not the release key's signature of SHA256SUMS",
    );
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

/** Whether `armored`, an OpenSSH signature (`ssh-keygen -Y sign`), is `publicKey`'s Ed25519
 * signature of `message` in the release namespace. The format is OpenSSH's PROTOCOL.sshsig:
 * https://github.com/openssh/openssh-portable/blob/master/PROTOCOL.sshsig */
function signedBy(
  message: Uint8Array,
  armored: string,
  publicKey: string,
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
    namespace.toString("latin1") !== RELEASE_SIGNATURE_NAMESPACE ||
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
