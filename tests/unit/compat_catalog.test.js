// Firmware candidate selection from compatibility.json (catalog.ts
// selectGithubCandidate + engine.ts installedSet), and where the file comes
// from (compat/source.ts): network, cache, bundled copy, or nothing (fail
// closed). Release listings are the real tags of the firmware repositories
// (tests/fixtures/releases) with synthetic assets. Run with `npm test`.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { selectGithubCandidate, resolveCandidate, releaseListingProblem } = require("../../dist/S1TTXX/fwu/catalog");
const { HttpError } = require("../../dist/S1TTXX/fwu/http");
const { installedSet } = require("../../dist/S1TTXX/fwu/engine");
const { loadCompatibility, compatFetcher } = require("../../dist/compat/source");
const { parseCompatibility } = require("../../dist/compat/compatibility");

const FIXTURES = path.join(__dirname, "..", "fixtures");
const compatText = fs.readFileSync(path.join(FIXTURES, "compat", "compatibility.json"), "utf8");
const compatDoc = () => parseCompatibility(compatText).doc;
const SOURCES = {
  interface: { provider: "github", repo: "Tomorrow-Tech-s-r-l/S1TTXX-firmware" },
  powerbank: { provider: "github", repo: "Tomorrow-Tech-s-r-l/P1TT2C-firmware" },
};

/**
 * GitHub API shape from a fixture listing, one app image per release, each
 * with its detached `<image>.sig` (signed era) — the decoy `.sig` listed
 * FIRST, as the contract's selector tests require (K7/F2).
 */
function githubReleases(name, family) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES, "releases", `${name}.json`), "utf8")).map((r, i) => {
    const v = r.tagName.replace(/^(dev-)?v/, "");
    return {
      tag_name: r.tagName,
      draft: r.isDraft,
      prerelease: r.isPrerelease,
      assets: [
        { name: `${family}-firmware-${v}.bin.sig`, url: `https://api.github.com/assets/sig${i}`, size: 64 },
        { name: `${family}-merged-${v}.bin`, url: `https://api.github.com/assets/m${i}`, size: 9 },
        { name: `${family}-firmware-${v}.bin`, url: `https://api.github.com/assets/${i}`, size: 100 + i },
        { name: "metadata.json", url: `https://api.github.com/assets/meta${i}`, size: 50 },
      ],
    };
  });
}
const boards = githubReleases("S1TTXX-firmware", "S1TTXX");
const packs = githubReleases("P1TT2C-firmware", "P1TT2C");

function device(kind, version, extra = {}) {
  return {
    kind,
    boardAddress: 0,
    slotIndex: kind === "powerbank" ? 1 : null,
    name: null,
    versionRaw: version,
    version: version ? version.split(".").map(Number) : null,
    status: 0,
    reachable: true,
    error: null,
    ...extra,
  };
}

function opts({ channel = "stable", cliVersion = [0, 5, 0], cliTag = "dev-v0.5.0", interfaces = [], powerbanks = [], doc = compatDoc() } = {}) {
  const compat = doc ? { doc, origin: "network", location: "x", sequence: doc.sequence, generatedAt: null, error: null } : null;
  return {
    channel,
    sources: SOURCES,
    token: null,
    cliVersion,
    cacheDir: os.tmpdir(),
    cacheKeepPerKind: 2,
    warnings: [],
    compat,
    installed: doc ? installedSet(doc, { cliVersion, channel, cliTag }, interfaces, powerbanks) : [],
  };
}

test("catalog: stable picks the newest production release the rule accepts", async () => {
  const o = opts({ interfaces: [device("interface", "3.0.1")], powerbanks: [device("powerbank", "3.0.2")] });
  const c = await selectGithubCandidate("interface", SOURCES.interface, boards, o);
  assert.equal(c.tag, "v3.0.3");
  assert.deepEqual(c.version, [3, 0, 3]);
  assert.equal(c.prerelease, false);
  assert.equal(c.assetName, "S1TTXX-firmware-3.0.3.bin", "never the merged image");
  assert.deepEqual(c.minCliVersion, [0, 3, 1], "the CLI floor comes from compatibility.json");
  assert.equal(c.compat.sequence, 42);
});

