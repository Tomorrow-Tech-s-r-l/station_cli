// EN 18031-1 SUM-2: firmware images are verified against the pinned
// release-signing key (Ed25519, detached `<asset>.sig`) before they are cached
// and again on the bytes streamed to the device. Fail closed on a missing,
// bad or wrong-key signature and on a placeholder key. Keys are throwaway
// pairs generated at test time (tests/helpers/signing.js); no private key is
// ever written to disk.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  PLACEHOLDER_MARKER,
  SignatureError,
  embeddedKeyFile,
  loadTrustedKeys,
  parseKeyFile,
  verifyDetached,
  assertSigned,
} = require("../dist/utils/release_signature");
const { ensureImage, pruneCache, resolveCandidate } = require("../dist/S1TTXX/fwu/catalog");
const { runEngine, loadState } = require("../dist/S1TTXX/fwu/engine");
const { runStationFirmwareUpdate } = require("../dist/S1TTXX/cli/commands/firmware_update");
const { defaultGates } = require("../dist/S1TTXX/fwu/policy");
const { JsonlLog } = require("../dist/utils/jsonl_log");
const { setModel } = require("../dist/utils/model");
const { FakeStation } = require("./helpers/fake_station");
const { testSigner } = require("./helpers/signing");

setModel("S1TT30");

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const IMAGE = Buffer.from(Array.from({ length: 200 }, (_, i) => (i * 7) & 0xff));

/** A `dir` release folder holding one interface image, signed by `signer` unless null. */
function dirRelease(signer, body = IMAGE) {
  const root = tmp("fwu-sig-dir-");
  const file = path.join(root, "v3.1.0", "S1TTXX-firmware-3.1.0.bin");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  if (signer) signer.signFile(file);
  return { root, file };
}

function catalogOpts(root, extra = {}) {
  const dir = tmp("fwu-sig-");
  return {
    channel: "stable",
    sources: { interface: { provider: "dir", path: root } },
    token: null,
    cliVersion: [0, 5, 0],
    cacheDir: path.join(dir, "cache"),
    cacheKeepPerKind: 2,
    warnings: [],
    env: {},
    logFile: path.join(dir, "cli.jsonl"),
    ...extra,
  };
}
const withLog = (o) => ({ ...o, log: new JsonlLog(o.logFile, { cat: "firmware", svc: "test", trace: "t" }) });

// --- keys ------------------------------------------------------------------

/** A key file holding only the placeholder marker: never a key (guard). */
function placeholderKeyFile() {
  const file = path.join(tmp("fwu-sig-ph-"), "release-signing.pub");
  fs.writeFileSync(file, `# ${PLACEHOLDER_MARKER} - DO NOT SHIP\n`);
  return file;
}

test("the key file shipped in the repository is a real Ed25519 key (fingerprint: tests/unit/release_signing_key.test.js)", () => {
  const text = fs.readFileSync(embeddedKeyFile(), "utf8");
  assert.ok(!text.includes(PLACEHOLDER_MARKER));
  const t = loadTrustedKeys(null);
  assert.equal(t.keys.length, 1);
  assert.deepEqual(t.problems, []);
});

test("a placeholder key file gives no key", () => {
  const ph = placeholderKeyFile();
  const t = loadTrustedKeys(ph, ph);
  assert.equal(t.keys.length, 0, "a placeholder is never a key");
  assert.match(t.problems.join(";"), /placeholder/);
});

test("only Ed25519 PEM public keys are accepted", () => {
  const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 1024 }).publicKey.export({ type: "spki", format: "pem" });
  assert.match(parseKeyFile(rsa).problem, /expected ed25519/);
  assert.match(parseKeyFile("garbage").problem, /no PEM public key/);
  const ed = testSigner().publicKey.export({ type: "spki", format: "pem" });
  const parsed = parseKeyFile(`# comment above\n${ed}# and below\n`);
  assert.equal(parsed.problem, null);
  assert.equal(parsed.keys.length, 1);
});

test("the configured key and the embedded one are both trusted; a missing configured file is reported", () => {
  const a = testSigner();
  const t = loadTrustedKeys(a.pubFile, a.pubFile);
  assert.equal(t.keys.length, 1, "the same file is read once");
  const missing = loadTrustedKeys("/nonexistent/key.pub", a.pubFile);
  assert.equal(missing.keys.length, 1);
  assert.match(missing.problems.join(";"), /ENOENT/);
});

