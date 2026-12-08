/**
 * Catalog rules that do not need the network: which asset is an application
 * image, the safety floor configuration cannot remove, and cache pruning.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { assetRules, pickImageAsset, resolveCandidate, pruneCache } = require("../dist/S1TTXX/fwu/catalog");

test("default rules pick the application image for each device class", () => {
  assert.equal(assetRules("interface").accepts("S1TTXX-firmware-3.1.0.bin"), true);
  assert.equal(assetRules("powerbank").accepts("P1TT2C-firmware-3.0.4.bin"), true);
  assert.equal(assetRules("interface").accepts("S1TTXX-firmware-3.1.0.hex"), false);
  assert.equal(assetRules("interface").accepts("P1TT2C-firmware-3.0.4.bin"), false);
});

test("merged and bootloader images are refused by default", () => {
  assert.equal(assetRules("interface").accepts("S1TTXX-merged-3.1.0.bin"), false);
  assert.equal(assetRules("powerbank").accepts("P1TT2C-firmware-3.0.4-merged.bin"), false);
  assert.equal(assetRules("interface").accepts("S1TTXX-bootloader-3.1.0.bin"), false);
});

test("no configuration can re-admit a merged or bootloader image", () => {
  // Even a pattern that accepts everything cannot open the floor: a merged
  // image through the update path bricks the device.
  const permissive = { provider: "github", repo: "a/b", assetPattern: ".*" };
  assert.equal(assetRules("interface", permissive).accepts("anything-merged.bin"), false);
  assert.equal(assetRules("interface", permissive).accepts("x-BOOTLOADER-y.bin"), false);
  assert.equal(assetRules("interface", permissive).accepts("app.bin"), true);
});

test("a source can tighten the rules with its own reject pattern", () => {
  const src = { provider: "github", repo: "a/b", rejectPattern: "-rc\\d*\\.bin$" };
  assert.equal(assetRules("interface", src).accepts("S1TTXX-firmware-3.1.0-rc1.bin"), false);
  assert.equal(assetRules("interface", src).accepts("S1TTXX-firmware-3.1.0.bin"), true);
});

test("a source can rename its assets", () => {
  const src = { provider: "github", repo: "a/b", assetPattern: "^board-app-v[0-9.]+\\.bin$" };
  assert.equal(assetRules("interface", src).accepts("board-app-v2.0.1.bin"), true);
  assert.equal(assetRules("interface", src).accepts("S1TTXX-firmware-3.1.0.bin"), false);
});

test("trace builds, SBOMs and signatures are never OTA images, whatever the pattern", () => {
  const permissive = { provider: "github", repo: "a/b", assetPattern: ".*" };
  for (const rules of [assetRules("interface"), assetRules("interface", permissive)]) {
    assert.equal(rules.accepts("S1TTXX-firmware-3.1.0-trace.bin"), false);
    assert.equal(rules.accepts("S1TTXX-trace-3.1.0.bin"), false);
    assert.equal(rules.accepts("S1TTXX-firmware-3.1.0.spdx.json"), false);
    assert.equal(rules.accepts("S1TTXX-firmware-3.1.0.cdx.json"), false);
    assert.equal(rules.accepts("S1TTXX-firmware-3.1.0-sbom.bin"), false);
    assert.equal(rules.accepts("S1TTXX-firmware-3.1.0.bin.sig"), false);
  }
});

test("pickImageAsset: canonical name first, a lone match next, several is ambiguous", () => {
  const rules = assetRules("interface");
  const v = [3, 1, 0];
  assert.deepEqual(
    pickImageAsset(["S1TTXX-firmware-3.1.0-x.bin", "S1TTXX-firmware-3.1.0.bin", "S1TTXX-firmware-3.1.0.bin.sig"], rules, "S1TTXX", v),
    { kind: "image", name: "S1TTXX-firmware-3.1.0.bin" }
  );
  assert.deepEqual(pickImageAsset(["S1TTXX-firmware-3.1.0-x.bin"], rules, "S1TTXX", v), {
    kind: "image",
    name: "S1TTXX-firmware-3.1.0-x.bin",
  });
  assert.deepEqual(pickImageAsset(["S1TTXX-firmware-3.1.0-y.bin", "S1TTXX-firmware-3.1.0-x.bin"], rules, "S1TTXX", v), {
    kind: "ambiguous",
    names: ["S1TTXX-firmware-3.1.0-x.bin", "S1TTXX-firmware-3.1.0-y.bin"],
  });
  // The canonical name of ANOTHER version does not count as canonical here.
  assert.equal(pickImageAsset(["S1TTXX-firmware-3.0.9.bin", "S1TTXX-firmware-3.1.0-x.bin"], rules, "S1TTXX", v).kind, "ambiguous");
  assert.deepEqual(pickImageAsset(["metadata.json", "S1TTXX-merged-3.1.0.bin", undefined], rules, "S1TTXX", v), { kind: "none" });
});

test("an unconfigured device class resolves to nothing, without touching the network", async () => {
  const warnings = [];
  const r = await resolveCandidate("interface", {
    channel: "stable",
    sources: {},
    token: null,
    cliVersion: [0, 4, 0],
    cacheDir: os.tmpdir(),
    cacheKeepPerKind: 2,
    warnings,
  });
  assert.equal(r, null);
  assert.deepEqual(warnings, []);
});

test("pruning keeps the newest images per class and never the one just resolved", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prune-"));
  const make = (name, ageSeconds) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, "x");
    const t = Date.now() / 1000 - ageSeconds;
    fs.utimesSync(p, t, t);
    return p;
  };
  make("interface-v1.0.0-a.bin", 400);
  make("interface-v1.1.0-a.bin", 300);
  const protectedOld = make("interface-v0.9.0-a.bin", 900); // oldest, but in use
  make("interface-v1.2.0-a.bin", 100);
  make("powerbank-v3.0.0-b.bin", 999); // other class: untouched
  make("interface-v9.9.9-a.bin.part", 1); // in-progress download: untouched

  const removed = (await pruneCache(dir, "interface", 2, protectedOld)).map((p) => path.basename(p));
  const left = fs.readdirSync(dir).sort();

  // keep = 2 means two images in total: the one in use plus the newest other.
  assert.deepEqual(
    removed.sort(),
    ["interface-v1.0.0-a.bin", "interface-v1.1.0-a.bin"].sort()
  );
  assert.ok(left.includes("interface-v0.9.0-a.bin"), "the image in use survives");
  assert.ok(left.includes("interface-v1.2.0-a.bin"), "the newest other survives");
  assert.equal(left.filter((n) => n.startsWith("interface-") && n.endsWith(".bin")).length, 2);
  assert.ok(left.includes("powerbank-v3.0.0-b.bin"), "another class is untouched");
  assert.ok(left.includes("interface-v9.9.9-a.bin.part"), "a partial download is untouched");
});

// ---------------------------------------------------------------------------
// `dir` provider: a local release folder, for emulator and bench tests of a
// firmware build before it is published.
// ---------------------------------------------------------------------------

const { ensureImage } = require("../dist/S1TTXX/fwu/catalog");
const { testSigner } = require("./helpers/signing");

/**
 * A local release folder. Every `.bin` gets a `.sig` next to it (selection
 * only looks for its presence; ensureImage verifies it) unless `unsigned`
 * lists its path: an unsigned release is never offered.
 */