test("catalog: beta skips a newer release whose pack floor is broken", async () => {
  // dev-v3.2.0 is newest but compatible with no pack: v3.0.3 is offered.
  const o = opts({ channel: "beta", interfaces: [device("interface", "3.0.3")], powerbanks: [device("powerbank", "3.0.2")] });
  const c = await selectGithubCandidate("interface", SOURCES.interface, boards, o);
  assert.equal(c.tag, "v3.0.3");
  assert.ok(o.warnings.some((w) => /dev-v3\.2\.0 .*not installable here: .*no compatible P1TT2C/.test(w)), o.warnings.join("\n"));
});

test("catalog: an old CLI is refused by the firmware's own floor", async () => {
  const o = opts({ cliVersion: [0, 3, 0], cliTag: "v0.3.0", interfaces: [device("interface", "3.0.1")] });
  const c = await selectGithubCandidate("interface", SOURCES.interface, boards, o);
  assert.equal(c, null, "every tested release needs station_cli >= 0.3.1");
  assert.ok(o.warnings.some((w) => /v3\.0\.3 .*needs station_cli >= 0\.3\.1/.test(w)));
  // v0.3.0's own floor (S1TTXX >= 3.0.3) also refuses v3.0.1: the reverse rule.
  assert.ok(o.warnings.some((w) => /v3\.0\.1 .*this station-cli \(station_cli v0\.3\.0\) needs S1TTXX >= 3\.0\.3/.test(w)));
});

test("catalog: untested releases are never offered", async () => {
  // v2.0.x are real tags but not in compatibility.json.
  const d = compatDoc();
  for (const t of ["v3.0.3", "v3.0.1", "dev-v3.2.0"]) delete d.components.S1TTXX.releases[t];
  const o = opts({ doc: d, interfaces: [device("interface", "2.0.0")] });
  assert.equal(await selectGithubCandidate("interface", SOURCES.interface, boards, o), null);
  assert.ok(o.warnings.some((w) => /v2\.0\.2 .*untested/.test(w)));
});

test("catalog: a pack image needs a board version that accepts it", async () => {
  const withBoard = opts({ interfaces: [device("interface", "3.0.3")], powerbanks: [device("powerbank", "3.0.0")] });
  assert.equal((await selectGithubCandidate("powerbank", SOURCES.powerbank, packs, withBoard)).tag, "v3.0.2");

  const oldBoard = opts({ interfaces: [device("interface", "3.0.1")], powerbanks: [device("powerbank", "3.0.0")] });
  assert.equal(await selectGithubCandidate("powerbank", SOURCES.powerbank, packs, oldBoard), null, "every pack needs S1TTXX >= 3.0.3");

  const noBoard = opts({ interfaces: [device("interface", null, { reachable: false })] });
  assert.equal(await selectGithubCandidate("powerbank", SOURCES.powerbank, packs, noBoard), null);
  assert.ok(noBoard.warnings.some((w) => /no interface board firmware version could be read/.test(w)));
});

test("catalog: no compatibility data fails closed", async () => {
  const o = opts({ doc: null });
  assert.equal(await selectGithubCandidate("interface", SOURCES.interface, boards, o), null);
  assert.match(o.warnings[0], /fail closed/);
});

test("catalog: a source that is not the repository the file describes is refused", async () => {
  const o = opts({ interfaces: [device("interface", "3.0.1")] });
  const fork = { provider: "github", repo: "someone/S1TTXX-fork" };
  assert.equal(await selectGithubCandidate("interface", fork, boards, o), null);
  assert.match(o.warnings[0], /describes S1TTXX releases of Tomorrow-Tech-s-r-l\/S1TTXX-firmware/);
});

test("catalog: drafts and tags outside the grammar are ignored", async () => {
  const extra = [
    { tag_name: "v9.9.9", draft: true, assets: [{ name: "S1TTXX-firmware-9.9.9.bin", url: "u" }] },
    { tag_name: "nightly", assets: [{ name: "S1TTXX-firmware-9.9.8.bin", url: "u" }] },
  ];
  const d = compatDoc();
  d.components.S1TTXX.releases["v9.9.9"] = { version: "9.9.9", channel: "production", requires: d.components.S1TTXX.releases["v3.0.3"].requires };
  const o = opts({ doc: d, interfaces: [device("interface", "3.0.1")], powerbanks: [device("powerbank", "3.0.2")] });
  assert.equal((await selectGithubCandidate("interface", SOURCES.interface, [...extra, ...boards], o)).tag, "v3.0.3");
});