test("verifyDetached: good passes; tampered data, wrong key and wrong length fail", () => {
  const a = testSigner();
  const b = testSigner();
  const sig = a.sign(IMAGE);
  assert.equal(verifyDetached(IMAGE, sig, [a.publicKey]), true);
  const tampered = Buffer.from(IMAGE);
  tampered[10] ^= 1;
  assert.equal(verifyDetached(tampered, sig, [a.publicKey]), false);
  assert.equal(verifyDetached(IMAGE, sig, [b.publicKey]), false);
  assert.equal(verifyDetached(IMAGE, sig, [b.publicKey, a.publicKey]), true, "any trusted key (rotation)");
  assert.equal(verifyDetached(IMAGE, sig.subarray(0, 63), [a.publicKey]), false);
  assert.equal(verifyDetached(IMAGE, Buffer.from(sig.toString("base64")), [a.publicKey]), false);
});

test("assertSigned with no usable key refuses (fail closed)", () => {
  const a = testSigner();
  const dir = tmp("fwu-sig-");
  const file = path.join(dir, "img.bin");
  fs.writeFileSync(file, IMAGE);
  a.signFile(file);
  const ph = placeholderKeyFile();
  assert.throws(
    () => assertSigned(IMAGE, `${file}.sig`, loadTrustedKeys(ph, ph), "img"),
    (e) => e instanceof SignatureError && /no release-signing public key/.test(e.message)
  );
});

// --- catalog: ensureImage ------------------------------------------------

test("ensureImage: a correctly signed image is cached with its signature", async () => {
  const signer = testSigner();
  const { root } = dirRelease(signer);
  const o = catalogOpts(root, { releaseSigningKey: signer.pubFile });
  const c = await resolveCandidate("interface", o);
  assert.match(c.signatureUrl, /^file:\/\/.*\.bin\.sig$/);
  const p = await ensureImage(c, o);
  assert.deepEqual(fs.readFileSync(p), IMAGE);
  assert.ok(fs.existsSync(`${p}.sig`));
});

for (const [name, setup, why] of [
  [
    "a tampered image",
    (signer) => {
      const r = dirRelease(signer);
      const body = Buffer.from(IMAGE);
      body[0] ^= 0xff;
      fs.writeFileSync(r.file, body);
      return { ...r, key: signer.pubFile };
    },
    /does not verify/,
  ],
  [
    "a modified signature",
    (signer) => {
      const r = dirRelease(signer);
      const sig = fs.readFileSync(`${r.file}.sig`);
      sig[10] ^= 0x01;
      fs.writeFileSync(`${r.file}.sig`, sig);
      return { ...r, key: signer.pubFile };
    },
    /does not verify/,
  ],
  [
    // Selection never offers an unsigned release; ensureImage still refuses
    // a candidate that reaches it without one.
    "a missing .sig",
    (signer) => ({ ...dirRelease(signer), key: signer.pubFile, unsign: true }),
    /publishes no .*\.sig/,
  ],
  ["a signature by another key", (signer) => ({ ...dirRelease(testSigner()), key: signer.pubFile }), /does not verify/],
  [
    "the placeholder key",
    (signer) => {
      const ph = placeholderKeyFile();
      return { ...dirRelease(signer), key: ph, trustedKeys: loadTrustedKeys(ph, ph) };
    },
    /no release-signing public key/,
  ],
]) {
  test(`ensureImage refuses ${name}, logs it, and leaves nothing in the cache`, async () => {
    const signer = testSigner();
    const { root, key, unsign, trustedKeys } = setup(signer);
    const o = withLog(catalogOpts(root, { releaseSigningKey: key, ...(trustedKeys ? { trustedKeys } : {}) }));
    let c = await resolveCandidate("interface", o);
    if (unsign) c = { ...c, signatureUrl: null };
    await assert.rejects(() => ensureImage(c, o), (e) => e instanceof SignatureError && why.test(e.message));
    assert.deepEqual(fs.readdirSync(o.cacheDir), [], "no image and no signature left to flash later");
    const log = fs.readFileSync(o.logFile, "utf8");
    assert.match(log, /"lvl":"error".*signature verification failed/);
  });
}

test("a cached image whose cached signature no longer verifies is fetched again and re-verified", async () => {
  const signer = testSigner();
  const { root } = dirRelease(signer);
  const o = catalogOpts(root, { releaseSigningKey: signer.pubFile });
  const c = await resolveCandidate("interface", o);
  const p = await ensureImage(c, o);
  fs.writeFileSync(`${p}.sig`, Buffer.alloc(64)); // corrupt the cached signature
  const again = await ensureImage(c, o);
  assert.equal(again, p);
  assert.ok(o.warnings.some((w) => /not reused/.test(w)));
  assert.equal(verifyDetached(fs.readFileSync(p), fs.readFileSync(`${p}.sig`), [signer.publicKey]), true);

  // And a cached image swapped behind our back is refused, not flashed.
  const evil = Buffer.alloc(IMAGE.length, 0x5a); // same size, so only the signature can tell
  fs.writeFileSync(path.join(root, "v3.1.0", "S1TTXX-firmware-3.1.0.bin"), evil);
  fs.writeFileSync(p, evil);
  await assert.rejects(() => ensureImage(c, o), SignatureError);
});

