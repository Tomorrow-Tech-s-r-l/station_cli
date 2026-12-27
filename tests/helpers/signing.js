"use strict";
/**
 * Throwaway Ed25519 release-signing keys for tests. A fresh pair per call,
 * generated in memory at test time: only the PUBLIC half is ever written to
 * disk (a temp file), the private half never leaves this process. No private
 * key is committed anywhere.
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function testSigner() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fwu-sigkey-"));
  const pubFile = path.join(dir, "release-signing.pub");
  fs.writeFileSync(pubFile, publicKey.export({ type: "spki", format: "pem" }));
  return {
    pubFile,
    publicKey,
    /** Raw 64-byte Ed25519 signature, the format `openssl pkeyutl -sign -rawin` writes. */
    sign: (data) => crypto.sign(null, Buffer.from(data), privateKey),
    /** Writes `<file>.sig` next to `file`. */
    signFile(file) {
      fs.writeFileSync(`${file}.sig`, crypto.sign(null, fs.readFileSync(file), privateKey));
    },
  };
}

module.exports = { testSigner };