test("catalog: the canonical image wins over trace builds, SBOMs and decoys listed first", async () => {
  const listing = boards.map((r) =>
    r.tag_name !== "v3.0.3"
      ? r
      : {
          ...r,
          assets: [
            { name: "S1TTXX-firmware-3.0.3-trace.bin", url: "https://api.github.com/assets/trace", size: 7 },
            { name: "S1TTXX-firmware-3.0.3.spdx.json", url: "https://api.github.com/assets/spdx", size: 7 },
            { name: "S1TTXX-firmware-3.0.3.cdx.json", url: "https://api.github.com/assets/cdx", size: 7 },
            { name: "S1TTXX-firmware-3.0.3-debug.bin", url: "https://api.github.com/assets/debug", size: 7 },
            ...r.assets,
          ],
        }
  );
  const o = opts({ interfaces: [device("interface", "3.0.1")], powerbanks: [device("powerbank", "3.0.2")] });
  const c = await selectGithubCandidate("interface", SOURCES.interface, listing, o);
  assert.equal(c.tag, "v3.0.3");
  assert.equal(c.assetName, "S1TTXX-firmware-3.0.3.bin");
  assert.match(c.signatureUrl, /sig/);
});

test("catalog: several OTA images and no canonical name skip that release, not the run", async () => {
  const listing = boards.map((r) =>
    r.tag_name !== "v3.0.3"
      ? r
      : {
          ...r,
          assets: [
            { name: "S1TTXX-firmware-3.0.3-a.bin", url: "https://api.github.com/assets/a", size: 7 },
            { name: "S1TTXX-firmware-3.0.3-a.bin.sig", url: "https://api.github.com/assets/as", size: 64 },
            { name: "S1TTXX-firmware-3.0.3-b.bin", url: "https://api.github.com/assets/b", size: 7 },
            { name: "S1TTXX-firmware-3.0.3-b.bin.sig", url: "https://api.github.com/assets/bs", size: 64 },
          ],
        }
  );
  const o = opts({ interfaces: [device("interface", "3.0.1")], powerbanks: [device("powerbank", "3.0.2")] });
  const c = await selectGithubCandidate("interface", SOURCES.interface, listing, o);
  assert.notEqual(c?.tag, "v3.0.3", "an ambiguous release is never offered");
  assert.ok(
    o.warnings.some((w) => /v3\.0\.3 .*several OTA images \(S1TTXX-firmware-3\.0\.3-a\.bin, S1TTXX-firmware-3\.0\.3-b\.bin\).*skipping/.test(w)),
    o.warnings.join("\n")
  );

  // One non-canonical image alone is still used (older naming).
  const single = boards.map((r) =>
    r.tag_name !== "v3.0.3"
      ? r
      : {
          ...r,
          assets: [
            { name: "S1TTXX-firmware-3.0.3-a.bin", url: "https://api.github.com/assets/a", size: 7 },
            { name: "S1TTXX-firmware-3.0.3-a.bin.sig", url: "https://api.github.com/assets/as", size: 64 },
          ],
        }
  );
  const o2 = opts({ interfaces: [device("interface", "3.0.1")], powerbanks: [device("powerbank", "3.0.2")] });
  const c2 = await selectGithubCandidate("interface", SOURCES.interface, single, o2);
  assert.equal(c2.tag, "v3.0.3");
  assert.equal(c2.assetName, "S1TTXX-firmware-3.0.3-a.bin");
});

// --- where compatibility.json comes from ---------------------------------------

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "compat-src-"));
}
const SRC = { repo: "Tomorrow-Tech-s-r-l/release-compatibility-cli", tag: "current", asset: "compatibility.json" };
const withSeq = (n) => JSON.stringify({ ...JSON.parse(compatText), sequence: n });

test("source: the published file is used and cached", async () => {
  const dir = tmp();
  const cacheFile = path.join(dir, "cache", "compatibility.json");
  const warnings = [];
  const r = await loadCompatibility({ source: SRC, token: null, cacheFile, bundledFile: null, warnings, fetch: async () => Buffer.from(withSeq(43)) });
  assert.equal(r.origin, "network");
  assert.equal(r.sequence, 43);
  assert.equal(JSON.parse(fs.readFileSync(cacheFile, "utf8")).sequence, 43);
  assert.deepEqual(warnings, []);
});