test("dev-only override: a dir image without .sig passes only with STATION_CLI_ALLOW_UNSIGNED_FIRMWARE=1, and is logged", async () => {
  const { root } = dirRelease(null);
  const o = withLog(catalogOpts(root, { env: { STATION_CLI_ALLOW_UNSIGNED_FIRMWARE: "1" } }));
  const c = await resolveCandidate("interface", o);
  const p = await ensureImage(c, o);
  assert.deepEqual(fs.readFileSync(p), IMAGE);
  assert.ok(o.warnings.some((w) => /WITHOUT signature verification/.test(w)));
  assert.match(fs.readFileSync(o.logFile, "utf8"), /"lvl":"warn".*unsigned firmware image allowed/);
});

test("dev-only override never applies to a GitHub release, and a present .sig is still verified", async () => {
  const signer = testSigner();
  // A GitHub candidate (https URL) with no signature: refused even with the override.
  const o = catalogOpts("/nonexistent", { env: { STATION_CLI_ALLOW_UNSIGNED_FIRMWARE: "1" }, releaseSigningKey: signer.pubFile });
  const { unsignedPermitted } = require("../dist/S1TTXX/fwu/catalog");
  assert.equal(
    unsignedPermitted({ assetUrl: "https://api.github.com/assets/1", signatureUrl: null }, o),
    false
  );
  // A dir image WITH a bad .sig: the override does not skip it.
  const { root } = dirRelease(testSigner());
  const o2 = catalogOpts(root, { env: { STATION_CLI_ALLOW_UNSIGNED_FIRMWARE: "1" }, releaseSigningKey: signer.pubFile });
  const c = await resolveCandidate("interface", o2);
  await assert.rejects(() => ensureImage(c, o2), SignatureError);
});

test("pruneCache counts images only and removes each image's signature with it", async () => {
  const dir = tmp("fwu-prune-");
  for (const n of ["interface-v1-a.bin", "interface-v2-b.bin", "interface-v3-c.bin"]) {
    fs.writeFileSync(path.join(dir, n), "x");
    fs.writeFileSync(path.join(dir, `${n}.sig`), "s");
  }
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(dir, "interface-v1-a.bin"), old, old);
  await pruneCache(dir, "interface", 2, path.join(dir, "interface-v3-c.bin"));
  assert.deepEqual(fs.readdirSync(dir).sort(), [
    "interface-v2-b.bin",
    "interface-v2-b.bin.sig",
    "interface-v3-c.bin",
    "interface-v3-c.bin.sig",
  ]);
});

// --- flash session and engine ---------------------------------------------

test("the flash session refuses before any frame reaches the device when verifyImage throws", async () => {
  const station = new FakeStation({ boards: { 0: { version: "3.0.3", slots: [] } } });
  const file = path.join(tmp("fwu-sess-"), "img.bin");
  fs.writeFileSync(file, IMAGE);
  const r = await runStationFirmwareUpdate(station, {
    boardAddress: 0,
    imagePath: file,
    version: 0x030100,
    verifyImage: () => {
      throw new SignatureError("nope");
    },
  });
  assert.equal(r.success, false);
  assert.equal(r.error.stage, "SIGNATURE");
  assert.equal(station.log.length, 0, "the device was never touched");
});

function engineOptions(root, extra = {}) {
  const dir = tmp("fwu-sig-engine-");
  const logFile = path.join(dir, "cli.jsonl");
  return {
    channel: "stable",
    cliVersion: [0, 5, 0],
    gates: defaultGates({ cliVersion: [0, 5, 0], maxTargets: 0, kinds: ["interface"] }),
    filter: { boards: [0], slots: [], skipPowerbanks: true },
    online: true,
    sources: { interface: { provider: "dir", path: root } },
    token: null,
    cacheDir: path.join(dir, "cache"),
    cacheKeepPerKind: 2,
    stateFile: path.join(dir, "state.json"),
    apply: true,
    dryRun: false,
    attemptsPerTarget: 2,
    maxDurationMs: 0,
    verbose: false,
    interChunkDelayMs: 0,
    trace: "fwu-sig",
    log: new JsonlLog(logFile, { cat: "firmware", svc: "fwu_engine", trace: "fwu-sig" }),
    holdsLock: true,
    postFlashSettleMs: 0,
    dataResendBackoffMs: [0, 0, 0],
    logFile,
    ...extra,
  };
}