function localReleases(layout, { unsigned = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fwu-dir-"));
  for (const [rel, body] of Object.entries(layout)) {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
    if (rel.endsWith(".bin") && !unsigned.includes(rel)) fs.writeFileSync(`${p}.sig`, Buffer.alloc(64));
  }
  return root;
}

function dirOpts(root, extra = {}) {
  return {
    channel: "stable",
    sources: { interface: { provider: "dir", path: root }, powerbank: { provider: "dir", path: root } },
    token: null,
    cliVersion: [0, 4, 0],
    cacheDir: fs.mkdtempSync(path.join(os.tmpdir(), "fwu-cache-")),
    cacheKeepPerKind: 2,
    warnings: [],
    ...extra,
  };
}

test("dir: the newest stable tag folder wins, pre-releases only on beta", async () => {
  const root = localReleases({
    "v3.1.0/S1TTXX-firmware-3.1.0.bin": "a",
    "v3.2.0/S1TTXX-firmware-3.2.0.bin": "bb",
    "dev-v3.3.0/S1TTXX-firmware-3.3.0.bin": "ccc",
    "v3.4.0/S1TTXX-firmware-3.4.0.bin": "dddd",
    "v3.4.0/PRERELEASE": "",
  });
  const stable = await resolveCandidate("interface", dirOpts(root));
  assert.equal(stable.tag, "v3.2.0");
  assert.equal(stable.prerelease, false);
  assert.equal(stable.assetSizeBytes, 2);
  const beta = await resolveCandidate("interface", dirOpts(root, { channel: "beta" }));
  assert.equal(beta.tag, "v3.4.0");
  assert.equal(beta.prerelease, true);
});

test("dir: flat .bin files take their version from the file name", async () => {
  const root = localReleases({
    "P1TT2C-firmware-3.1.0.bin": "x",
    "P1TT2C-firmware-3.2.5.bin": "yy",
    "P1TT2C-firmware-9.9.9-merged.bin": "never",
  });
  const c = await resolveCandidate("powerbank", dirOpts(root));
  assert.equal(c.tag, "v3.2.5");
  assert.equal(c.assetName, "P1TT2C-firmware-3.2.5.bin");
});

test("dir: the merged/bootloader floor and the CLI floor still apply", async () => {
  const root = localReleases({
    "v4.0.0/S1TTXX-merged-4.0.0.bin": "never",
    "v3.9.0/S1TTXX-firmware-3.9.0.bin": "z",
    "v3.9.0/metadata.json": JSON.stringify({ min_cli_version: "9.0.0" }),
    "v3.8.0/S1TTXX-firmware-3.8.0.bin": "ok",
  });
  const o = dirOpts(root);
  const c = await resolveCandidate("interface", o);
  assert.equal(c.tag, "v3.8.0");
  assert.ok(o.warnings.some((w) => /v4\.0\.0.*no asset/.test(w)));
  assert.ok(o.warnings.some((w) => /v3\.9\.0.*needs station-cli >= 9\.0\.0/.test(w)));
});

test("dir: the canonical image wins; several without it skip only that release", async () => {
  const root = localReleases({
    "v3.3.0/S1TTXX-firmware-3.3.0-a.bin": "a",
    "v3.3.0/S1TTXX-firmware-3.3.0-b.bin": "b",
    "v3.2.0/S1TTXX-firmware-3.2.0-trace.bin": "trace",
    "v3.2.0/S1TTXX-firmware-3.2.0-extra.bin": "extra",
    "v3.2.0/S1TTXX-firmware-3.2.0.bin": "good",
    "v3.2.0/S1TTXX-firmware-3.2.0.spdx.json": "{}",
  });
  const o = dirOpts(root);
  const c = await resolveCandidate("interface", o);
  assert.equal(c.tag, "v3.2.0");
  assert.equal(c.assetName, "S1TTXX-firmware-3.2.0.bin");
  assert.ok(o.warnings.some((w) => /v3\.3\.0 .*several OTA images/.test(w)), o.warnings.join("\n"));

  const flat = localReleases({
    "P1TT2C-firmware-3.4.0-a.bin": "a",
    "P1TT2C-firmware-3.4.0-b.bin": "b",
    "P1TT2C-firmware-3.3.0.bin": "ok",
  });
  const o2 = dirOpts(flat);
  const c2 = await resolveCandidate("powerbank", o2);
  assert.equal(c2.tag, "v3.3.0");
  assert.ok(o2.warnings.some((w) => /v3\.4\.0 .*several OTA images/.test(w)), o2.warnings.join("\n"));
});

test("dir: a release without its .sig is skipped for the newest signed one; none signed offers nothing", async () => {
  const root = localReleases(
    { "v3.3.0/S1TTXX-firmware-3.3.0.bin": "a", "v3.2.0/S1TTXX-firmware-3.2.0.bin": "b" },
    { unsigned: ["v3.3.0/S1TTXX-firmware-3.3.0.bin"] }
  );
  const o = dirOpts(root);
  const c = await resolveCandidate("interface", o);
  assert.equal(c.tag, "v3.2.0");
  assert.ok(o.warnings.some((w) => /v3\.3\.0 .*has no S1TTXX-firmware-3\.3\.0\.bin\.sig/.test(w)), o.warnings.join("\n"));

  const none = localReleases(
    { "v3.3.0/S1TTXX-firmware-3.3.0.bin": "a" },
    { unsigned: ["v3.3.0/S1TTXX-firmware-3.3.0.bin"] }
  );
  const o2 = dirOpts(none);
  assert.equal(await resolveCandidate("interface", o2), null);
  assert.ok(o2.warnings.some((w) => /is signed \(newest unsigned: v3\.3\.0\) — keeping the firmware/.test(w)), o2.warnings.join("\n"));

  // The dev-only override lets the newest unsigned bench build through, as before signing.
  const o3 = dirOpts(none, { env: { STATION_CLI_ALLOW_UNSIGNED_FIRMWARE: "1" } });
  assert.equal((await resolveCandidate("interface", o3)).tag, "v3.3.0");
});

test("dir: the image is copied into the cache and reused when intact", async () => {
  const root = localReleases({ "v3.2.0/S1TTXX-firmware-3.2.0.bin": Buffer.from([1, 2, 3, 4]) });
  const signer = testSigner();
  signer.signFile(path.join(root, "v3.2.0/S1TTXX-firmware-3.2.0.bin"));
  const o = dirOpts(root, { releaseSigningKey: signer.pubFile });
  const c = await resolveCandidate("interface", o);
  const p1 = await ensureImage(c, o);
  assert.deepEqual([...fs.readFileSync(p1)], [1, 2, 3, 4]);
  assert.ok(p1.startsWith(o.cacheDir));
  const p2 = await ensureImage(c, o);
  assert.equal(p2, p1);
  assert.equal(fs.existsSync(`${p1}.part`), false);
});

test("dir: a missing folder is a warning, not a crash", async () => {
  const o = dirOpts("/nonexistent/fwu-dir");
  assert.equal(await resolveCandidate("interface", o), null);
  assert.ok(o.warnings[0].startsWith("Cannot read firmware folder /nonexistent/fwu-dir"));
});

test("a release listing already fetched this run is reused, not fetched again", async () => {
  const warnings = [];
  const cache = new Map([["acme/pack", [{ tag_name: "v3.0.4", assets: [{ name: "P1TT2C-firmware-3.0.4.bin", url: "u" }] }]]]);
  const r = await resolveCandidate("powerbank", {
    channel: "stable",
    sources: { powerbank: { provider: "github", repo: "Acme/Pack" } },
    token: null,
    cliVersion: [0, 4, 0],
    cacheDir: os.tmpdir(),
    cacheKeepPerKind: 2,
    warnings,
    releaseCache: cache,
  });
  // No compatibility data: fail closed — but from the cached listing. A
  // network fetch would have warned "Cannot list releases".
  assert.equal(r, null);
  assert.ok(warnings.every((w) => !/Cannot list releases/.test(w)), warnings.join("\n"));
  assert.ok(warnings.some((w) => /no compatibility data/.test(w)));
});