test("source: offline, the cache is used; then the bundled copy; then nothing", async () => {
  const dir = tmp();
  const cacheFile = path.join(dir, "compatibility.json");
  const bundledFile = path.join(dir, "bundled.json");
  const offline = async () => {
    throw new Error("getaddrinfo ENOTFOUND api.github.com");
  };

  fs.writeFileSync(bundledFile, withSeq(40));
  let r = await loadCompatibility({ source: SRC, token: null, cacheFile, bundledFile, warnings: [], fetch: offline });
  assert.equal(r.origin, "bundled");
  assert.match(r.error, /ENOTFOUND/);

  fs.writeFileSync(cacheFile, withSeq(41));
  r = await loadCompatibility({ source: SRC, token: null, cacheFile, bundledFile, warnings: [], fetch: offline });
  assert.equal(r.origin, "cache", "the newer of cache and bundled");

  const warnings = [];
  r = await loadCompatibility({ source: SRC, token: null, cacheFile: path.join(dir, "none.json"), bundledFile: null, warnings, fetch: offline });
  assert.equal(r.origin, "none");
  assert.equal(r.doc, null);
  assert.ok(warnings.some((w) => /no firmware will be installed/.test(w)));
});

test("source: an invalid or stale published file never replaces a good cache", async () => {
  const dir = tmp();
  const cacheFile = path.join(dir, "compatibility.json");
  fs.writeFileSync(cacheFile, withSeq(50));

  let r = await loadCompatibility({ source: SRC, token: null, cacheFile, bundledFile: null, warnings: [], fetch: async () => Buffer.from('{"format":"nope"}') });
  assert.equal(r.origin, "cache");
  assert.match(r.error, /invalid/);

  const warnings = [];
  r = await loadCompatibility({ source: SRC, token: null, cacheFile, bundledFile: null, warnings, fetch: async () => Buffer.from(withSeq(49)) });
  assert.equal(r.origin, "cache");
  assert.equal(r.sequence, 50);
  assert.ok(warnings.some((w) => /older than the cached 50/.test(w)));
  assert.equal(JSON.parse(fs.readFileSync(cacheFile, "utf8")).sequence, 50, "cache untouched");
});

test("installed set: one entry per distinct version, bootloader-only devices left out", () => {
  const d = compatDoc();
  const set = installedSet(
    d,
    { cliVersion: [0, 5, 0], channel: "stable", cliTag: "dev-v0.5.0" },
    [device("interface", "3.0.3"), { ...device("interface", "3.0.3"), boardAddress: 1 }, device("interface", null, { inBootloader: true, reachable: false })],
    [device("powerbank", "3.0.2"), device("powerbank", null, { reachable: false })]
  );
  assert.deepEqual(
    set.map((s) => [s.component, s.label, s.interpretations.map((i) => i.tag)]),
    [
      ["station_cli", "this station-cli", ["dev-v0.5.0"]],
      ["S1TTXX", "interface board 0, interface board 1", ["v3.0.3"]],
      ["P1TT2C", "powerbank slot 1", ["v3.0.2"]],
    ]
  );
});

// SUM-2: the detached signature published next to the image travels with the
// candidate, so ensureImage can verify it. A release without one is SKIPPED
// (contract I6): the newest SIGNED eligible release is offered; when none is
// signed nothing is offered, so the devices keep what they run and the run
// succeeds (the planner never downgrades a newer installed build).
const withSignatures = (releases, signedTags) =>
  releases.map((r) => ({
    ...r,
    assets: r.assets.filter(
      (a) => !a.name.endsWith(".sig") || signedTags === "all" || signedTags.includes(r.tag_name)
    ),
  }));
const stableStation = () =>
  // station-cli v0.3.1 accepts S1TTXX >= 3.0.1, and no pack is docked, so
  // both v3.0.3 and v3.0.1 are eligible here.
  opts({ cliVersion: [0, 3, 1], cliTag: "v0.3.1", interfaces: [device("interface", "3.0.0")] });

test("catalog: the candidate carries the URL of its image's .sig asset", async () => {
  const o = stableStation();
  const c = await selectGithubCandidate("interface", SOURCES.interface, withSignatures(boards, "all"), o);
  assert.equal(c.assetName, "S1TTXX-firmware-3.0.3.bin");
  assert.match(c.signatureUrl, /^https:\/\/api\.github\.com\/assets\/sig\d+$/);
  assert.ok(!o.warnings.some((w) => /publishes no|is signed/.test(w)), o.warnings.join("\n"));
});