test("engine: a signed image is flashed through the real catalog", async () => {
  const signer = testSigner();
  const { root } = dirRelease(signer);
  const station = new FakeStation({ boards: { 0: { version: "3.0.3", slots: [] } } });
  const report = await runEngine(station, "S1TT30", engineOptions(root, { releaseSigningKey: signer.pubFile }));
  const r = report.results.find((x) => x.label === "interface board 0");
  assert.equal(r.success, true, JSON.stringify(r.error));
  assert.equal(r.verifiedVersion, "3.1.0");
});

test("engine: a candidate whose signature fails is refused as SIGNATURE, the board untouched and NOT quarantined", async () => {
  const signer = testSigner();
  const { root } = dirRelease(testSigner()); // signed, but not by the trusted key
  const station = new FakeStation({ boards: { 0: { version: "3.0.3", slots: [] } } });
  const opts = engineOptions(root, { releaseSigningKey: signer.pubFile });
  const report = await runEngine(station, "S1TT30", opts);
  const r = report.results.find((x) => x.label === "interface board 0");
  assert.equal(report.success, false);
  assert.equal(r.success, false);
  assert.equal(r.error.stage, "SIGNATURE");
  assert.equal(station.fwuFramesTo(0), 0, "no FWU frame was sent");
  assert.deepEqual(loadState(opts.stateFile).quarantine, {}, "a later signed release or key is not held back");
  assert.match(fs.readFileSync(opts.logFile, "utf8"), /signature verification failed/);
});

// --- selection: skip unsigned, never downgrade (contract I6) ---------------

/** A `dir` source with several interface releases; `signed` lists the tags given a valid .sig. */
function dirReleases(signer, versions, signed) {
  const root = tmp("fwu-sig-multi-");
  for (const v of versions) {
    const file = path.join(root, `v${v}`, `S1TTXX-firmware-${v}.bin`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, IMAGE);
    if (signed.includes(v)) signer.signFile(file);
  }
  return root;
}

const planItem = (report) => report.plan.items.find((i) => i.label === "interface board 0");

test("engine: nothing signed at all — nothing flashed, the run SUCCEEDS, and one clear line says why", async () => {
  const signer = testSigner();
  const root = dirReleases(signer, ["3.1.0", "3.0.9"], []);
  const station = new FakeStation({ boards: { 0: { version: "3.0.3", slots: [] } } });
  const opts = engineOptions(root, { releaseSigningKey: signer.pubFile });
  const report = await runEngine(station, "S1TT30", opts);
  assert.equal(report.success, true, "an unsigned release never fails the run");
  assert.equal(report.results.length, 0);
  assert.equal(planItem(report).skipReason, "NO_RELEASE");
  assert.equal(station.fwuFramesTo(0), 0, "the board keeps the build it runs");
  assert.ok(
    report.warnings.some((w) =>
      /No eligible S1TTXX release .* is signed \(newest unsigned: v3\.1\.0\) — keeping the firmware the devices run now/.test(w)
    ),
    report.warnings.join("\n")
  );
  assert.deepEqual(loadState(opts.stateFile).quarantine, {});
});

test("engine: the newest release is unsigned — the newest SIGNED one newer than the board is flashed", async () => {
  const signer = testSigner();
  const root = dirReleases(signer, ["3.1.0", "3.0.9", "3.0.5"], ["3.0.9", "3.0.5"]);
  const station = new FakeStation({ boards: { 0: { version: "3.0.3", slots: [] } } });
  const report = await runEngine(station, "S1TT30", engineOptions(root, { releaseSigningKey: signer.pubFile }));
  const r = report.results.find((x) => x.label === "interface board 0");
  assert.equal(report.success, true, JSON.stringify(r && r.error));
  assert.equal(r.verifiedVersion, "3.0.9");
  assert.ok(report.warnings.some((w) => /Release v3\.1\.0 .* has no .*\.sig/.test(w)), report.warnings.join("\n"));
});

for (const force of [false, true]) {
  test(`engine: the only signed release is OLDER than the board — kept, never downgraded${force ? " (even with --force)" : ""}`, async () => {
    const signer = testSigner();
    const root = dirReleases(signer, ["3.1.0", "3.0.1"], ["3.0.1"]);
    const station = new FakeStation({ boards: { 0: { version: "3.0.3", slots: [] } } });
    const opts = engineOptions(root, { releaseSigningKey: signer.pubFile });
    if (force) opts.gates = { ...opts.gates, force: true };
    const report = await runEngine(station, "S1TT30", opts);
    assert.equal(report.success, true);
    assert.equal(report.results.length, 0);
    assert.equal(planItem(report).skipReason, "NEWER_THAN_RELEASE");
    assert.match(planItem(report).detail, /installed 3\.0\.3 is newer than v3\.0\.1/);
    assert.equal(station.fwuFramesTo(0), 0, "no FWU frame was sent");
  });
}
