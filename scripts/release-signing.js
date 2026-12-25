#!/usr/bin/env node
/**
 * Signs release assets with the release-signing key (EN 18031-1 SUM-2).
 *
 *   node scripts/release-signing.js sign [--pinned keys/release-signing.pub] <file>...
 *   node scripts/release-signing.js check-pinned [--pinned keys/release-signing.pub]
 *
 * `sign` reads the Ed25519 PRIVATE key (PEM) from the environment variable
 * RELEASE_SIGNING_KEY — in CI the GitHub Actions secret of that name — and
 * writes `<file>.sig` next to each file: the 64 raw bytes of an Ed25519
 * signature, exactly what `openssl pkeyutl -sign -rawin` writes and what
 * station-cli, the kiosk and the installer's amperry-verify check.
 *
 * Refuses (exit 1, with a clear message) when:
 *  - RELEASE_SIGNING_KEY is missing or empty, or not an Ed25519 private key;
 *  - the pinned public key (packed into the binaries this signs) is still the
 *    placeholder, or is not the public half of RELEASE_SIGNING_KEY — a release
 *    whose own embedded key cannot verify its own signatures would make every
 *    station refuse every image.
 * Each signature is verified against the pinned key before the script exits.
 *
 * The key is never printed, never written to disk, and never part of an
 * error message.
 */
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const PLACEHOLDER_MARKER = "AMPERRY-PLACEHOLDER-KEY";
const DEFAULT_PINNED = path.join(__dirname, "..", "keys", "release-signing.pub");

function fail(msg) {
  process.stderr.write(`release-signing: ${msg}\n`);
  process.exit(1);
}

/** Ed25519 public keys in a pinned key file; exits on a placeholder or none. */
function pinnedKeys(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    fail(`cannot read the pinned public key ${file}: ${e.code || e.message}`);
  }
  if (text.includes(PLACEHOLDER_MARKER)) {
    fail(
      `${file} is still the PLACEHOLDER key. Generate the real key pair (installer repo, ` +
        `scripts/release-signing/generate-keypair.sh), paste the public key here, and set the ` +
        `RELEASE_SIGNING_KEY secret — refusing to release binaries that would refuse every image.`
    );
  }
  const blocks = text.match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g) || [];
  const keys = [];
  for (const pem of blocks) {
    let k;
    try {
      k = crypto.createPublicKey(pem);
    } catch {
      continue;
    }
    if (k.asymmetricKeyType === "ed25519") keys.push(k);
  }
  if (!keys.length) fail(`${file} holds no Ed25519 public key`);
  return keys;
}

const der = (k) => k.export({ type: "spki", format: "der" }).toString("base64");

function main(argv) {
  const [cmd, ...rest] = argv;
  let pinned = DEFAULT_PINNED;
  const files = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--pinned") pinned = rest[++i];
    else files.push(rest[i]);
  }

  if (cmd === "check-pinned") {
    pinnedKeys(pinned);
    process.stdout.write(`release-signing: ${pinned} holds a real Ed25519 public key\n`);
    return;
  }
  if (cmd !== "sign") fail("usage: release-signing.js sign|check-pinned [--pinned <pub>] <file>...");
  if (!files.length) fail("sign: no files given");

  const pem = process.env.RELEASE_SIGNING_KEY;
  if (!pem || !pem.trim()) {
    fail(
      "the RELEASE_SIGNING_KEY secret is not set (Settings → Secrets and variables → Actions). " +
        "Refusing to publish unsigned release assets."
    );
  }
  let priv;
  try {
    priv = crypto.createPrivateKey(pem);
  } catch {
    fail("RELEASE_SIGNING_KEY is not a readable PEM private key (its value is not shown).");
  }
  if (priv.asymmetricKeyType !== "ed25519") {
    fail(`RELEASE_SIGNING_KEY is a ${priv.asymmetricKeyType} key, expected Ed25519.`);
  }
  const pub = crypto.createPublicKey(priv);
  const keys = pinnedKeys(pinned);
  if (!keys.some((k) => der(k) === der(pub))) {
    fail(`RELEASE_SIGNING_KEY is not the private half of the key pinned in ${pinned}.`);
  }

  for (const f of files) {
    let data;
    try {
      data = fs.readFileSync(f);
    } catch (e) {
      fail(`cannot read ${f}: ${e.code || e.message}`);
    }
    const sig = crypto.sign(null, data, priv);
    if (!crypto.verify(null, data, pub, sig)) fail(`self-check failed for ${f}`);
    fs.writeFileSync(`${f}.sig`, sig);
    process.stdout.write(`signed ${f} -> ${f}.sig\n`);
  }
}

main(process.argv.slice(2));