test("catalog: a newest release without .sig is passed over for the newest signed one", async () => {
  const all = await selectGithubCandidate("interface", SOURCES.interface, withSignatures(boards, "all"), stableStation());
  const o = stableStation();
  const signedOlder = withSignatures(
    boards,
    boards.map((r) => r.tag_name).filter((t) => t !== all.tag)
  );
  const c = await selectGithubCandidate("interface", SOURCES.interface, signedOlder, o);
  assert.ok(c, "an older signed release is offered");
  assert.equal(all.tag, "v3.0.3");
  assert.equal(c.tag, "v3.0.1", "the newest signed one, never the unsigned newest");
  assert.ok(c.signatureUrl, "the offered release is signed");
  assert.ok(
    o.warnings.some((w) => w.includes(`Release ${all.tag} `) && /publishes no .*\.sig/.test(w)),
    o.warnings.join("\n")
  );
});

test("catalog: with no signed eligible release nothing is offered, with one clear line", async () => {
  const o = stableStation();
  const c = await selectGithubCandidate("interface", SOURCES.interface, withSignatures(boards, []), o);
  assert.equal(c, null, "an unsigned release is never offered");
  assert.ok(
    o.warnings.some((w) =>
      /No eligible S1TTXX release .* is signed \(newest unsigned: v3\.0\.3\) — keeping the firmware the devices run now/.test(w)
    ),
    o.warnings.join("\n")
  );
});

test("catalog: a .sig listed before the image is never taken for the image (K7/F2 decoy)", async () => {
  const o = stableStation();
  const c = await selectGithubCandidate("interface", SOURCES.interface, boards, o);
  assert.equal(c.assetName, "S1TTXX-firmware-3.0.3.bin");
  assert.equal(c.assetUrl, `https://api.github.com/assets/${boards.findIndex((r) => r.tag_name === "v3.0.3")}`);
  assert.match(c.signatureUrl, /\/sig\d+$/);
});

// --- release mirror (EN 18031-1 CCK-3: no fleet-wide credential on the
// station). A `mirror` is a static, credential-free copy of the listing; the
// selection is the same code on the same shape, and GitHub with the token is
// the way back. The fake token below is an obvious placeholder.
const MIRROR = "https://mirror.example.test/v1/firmware/S1TTXX";
const FAKE_TOKEN = "FAKE-TOKEN-not-a-real-credential";
const MIRRORED = { ...SOURCES.interface, mirror: MIRROR };

/** The mirror's trimmed listing of the same releases: no API `url`, only `browser_download_url`. */
function mirrorListing(releases) {
  return releases.map((r) => ({
    tag_name: r.tag_name,
    draft: r.draft,
    prerelease: r.prerelease,
    assets: r.assets.map((a) => ({
      name: a.name,
      size: a.size,
      browser_download_url: `${MIRROR}/${r.tag_name}/${a.name}`,
    })),
  }));
}

/** A listing reader that serves `routes` (URL prefix -> array | Error) and records every call. */
function fakeLister(routes) {
  const calls = [];
  const fn = async (url, options = {}) => {
    calls.push({ url, token: options.token ?? null });
    for (const [prefix, answer] of Object.entries(routes)) {
      if (!url.startsWith(prefix)) continue;
      if (answer instanceof Error) throw answer;
      return answer;
    }
    throw new Error(`unexpected request ${url}`);
  };
  return { fn, calls };
}
const GITHUB_LIST = "https://api.github.com/repos/Tomorrow-Tech-s-r-l/S1TTXX-firmware/releases";
const mirrorOpts = (extra) => ({
  ...opts({ interfaces: [device("interface", "3.0.1")], powerbanks: [device("powerbank", "3.0.2")] }),
  sources: { ...SOURCES, interface: MIRRORED },
  ...extra,
});

