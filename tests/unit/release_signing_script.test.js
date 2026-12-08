// scripts/release-signing.js, the release job's signer (EN 18031-1 SUM-2).
// Throwaway Ed25519 keys generated at test time; the private key reaches the
// script only through the environment, as the GitHub secret does in CI.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const SCRIPT = path.join(__dirname, "..", "..", "scripts", "release-signing.js");

function pair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    publicKey,
    pubPem: publicKey.export({ type: "spki", format: "pem" }),
    privPem: privateKey.export({ type: "pkcs8", format: "pem" }),
  };
}

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relsign-"));
  const file = path.join(dir, "station-cli-linux-arm64");
  fs.writeFileSync(file, Buffer.from("binary bytes"));
  return { dir, file };
}

function run(args, env = {}) {
  const clean = { ...process.env };
  delete clean.RELEASE_SIGNING_KEY;
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { env: { ...clean, ...env }, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test("signs with the secret and writes a raw 64-byte Ed25519 signature the pinned key verifies", () => {
  const k = pair();
  const { dir, file } = setup();
  const pinned = path.join(dir, "pin.pub");
  fs.writeFileSync(pinned, k.pubPem);
  const r = run(["sign", "--pinned", pinned, file], { RELEASE_SIGNING_KEY: k.privPem });
  assert.equal(r.code, 0, r.err);
  const sig = fs.readFileSync(`${file}.sig`);
  assert.equal(sig.length, 64);
  assert.equal(crypto.verify(null, fs.readFileSync(file), k.publicKey, sig), true);
  assert.ok(!r.out.includes("PRIVATE KEY") && !r.err.includes("PRIVATE KEY"), "the key is never echoed");
});

test("fails clearly when the RELEASE_SIGNING_KEY secret is missing", () => {
  const k = pair();
  const { dir, file } = setup();
  const pinned = path.join(dir, "pin.pub");
  fs.writeFileSync(pinned, k.pubPem);
  const r = run(["sign", "--pinned", pinned, file]);
  assert.equal(r.code, 1);
  assert.match(r.err, /RELEASE_SIGNING_KEY secret is not set/);
  assert.equal(fs.existsSync(`${file}.sig`), false);
});

test("refuses while the pinned key is a placeholder (guard)", () => {
  const k = pair();
  const { dir, file } = setup();
  const pinned = path.join(dir, "placeholder.pub");
  fs.writeFileSync(pinned, "# AMPERRY-PLACEHOLDER-KEY - DO NOT SHIP\n");
  const r = run(["sign", "--pinned", pinned, file], { RELEASE_SIGNING_KEY: k.privPem });
  assert.equal(r.code, 1);
  assert.match(r.err, /PLACEHOLDER/);
  assert.equal(fs.existsSync(`${file}.sig`), false);
  assert.equal(run(["check-pinned", "--pinned", pinned]).code, 1);
});

test("the repository's own pinned key passes check-pinned, and a secret that is not its private half is refused", () => {
  assert.equal(run(["check-pinned"]).code, 0);
  const { file } = setup();
  const r = run(["sign", file], { RELEASE_SIGNING_KEY: pair().privPem });
  assert.equal(r.code, 1);
  assert.match(r.err, /not the private half of the key pinned/);
  assert.equal(fs.existsSync(`${file}.sig`), false);
});

test("refuses a secret that is not the private half of the pinned key, without showing it", () => {
  const pinnedPair = pair();
  const other = pair();
  const { dir, file } = setup();
  const pinned = path.join(dir, "pin.pub");
  fs.writeFileSync(pinned, pinnedPair.pubPem);
  const r = run(["sign", "--pinned", pinned, file], { RELEASE_SIGNING_KEY: other.privPem });
  assert.equal(r.code, 1);
  assert.match(r.err, /not the private half/);
  assert.ok(!r.err.includes(other.privPem.split("\n")[1]));

  const bad = run(["sign", "--pinned", pinned, file], { RELEASE_SIGNING_KEY: "not a key" });
  assert.equal(bad.code, 1);
  assert.match(bad.err, /not a readable PEM private key/);
  assert.ok(!bad.err.includes("not a key"));
});
