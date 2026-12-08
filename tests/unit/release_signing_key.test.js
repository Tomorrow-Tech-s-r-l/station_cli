// The release-signing public key pinned in this repository (keys/release-signing.pub)
// is the REAL fleet key (EN 18031-1 SUM-2), not a placeholder. Its fingerprint
// is checked here so a swapped, truncated or placeholder file fails CI before a
// binary carrying it can be released: every station-cli verifies firmware
// against this key, and the same key is pinned by the installer and the kiosk.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const {
  PLACEHOLDER_MARKER,
  embeddedKeyFile,
  loadTrustedKeys,
  parseKeyFile,
} = require("../../dist/utils/release_signature");

/** SHA-256 of the DER SubjectPublicKeyInfo of the fleet release-signing key. */
const FLEET_KEY_DER_SHA256 = "35fb5982bd54b2f300179fceb2d2840cf2e1922dcb16b4ce371c4416ce425ab5";

const REPO_KEY = path.join(__dirname, "..", "..", "keys", "release-signing.pub");
const fingerprint = (key) =>
  crypto.createHash("sha256").update(key.export({ type: "spki", format: "der" })).digest("hex");

test("keys/release-signing.pub is the real fleet key: one Ed25519 key, DER SHA-256 35fb5982…", () => {
  const text = fs.readFileSync(REPO_KEY, "utf8");
  assert.ok(!text.includes(PLACEHOLDER_MARKER), "the placeholder must never be shipped");
  const parsed = parseKeyFile(text);
  assert.equal(parsed.problem, null);
  assert.equal(parsed.keys.length, 1, "exactly one pinned key");
  assert.equal(parsed.keys[0].asymmetricKeyType, "ed25519");
  assert.equal(fingerprint(parsed.keys[0]), FLEET_KEY_DER_SHA256);
});

test("the key the built CLI embeds is that same key, and loads with no configuration", () => {
  assert.equal(path.resolve(embeddedKeyFile()), path.resolve(REPO_KEY));
  const t = loadTrustedKeys(null);
  assert.deepEqual(t.problems, []);
  assert.equal(t.keys.length, 1);
  assert.equal(fingerprint(t.keys[0]), FLEET_KEY_DER_SHA256);
});

test("the release job's pre-flight accepts the pinned key (check-pinned)", () => {
  const script = path.join(__dirname, "..", "..", "scripts", "release-signing.js");
  const r = spawnSync(process.execPath, [script, "check-pinned"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});

// The guard stays: a placeholder file (e.g. a fork or a botched rotation) is
// still never a key, so nothing would verify and nothing would be flashed.
test("a placeholder key file is still refused as no key (guard)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relkey-"));
  const file = path.join(dir, "placeholder.pub");
  fs.writeFileSync(file, `# ${PLACEHOLDER_MARKER} - DO NOT SHIP\n`);
  const t = loadTrustedKeys(file, file);
  assert.equal(t.keys.length, 0);
  assert.match(t.problems.join(";"), /placeholder/);
});

// Secret model: RELEASE_SIGNING_KEY is a plain repository secret. No workflow
// may require a GitHub Environment for it, it reaches steps only through
// `env:`, it is never echoed, and a missing secret fails the release by name.
test("workflows: repository secret only, no environment, never echoed, fails clearly when missing", () => {
  const dir = path.join(__dirname, "..", "..", ".github", "workflows");
  for (const name of fs.readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) {
    const text = fs.readFileSync(path.join(dir, name), "utf8");
    assert.doesNotMatch(text, /^\s*environment:/m, `${name}: no GitHub Environment is required`);
    for (const line of text.split(/\r?\n/)) {
      if (!line.includes("RELEASE_SIGNING_KEY") || /^\s*#/.test(line)) continue;
      assert.doesNotMatch(line, /\becho\b[^#]*\$\{?RELEASE_SIGNING_KEY\b/, `${name}: never echoed: ${line.trim()}`);
      if (line.includes("secrets.RELEASE_SIGNING_KEY")) {
        assert.match(line, /^\s*RELEASE_SIGNING_KEY: \$\{\{ secrets\.RELEASE_SIGNING_KEY \}\}\s*$/, `${name}: only via env: ${line.trim()}`);
      }
    }
  }
  const build = fs.readFileSync(path.join(dir, "build.yml"), "utf8");
  assert.match(build, /Repository secret RELEASE_SIGNING_KEY is not set/);
  assert.doesNotMatch(build, /set -x/);
  // The presence check comes before anything is downloaded or published.
  const check = build.indexOf("Release signing secret present?");
  assert.ok(check > 0 && check < build.indexOf("Download all artifacts") && check < build.indexOf("Create Release"));
});