test("mirror: its listing selects the same release as the GitHub listing, from the mirror's URLs", async () => {
  const viaGithub = await selectGithubCandidate("interface", SOURCES.interface, boards, mirrorOpts());
  const lister = fakeLister({ [MIRROR]: mirrorListing(boards) });
  const o = mirrorOpts({ token: FAKE_TOKEN, listReleases: lister.fn });
  const c = await resolveCandidate("interface", o);

  assert.equal(c.tag, viaGithub.tag);
  assert.equal(c.tag, "v3.0.3");
  for (const key of ["version", "prerelease", "assetName", "assetSizeBytes", "minCliVersion", "compat"]) {
    assert.deepEqual(c[key], viaGithub[key], key);
  }
  assert.equal(c.assetUrl, `${MIRROR}/v3.0.3/S1TTXX-firmware-3.0.3.bin`);
  assert.equal(c.signatureUrl, `${MIRROR}/v3.0.3/S1TTXX-firmware-3.0.3.bin.sig`);
  // One request, to the mirror, and no credential handed over for it — even
  // though one is configured. GitHub is not contacted at all.
  assert.deepEqual(lister.calls, [{ url: `${MIRROR}/releases.json`, token: null }]);
  assert.deepEqual(o.warnings.filter((w) => /mirror/.test(w)), []);
});

test("mirror: a trailing slash in the configured URL changes nothing", async () => {
  const lister = fakeLister({ [MIRROR]: mirrorListing(boards) });
  const o = mirrorOpts({ sources: { interface: { ...MIRRORED, mirror: `${MIRROR}/` } }, listReleases: lister.fn });
  assert.equal((await resolveCandidate("interface", o)).tag, "v3.0.3");
  assert.equal(lister.calls[0].url, `${MIRROR}/releases.json`);
});

for (const [name, failure] of [
  ["answers 404", new HttpError(`HTTP 404 for ${MIRROR}/releases.json`, 404, `${MIRROR}/releases.json`)],
  ["is unreachable", new Error("getaddrinfo ENOTFOUND mirror.example.test")],
  ["serves something that is not a listing", { error: "NoSuchKey" }],
]) {
  test(`mirror: when it ${name} and a credential exists, GitHub is used, with a warning`, async () => {
    const lister = fakeLister({ [MIRROR]: failure, [GITHUB_LIST]: boards });
    const o = mirrorOpts({ token: FAKE_TOKEN, listReleases: lister.fn });
    const c = await resolveCandidate("interface", o);
    assert.equal(c.tag, "v3.0.3");
    assert.equal(c.assetUrl.startsWith("https://api.github.com/"), true, "the GitHub listing's own URLs");
    assert.deepEqual(lister.calls.map((x) => [x.url.startsWith(MIRROR) ? "mirror" : "github", x.token]), [
      ["mirror", null],
      ["github", FAKE_TOKEN],
    ]);
    assert.ok(o.warnings.some((w) => /from the mirror .*falling back to GitHub/.test(w)), o.warnings.join("\n"));
    assert.equal(o.warnings.join("\n").includes(FAKE_TOKEN), false, "a warning never carries the credential");
  });

  test(`mirror: when it ${name} and no credential exists, nothing is offered, with one clean line`, async () => {
    const lister = fakeLister({ [MIRROR]: failure, [GITHUB_LIST]: boards });
    const o = mirrorOpts({ token: null, listReleases: lister.fn });
    assert.equal(await resolveCandidate("interface", o), null);
    assert.deepEqual(lister.calls.map((x) => x.url), [`${MIRROR}/releases.json`], "GitHub is not asked without a credential");
    const lines = o.warnings.filter((w) => /mirror/.test(w));
    assert.equal(lines.length, 1, o.warnings.join("\n"));
    assert.match(lines[0], /no GitHub credential is configured to fall back on, so no interface firmware is offered/);
  });
}

