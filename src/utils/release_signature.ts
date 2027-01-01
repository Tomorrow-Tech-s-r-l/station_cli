import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Publisher authenticity for firmware images (EN 18031-1 SUM-2).
 *
 * Every image station-cli flashes is a release asset of a firmware repository.
 * Its release job signs it with the release-signing key (Ed25519, private half
 * in the GitHub Actions secret RELEASE_SIGNING_KEY) and publishes the detached
 * signature next to it as `<asset>.sig`: the 64 raw bytes
 * `openssl pkeyutl -sign -rawin` writes. station-cli verifies that signature
 * against a PINNED public key before an image is cached, and again on the
 * exact bytes it is about to stream to a device. A missing, malformed or
 * non-matching signature, or no usable key, refuses the image: fail closed.
 *
 * The sha256 digest GitHub's API reports (catalog.ts) only proves the bytes
 * are the ones GitHub stores; this proves the publisher produced them.
 *
 * ## Where the public key comes from
 *  1. `firmware.releaseSigningKey` in the configuration (the installer points
 *     it at /usr/local/share/amperry-kiosk-local/keys/release-signing.pub), or
 *     STATION_CLI_RELEASE_SIGNING_KEY;
 *  2. the copy packed into this executable (`keys/release-signing.pub`).
 * Every valid Ed25519 key found is trusted (so a rotation can ship the new key
 * in one place before the other). A file still holding the placeholder marker
 * counts as no key.
 */

/** Marker of the placeholder key file. A file containing it is never a key. */
export const PLACEHOLDER_MARKER = "AMPERRY-PLACEHOLDER-KEY";

/** Detached signature suffix, next to every signed release asset. */
export const SIGNATURE_SUFFIX = ".sig";

/** Length of a raw Ed25519 signature. */
export const ED25519_SIGNATURE_BYTES = 64;

/**
 * Dev-only escape hatch: `1` lets a `dir` firmware source (bench and emulator
 * builds never published) or a manual `--image` flash go through without a
 * signature. Every use is logged. It is never honoured for a `github` source:
 * the automatic station path always verifies.
 */
export const ALLOW_UNSIGNED_ENV = "STATION_CLI_ALLOW_UNSIGNED_FIRMWARE";

/** A refused image: bad, missing or unverifiable signature. Never retried into a flash. */
export class SignatureError extends Error {
  readonly code = "SIGNATURE";
  constructor(message: string) {
    super(message);
    this.name = "SignatureError";
  }
}

export interface TrustedKeys {
  keys: crypto.KeyObject[];
  /** Files the keys came from, for logs. */
  sources: string[];
  /** Why a candidate file gave no key (missing, placeholder, not Ed25519 …). */
  problems: string[];
}

/** The public key packed into the executable (`<package root>/keys`). */
export function embeddedKeyFile(): string {
  return path.join(__dirname, "..", "..", "keys", "release-signing.pub");
}

/** True when the dev-only unsigned override is switched on in `env`. */
export function unsignedAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env[ALLOW_UNSIGNED_ENV]?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

/**
 * Parses a key file: one or more PEM `PUBLIC KEY` blocks, comment lines
 * allowed around them. Only Ed25519 keys are accepted.
 */
export function parseKeyFile(text: string): { keys: crypto.KeyObject[]; problem: string | null } {
  if (text.includes(PLACEHOLDER_MARKER)) {
    return { keys: [], problem: "placeholder key (no real release-signing key installed)" };
  }
  const blocks = text.match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g) ?? [];
  if (!blocks.length) return { keys: [], problem: "no PEM public key in file" };
  const keys: crypto.KeyObject[] = [];
  for (const pem of blocks) {
    let key: crypto.KeyObject;
    try {
      key = crypto.createPublicKey(pem);
    } catch (e) {
      return { keys: [], problem: `unreadable public key: ${(e as Error).message}` };
    }
    if (key.asymmetricKeyType !== "ed25519") {
      return { keys: [], problem: `public key is ${key.asymmetricKeyType ?? "unknown"}, expected ed25519` };
    }
    keys.push(key);
  }
  return { keys, problem: null };
}

/**
 * The keys an image may be signed with: the configured file (if any), then
 * the embedded copy. Empty `keys` means nothing can be verified, so every
 * image is refused.
 */
export function loadTrustedKeys(
  configured: string | null | undefined,
  embedded: string = embeddedKeyFile()
): TrustedKeys {
  const out: TrustedKeys = { keys: [], sources: [], problems: [] };
  const seen = new Set<string>();
  const seenKeys = new Set<string>();
  for (const file of [configured?.trim() || null, embedded]) {
    if (!file) continue;
    const resolved = path.resolve(file);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    let text: string;
    try {
      text = fs.readFileSync(resolved, "utf8");
    } catch (e) {
      out.problems.push(`${resolved}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
      continue;
    }
    const parsed = parseKeyFile(text);
    if (parsed.problem) {
      out.problems.push(`${resolved}: ${parsed.problem}`);
      continue;
    }
    for (const k of parsed.keys) {
      const id = k.export({ type: "spki", format: "der" }).toString("base64");
      if (seenKeys.has(id)) continue;
      seenKeys.add(id);
      out.keys.push(k);
    }
    out.sources.push(resolved);
  }
  return out;
}

/** True when `signature` is a valid Ed25519 signature of `data` by one of `keys`. */
export function verifyDetached(data: Buffer, signature: Buffer, keys: crypto.KeyObject[]): boolean {
  if (signature.length !== ED25519_SIGNATURE_BYTES) return false;
  for (const key of keys) {
    try {
      if (crypto.verify(null, data, key, signature)) return true;
    } catch {
      // a key that cannot verify is simply not the signer
    }
  }
  return false;
}

/**
 * Verifies `data` (the image, as read) against the signature in `sigPath`.
 * Throws SignatureError, naming `label`, when it is not authentic.
 */
export function assertSigned(data: Buffer, sigPath: string, trusted: TrustedKeys, label: string): void {
  if (!trusted.keys.length) {
    throw new SignatureError(
      `${label}: no release-signing public key available (${trusted.problems.join("; ") || "none configured"}) — ` +
        `refusing to flash (fail closed)`
    );
  }
  let signature: Buffer;
  try {
    signature = fs.readFileSync(sigPath);
  } catch {
    throw new SignatureError(`${label}: signature ${path.basename(sigPath)} is missing — refusing to flash (fail closed)`);
  }
  if (signature.length !== ED25519_SIGNATURE_BYTES) {
    throw new SignatureError(
      `${label}: signature ${path.basename(sigPath)} is ${signature.length} B, expected a raw ` +
        `${ED25519_SIGNATURE_BYTES} B Ed25519 signature — refusing to flash`
    );
  }
  if (!verifyDetached(data, signature, trusted.keys)) {
    throw new SignatureError(
      `${label}: signature does not verify against the pinned release-signing key — refusing to flash`
    );
  }
}