// A listing that parses as JSON but is not a usable release listing: wrong
// field types (which the selection would trip over) or nothing in it at all.
for (const [name, listing, why] of [
  ["has an entry whose assets is not an array", [{ tag_name: "v3.0.3", assets: "x" }], /assets of entry 0 is not an array/],
  ["has an entry whose tag_name is not a string", [{ tag_name: 303, assets: [] }], /entry 0 has no tag_name string/],
  ["has an asset without a name", [{ tag_name: "v3.0.3", assets: [{ size: 1 }] }], /asset of entry 0 has no name string/],
  ["has an asset whose download URL is not a string", [{ tag_name: "v3.0.3", assets: [{ name: "a.bin", browser_download_url: 7 }] }], /download URL that is not a string/],
  ["has one bad entry after good ones", () => [...mirrorListing(boards), { tag_name: "v9.9.9", assets: {} }], /assets of entry \d+ is not an array/],
  ["is empty", [], /the listing is empty/],
  ["holds null", [null], /entry 0 is not an object/],
  ["holds scalars", [1, "x"], /entry 0 is not an object/],
  ["holds an empty object", [{}], /entry 0 has no tag_name string/],
]) {
  const body = () => (typeof listing === "function" ? listing() : listing);

  test(`mirror: a listing that ${name} falls back to GitHub when a credential exists`, async () => {
    const lister = fakeLister({ [MIRROR]: body(), [GITHUB_LIST]: boards });
    const cache = new Map();
    const o = mirrorOpts({ token: FAKE_TOKEN, listReleases: lister.fn, releaseCache: cache });
    const c = await resolveCandidate("interface", o);
    assert.equal(c.tag, "v3.0.3");
    assert.equal(c.assetUrl.startsWith("https://api.github.com/"), true);
    assert.deepEqual(lister.calls.map((x) => (x.url.startsWith(MIRROR) ? "mirror" : "github")), ["mirror", "github"]);
    const line = o.warnings.find((w) => /from the mirror .*falling back to GitHub/.test(w));
    assert.ok(line, o.warnings.join("\n"));
    assert.match(line, /not a release listing/);
    assert.match(line, why);
    assert.deepEqual([...cache.values()], [boards], "the bad listing is never cached; GitHub's is");
  });

  test(`mirror: a listing that ${name} offers nothing, with one line, when no credential exists`, async () => {
    const lister = fakeLister({ [MIRROR]: body(), [GITHUB_LIST]: boards });
    const cache = new Map();
    const o = mirrorOpts({ token: null, listReleases: lister.fn, releaseCache: cache });
    assert.equal(await resolveCandidate("interface", o), null, "no exception reaches the engine");
    assert.deepEqual(lister.calls.map((x) => x.url), [`${MIRROR}/releases.json`]);
    const lines = o.warnings.filter((w) => /mirror/.test(w));
    assert.equal(lines.length, 1, o.warnings.join("\n"));
    assert.match(lines[0], /not a release listing/);
    assert.match(lines[0], why);
    assert.match(lines[0], /no GitHub credential is configured to fall back on/);
    assert.equal(cache.size, 0, "the bad listing is never cached");
  });
}

test("mirror: a listing with entries the selection skips (draft, foreign tag, no assets) is still read", async () => {
  const listing = [...mirrorListing(boards), { tag_name: "nightly", draft: true }, { tag_name: "v0.0.1", assets: null }];
  assert.equal(releaseListingProblem(listing), null);
  const lister = fakeLister({ [MIRROR]: listing });
  const o = mirrorOpts({ token: FAKE_TOKEN, listReleases: lister.fn });
  assert.equal((await resolveCandidate("interface", o)).tag, "v3.0.3");
  assert.equal(lister.calls.length, 1, "GitHub is not contacted");
});

test("mirror: a source without one lists GitHub exactly as before", async () => {
  const lister = fakeLister({ [GITHUB_LIST]: boards });
  const o = mirrorOpts({ sources: SOURCES, token: FAKE_TOKEN, listReleases: lister.fn });
  assert.equal((await resolveCandidate("interface", o)).tag, "v3.0.3");
  assert.deepEqual(lister.calls, [{ url: `${GITHUB_LIST}?per_page=100&page=1`, token: FAKE_TOKEN }]);
  assert.deepEqual(o.warnings.filter((w) => /mirror/.test(w)), []);
});

test("mirror: a throttled GitHub listing says so instead of blaming the credential", async () => {
  const throttled = new HttpError("HTTP 403 for x (rate limited)", 403, "x", { "x-ratelimit-remaining": "0" });
  const lister = fakeLister({ [GITHUB_LIST]: throttled });
  const o = mirrorOpts({ sources: SOURCES, token: FAKE_TOKEN, listReleases: lister.fn });
  assert.equal(await resolveCandidate("interface", o), null);
  assert.ok(o.warnings.some((w) => /throttling/.test(w) && !/private repository/.test(w)), o.warnings.join("\n"));
});

// compatibility.json: the mirror first, without a credential; then GitHub.
const COMPAT_MIRROR = "https://mirror.example.test/v1/compat";
const GH_RELEASE = "https://api.github.com/repos/Tomorrow-Tech-s-r-l/release-compatibility-cli/releases/tags/current";
const GH_ASSET = "https://api.github.com/assets/compat";

function fakeCompatHttp({ mirror, github = withSeq(43) }) {
  const calls = [];
  const getBuffer = async (url, options = {}) => {
    calls.push({ url, token: options.token ?? null });
    const answer = url.startsWith(COMPAT_MIRROR) ? mirror : github;
    if (answer instanceof Error) throw answer;
    return Buffer.from(answer);
  };
  const getJson = async (url, options = {}) => {
    calls.push({ url, token: options.token ?? null });
    if (github instanceof Error) throw github;
    return { assets: [{ name: "compatibility.json", url: GH_ASSET }] };
  };
  return { http: { getJson, getBuffer }, calls };
}
const loadWith = (source, token, h, warnings, cacheFile = path.join(tmp(), "compatibility.json")) =>
  loadCompatibility({ source, token, cacheFile, bundledFile: null, warnings, fetch: compatFetcher(h.http) });

test("compat mirror: read first, with no credential, and GitHub is not contacted", async () => {
  const h = fakeCompatHttp({ mirror: withSeq(44) });
  const warnings = [];
  const r = await loadWith({ ...SRC, mirror: COMPAT_MIRROR }, FAKE_TOKEN, h, warnings);
  assert.equal(r.origin, "network");
  assert.equal(r.sequence, 44);
  assert.equal(r.location, `${COMPAT_MIRROR}/compatibility.json`);
  assert.deepEqual(h.calls, [{ url: `${COMPAT_MIRROR}/compatibility.json`, token: null }]);
  assert.deepEqual(warnings, []);
});

test("compat mirror: a URL ending in .json is the file itself", async () => {
  const h = fakeCompatHttp({ mirror: withSeq(44) });
  await loadWith({ ...SRC, mirror: `${COMPAT_MIRROR}/current.json` }, null, h, []);
  assert.deepEqual(h.calls.map((x) => x.url), [`${COMPAT_MIRROR}/current.json`]);
});

for (const [name, mirror] of [
  ["answers 404", new HttpError("HTTP 404 for the mirror", 404, COMPAT_MIRROR)],
  ["serves an error page", "<html>Service Unavailable</html>"],
  ["serves JSON that is not a compatibility.json", '{"format":"nope"}'],
]) {
  test(`compat mirror: when it ${name}, GitHub is read as before, with a warning`, async () => {
    const h = fakeCompatHttp({ mirror });
    const warnings = [];
    const r = await loadWith({ ...SRC, mirror: COMPAT_MIRROR }, FAKE_TOKEN, h, warnings);
    assert.equal(r.origin, "network");
    assert.equal(r.sequence, 43);
    assert.equal(r.location, "Tomorrow-Tech-s-r-l/release-compatibility-cli@current/compatibility.json");
    assert.deepEqual(h.calls, [
      { url: `${COMPAT_MIRROR}/compatibility.json`, token: null },
      { url: GH_RELEASE, token: FAKE_TOKEN },
      { url: GH_ASSET, token: FAKE_TOKEN },
    ]);
    assert.equal(warnings.length, 1, warnings.join("\n"));
    assert.match(warnings[0], /from the mirror .*on GitHub instead/);
    assert.equal(warnings[0].includes(FAKE_TOKEN), false);
  });
}

test("compat mirror: mirror and GitHub both down, the cache decides, as before", async () => {
  const dir = tmp();
  const cacheFile = path.join(dir, "compatibility.json");
  fs.writeFileSync(cacheFile, withSeq(41));
  const down = new Error("getaddrinfo ENOTFOUND");
  const h = fakeCompatHttp({ mirror: down, github: down });
  const r = await loadWith({ ...SRC, mirror: COMPAT_MIRROR }, null, h, [], cacheFile);
  assert.equal(r.origin, "cache");
  assert.equal(r.sequence, 41);
});

test("compat mirror: a stale mirror copy never replaces a newer cache", async () => {
  const dir = tmp();
  const cacheFile = path.join(dir, "compatibility.json");
  fs.writeFileSync(cacheFile, withSeq(50));
  const h = fakeCompatHttp({ mirror: withSeq(49) });
  const r = await loadWith({ ...SRC, mirror: COMPAT_MIRROR }, null, h, [], cacheFile);
  assert.equal(r.origin, "cache");
  assert.equal(r.sequence, 50);
});

test("compat mirror: without one, only GitHub is asked", async () => {
  const h = fakeCompatHttp({ mirror: new Error("must not be asked") });
  const r = await loadWith(SRC, FAKE_TOKEN, h, []);
  assert.equal(r.sequence, 43);
  assert.deepEqual(h.calls.map((x) => x.url), [GH_RELEASE, GH_ASSET]);
});
