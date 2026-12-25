/**
 * Integration tests for the firmware download layer, against a local HTTPS
 * server standing in for the GitHub Releases API.
 *
 * This is the code that runs unattended on a station with no operator
 * watching, and the failure it must never allow is a partial or wrong image
 * reaching the flasher. The three properties pinned here are exactly the ones
 * that are invisible until they bite:
 *
 *   1. The GitHub token is dropped on the redirect to the object store.
 *      Forwarding it there gets the request rejected with 400 by S3, and
 *      leaks the credential to a third party.
 *   2. A truncated or wrong-digest download is refused and the cache is left
 *      clean, so the next run re-downloads instead of flashing a bad image.
 *   3. A good download is cached and reused without a second fetch.
 *
 * Requires a throwaway certificate; `npm run test:unit` generates one via
 * scripts/gen-test-cert.js and points NODE_EXTRA_CA_CERTS at it.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const https = require("node:https");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const {
  httpGetBuffer,
  httpGetJson,
  httpDownloadToFile,
  HttpError,
  isGitHubApiHost,
  isRateLimited,
  retryAfterMs,
  urlForDisplay,
} = require("../dist/S1TTXX/fwu/http");
const { compatFetcher } = require("../dist/compat/source");
const { ensureImage, selectGithubCandidate, resolveCandidate } = require("../dist/S1TTXX/fwu/catalog");
const { parseCompatibility } = require("../dist/compat/compatibility");
const { installedSet } = require("../dist/S1TTXX/fwu/engine");
const { testSigner } = require("./helpers/signing");

const CERT_DIR = process.env.FWU_TEST_CERT_DIR || path.join(os.tmpdir(), "fwu-test-cert");
const haveCert =
  fs.existsSync(path.join(CERT_DIR, "cert.pem")) &&
  fs.existsSync(path.join(CERT_DIR, "key.pem"));

/** Records what each request carried, so assertions can inspect the headers. */
function startServer(handler) {
  const seen = [];
  const server = https.createServer(
    {
      cert: fs.readFileSync(path.join(CERT_DIR, "cert.pem")),
      key: fs.readFileSync(path.join(CERT_DIR, "key.pem")),
    },
    (req, res) => {
      seen.push({ url: req.url, headers: { ...req.headers } });
      handler(req, res, seen);
    }
  );
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () =>
      resolve({
        server,
        seen,
        origin: `https://localhost:${server.address().port}`,
        close: () => new Promise((r) => server.close(r)),
      })
    );
  });
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "fwu-cache-"));
}

const IMAGE = Buffer.from("APPLICATION IMAGE BODY, NOT A MERGED ONE".repeat(16));
const IMAGE_SHA = crypto.createHash("sha256").update(IMAGE).digest("hex");
const SIGNER = testSigner();
const IMAGE_SIG = SIGNER.sign(IMAGE);

const suite = { skip: !haveCert, ...(haveCert ? {} : { skip: "no test certificate generated" }) };

test("the token is scoped to GitHub's own API hosts", () => {
  // The positive half of the rule the redirect test below exercises: the token
  // goes to GitHub, and to nothing else — including hosts that merely look
  // like GitHub, which is how a redirect to an attacker-controlled name would
  // try to collect it.
  assert.equal(isGitHubApiHost("api.github.com"), true);
  assert.equal(isGitHubApiHost("github.com"), true);
  assert.equal(isGitHubApiHost("objects.githubusercontent.com"), false);
  assert.equal(isGitHubApiHost("release-assets.githubusercontent.com"), false);
  assert.equal(isGitHubApiHost("github-releases.s3.amazonaws.com"), false);
  assert.equal(isGitHubApiHost("api.github.com.evil.test"), false);
  assert.equal(isGitHubApiHost("notgithub.com"), false);
  assert.equal(isGitHubApiHost("localhost"), false);
});

test("httpGetJson parses a JSON body", suite, async () => {
  const s = await startServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify([{ tag_name: "v1.2.3" }]));
  });
  try {
    const body = await httpGetJson(`${s.origin}/releases`);
    assert.equal(body[0].tag_name, "v1.2.3");
  } finally {
    await s.close();
  }
});

test("a non-2xx response raises HttpError carrying the status", suite, async () => {
  const s = await startServer((req, res) => {
    res.writeHead(404);
    res.end("nope");
  });
  try {
    await assert.rejects(() => httpGetJson(`${s.origin}/missing`), (e) => {
      assert.ok(e instanceof HttpError);
      assert.equal(e.statusCode, 404);
      return true;
    });
  } finally {
    await s.close();
  }
});

test("a plain HTTP URL is refused outright", suite, async () => {
  await assert.rejects(
    () => httpGetJson("http://example.com/releases"),
    /Refusing non-HTTPS firmware URL/
  );
});

test("the GitHub token is never forwarded to a non-GitHub host", suite, async () => {
  // The asset store stands in for objects.githubusercontent.com / S3: the
  // signed URL already carries its own credentials, and S3 rejects a request
  // that also presents an Authorization header.
  const s = await startServer((req, res, seen) => {
    if (req.url === "/asset") {
      res.writeHead(302, { location: `${s.origin}/store/signed-blob` });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(IMAGE);
  });
  try {
    const dest = path.join(tmpDir(), "image.bin");
    await httpDownloadToFile(`${s.origin}/asset`, dest, { token: "SECRET-TOKEN" });

    const [first, second] = s.seen;
    assert.equal(first.url, "/asset");
    assert.equal(second.url, "/store/signed-blob");
    // The host here is `localhost`, which is not a GitHub API host, so the
    // token must not appear on either hop.
    assert.equal(first.headers.authorization, undefined);
    assert.equal(second.headers.authorization, undefined);
    assert.deepEqual(fs.readFileSync(dest), IMAGE);
  } finally {
    await s.close();
  }
});

test("a download leaves no .part file behind on success", suite, async () => {
  const s = await startServer((req, res) => {
    res.writeHead(200);
    res.end(IMAGE);
  });
  try {
    const dir = tmpDir();
    const dest = path.join(dir, "image.bin");
    await httpDownloadToFile(`${s.origin}/asset`, dest);
    assert.equal(fs.existsSync(`${dest}.part`), false);
    assert.equal(fs.readdirSync(dir).length, 1);
  } finally {
    await s.close();
  }
});

test("a failed download leaves nothing behind for a later run to flash", suite, async () => {
  const s = await startServer((req, res) => {
    res.writeHead(500);
    res.end("boom");
  });
  try {
    const dir = tmpDir();
    const dest = path.join(dir, "image.bin");
    // A 500 is asked again (see the backoff tests below); no real waiting here.
    await assert.rejects(() => httpDownloadToFile(`${s.origin}/asset`, dest, { sleep: async () => {} }));
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    await s.close();
  }
});

test("ensureImage rejects a body shorter than the size GitHub reported", suite, async () => {
  const s = await startServer((req, res) => {
    // The signature is fetched first (and is fine): these are about the image.
    if (req.url === "/asset.sig") {
      res.writeHead(200);
      return res.end(IMAGE_SIG);
    }
    res.writeHead(200);
    res.end(IMAGE.subarray(0, 10)); // truncated transfer
  });
  try {
    const cacheDir = tmpDir();
    await assert.rejects(
      () =>
        ensureImage(
          {
            kind: "interface",
            tag: "v1.0.0",
            version: [1, 0, 0],
            prerelease: false,
            assetName: "S1TTXX-firmware-1.0.0.bin",
            assetUrl: `${s.origin}/asset`,
            assetSizeBytes: IMAGE.length,
            minCliVersion: null,
            signatureUrl: `${s.origin}/asset.sig`,
          },
          { channel: "stable", sources: {}, token: null, cliVersion: [0, 4, 0], cacheDir, cacheKeepPerKind: 2, warnings: [] }
        ),
      /refusing to flash a partial image/
    );
    assert.deepEqual(fs.readdirSync(cacheDir), []);
  } finally {
    await s.close();
  }
});

test("ensureImage rejects an empty body", suite, async () => {
  const s = await startServer((req, res) => {
    // The signature is fetched first (and is fine): these are about the image.
    if (req.url === "/asset.sig") {
      res.writeHead(200);
      return res.end(IMAGE_SIG);
    }
    res.writeHead(200);
    res.end();
  });
  try {
    const cacheDir = tmpDir();
    await assert.rejects(
      () =>
        ensureImage(
          {
            kind: "powerbank",
            tag: "v1.0.0",
            version: [1, 0, 0],
            prerelease: false,
            assetName: "P1TT2C-firmware-1.0.0.bin",
            assetUrl: `${s.origin}/asset`,
            assetSizeBytes: 0,
            minCliVersion: null,
            signatureUrl: `${s.origin}/asset.sig`,
          },
          { channel: "stable", sources: {}, token: null, cliVersion: [0, 4, 0], cacheDir, cacheKeepPerKind: 2, warnings: [] }
        ),
      /is empty/
    );
  } finally {
    await s.close();
  }
});

test("ensureImage rejects a body whose digest does not match", suite, async () => {
  const s = await startServer((req, res) => {
    // The signature is fetched first (and is fine): these are about the image.
    if (req.url === "/asset.sig") {
      res.writeHead(200);
      return res.end(IMAGE_SIG);
    }
    res.writeHead(200);
    res.end(Buffer.from("A DIFFERENT IMAGE ENTIRELY"));
  });
  try {
    const cacheDir = tmpDir();
    const candidate = {
      kind: "interface",
      tag: "v1.0.0",
      version: [1, 0, 0],
      prerelease: false,
      assetName: "S1TTXX-firmware-1.0.0.bin",
      assetUrl: `${s.origin}/asset`,
      assetSizeBytes: 0, // unknown size, so only the digest can catch this
      minCliVersion: null,
      signatureUrl: `${s.origin}/asset.sig`,
      digest: `sha256:${IMAGE_SHA}`,
    };
    await assert.rejects(
      () =>
        ensureImage(candidate, {
          channel: "stable",
          sources: {},
          token: null,
          cliVersion: [0, 4, 0],
          cacheDir,
          cacheKeepPerKind: 2,
          warnings: [],
        }),
      /does not match the digest/
    );
    assert.deepEqual(fs.readdirSync(cacheDir), []);
  } finally {
    await s.close();
  }
});

test("a verified image is cached and the second run does not re-download", suite, async () => {
  let hits = 0;
  const s = await startServer((req, res) => {
    hits++;
    res.writeHead(200);
    res.end(req.url === "/asset.sig" ? IMAGE_SIG : IMAGE);
  });
  try {
    const cacheDir = tmpDir();
    const candidate = {
      kind: "interface",
      tag: "v1.0.0",
      version: [1, 0, 0],
      prerelease: false,
      assetName: "S1TTXX-firmware-1.0.0.bin",
      assetUrl: `${s.origin}/asset`,
      assetSizeBytes: IMAGE.length,
      minCliVersion: null,
      digest: `sha256:${IMAGE_SHA}`,
      signatureUrl: `${s.origin}/asset.sig`,
    };
    const opts = {
      channel: "stable",
      sources: {},
      token: null,
      cliVersion: [0, 4, 0],
      cacheDir,
      cacheKeepPerKind: 2,
      warnings: [],
      releaseSigningKey: SIGNER.pubFile,
    };

    const first = await ensureImage(candidate, opts);
    assert.deepEqual(fs.readFileSync(first), IMAGE);
    assert.equal(hits, 2, "the image and its signature");

    const second = await ensureImage(candidate, opts);
    assert.equal(second, first);
    assert.equal(hits, 2, "a cached image (and its signature) must not be fetched again");
  } finally {
    await s.close();
  }
});

test("a cached file of the wrong size is discarded and re-fetched", suite, async () => {
  let hits = 0;
  const s = await startServer((req, res) => {
    hits++;
    res.writeHead(200);
    res.end(req.url === "/asset.sig" ? IMAGE_SIG : IMAGE);
  });
  try {
    const cacheDir = tmpDir();
    const candidate = {
      kind: "interface",
      tag: "v1.0.0",
      version: [1, 0, 0],
      prerelease: false,
      assetName: "S1TTXX-firmware-1.0.0.bin",
      assetUrl: `${s.origin}/asset`,
      assetSizeBytes: IMAGE.length,
      minCliVersion: null,
      signatureUrl: `${s.origin}/asset.sig`,
    };
    const opts = {
      channel: "stable",
      sources: {},
      token: null,
      cliVersion: [0, 4, 0],
      cacheDir,
      cacheKeepPerKind: 2,
      warnings: [],
      releaseSigningKey: SIGNER.pubFile,
    };

    // Plant a stale, truncated file where the cache expects the image.
    const cachePath = path.join(
      cacheDir,
      `${candidate.kind}-${candidate.tag}-${candidate.assetName}`
    );
    fs.writeFileSync(cachePath, Buffer.from("stale"));

    const resolved = await ensureImage(candidate, opts);
    assert.equal(hits, 2, "the image and its signature");
    assert.deepEqual(fs.readFileSync(resolved), IMAGE);
  } finally {
    await s.close();
  }
});

// SUM-2, metered LTE: a release with no .sig (or a .sig that cannot be
// fetched) is refused BEFORE the image is downloaded. A SIGNATURE failure is
// not quarantined, so without this every run would pull the full image again.
for (const [name, sigUrl, expectHits] of [
  ["publishes no .sig", () => null, []],
  ["has a .sig that cannot be downloaded", (origin) => `${origin}/missing.sig`, ["/missing.sig"]],
]) {
  test(`a release that ${name} is refused without downloading the image`, suite, async () => {
    const urls = [];
    const s = await startServer((req, res) => {
      urls.push(req.url);
      if (req.url === "/asset") {
        res.writeHead(200);
        res.end(IMAGE);
      } else {
        res.writeHead(404);
        res.end("not found");
      }
    });
    try {
      const cacheDir = tmpDir();
      const candidate = {
        kind: "interface",
        tag: "v1.0.0",
        version: [1, 0, 0],
        prerelease: false,
        assetName: "S1TTXX-firmware-1.0.0.bin",
        assetUrl: `${s.origin}/asset`,
        assetSizeBytes: IMAGE.length,
        minCliVersion: null,
        signatureUrl: sigUrl(s.origin),
      };
      const opts = {
        channel: "stable",
        sources: {},
        token: null,
        cliVersion: [0, 4, 0],
        cacheDir,
        cacheKeepPerKind: 2,
        warnings: [],
        releaseSigningKey: SIGNER.pubFile,
      };
      await assert.rejects(ensureImage(candidate, opts), (e) => e.code === "SIGNATURE");
      assert.deepEqual(urls, expectHits, "the image itself is never requested");
      assert.deepEqual(fs.readdirSync(cacheDir), [], "nothing is left in the cache");
    } finally {
      await s.close();
    }
  });
}

// A legacy release (published before the cutover) that nobody tested with
// this CLI keeps the rule it shipped with: its metadata.json min_cli_version,
// downloaded as the catalog always did. Every release in the computed
// fixture is legacy, and S1TTXX v3.0.1 was never tested with a CLI.
test("a legacy release never tested with this CLI is gated by its metadata.json min_cli_version", suite, async () => {
  const served = { "v3.0.1": { firmware_version: "3.0.1", min_cli_version: "0.3.0" }, "v2.0.2": { firmware_version: "2.0.2" } };
  const s = await startServer((req, res) => {
    const tag = decodeURIComponent(req.url.split("/").pop());
    if (!served[tag]) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(JSON.stringify(served[tag]));
  });
  try {
    const text = fs.readFileSync(path.join(__dirname, "fixtures", "compat", "compatibility.computed.json"), "utf8");
    const { doc } = parseCompatibility(text);
    const releases = ["v3.0.3", "v3.0.1", "v2.0.2"].map((tag, i) => ({
      tag_name: tag,
      assets: [
        { name: `S1TTXX-firmware-${tag.slice(1)}.bin`, url: `${s.origin}/bin/${i}`, size: 100 },
        { name: `S1TTXX-firmware-${tag.slice(1)}.bin.sig`, url: `${s.origin}/sig/${i}`, size: 64 },
        { name: "metadata.json", url: `${s.origin}/meta/${tag}` },
      ],
    }));
    const board = { kind: "interface", boardAddress: 0, slotIndex: null, name: null, versionRaw: "3.0.3", version: [3, 0, 3], status: 0, reachable: true, error: null };
    const opts = {
      channel: "stable", sources: {}, token: null, cliVersion: [0, 2, 4], cacheDir: tmpDir(), cacheKeepPerKind: 2, warnings: [],
      compat: { doc, origin: "network", location: "x", sequence: doc.sequence, generatedAt: null, error: null },
      installed: installedSet(doc, { cliVersion: [0, 2, 4], channel: "stable", cliTag: "v0.2.4" }, [board], []),
    };
    const c = await selectGithubCandidate("interface", { provider: "github", repo: "Tomorrow-Tech-s-r-l/S1TTXX-firmware" }, releases, opts);
    // v3.0.3: refused by a TESTED failure (no metadata read); v3.0.1: its
    // metadata.json needs 0.3.0; v2.0.2: declares no floor.
    assert.equal(c?.tag, "v2.0.2", opts.warnings.join("\n"));
    assert.equal(c.minCliVersion, null);
    assert.ok(opts.warnings.some((w) => /v3\.0\.1 .*needs station-cli >= 0\.3\.0 per its metadata\.json/.test(w)), opts.warnings.join("\n"));
    assert.deepEqual(s.seen.map((r) => r.url), ["/meta/v3.0.1", "/meta/v2.0.2"]);
  } finally {
    await s.close();
  }
});

// --- backoff ---------------------------------------------------------------
// A throttled or failing server is asked again a bounded number of times; a
// refusal is not. The waits are injected, so nothing here really sleeps.

/** Serves `answers` in order (the last one repeats): [status, headers?, body?]. */
function scripted(answers) {
  let i = 0;
  return startServer((req, res) => {
    const [status, headers = {}, body = ""] = answers[Math.min(i++, answers.length - 1)];
    res.writeHead(status, headers);
    res.end(body);
  });
}
function recordedSleep() {
  const waits = [];
  return { waits, sleep: async (ms) => void waits.push(ms) };
}
const OK = [200, { "content-type": "application/json" }, JSON.stringify({ ok: true })];

test("rate-limit detection: 429 always, 403 only with rate-limit headers", () => {
  assert.equal(isRateLimited(429, {}), true);
  assert.equal(isRateLimited(403, {}), false);
  assert.equal(isRateLimited(403, { "x-ratelimit-remaining": "42" }), false);
  assert.equal(isRateLimited(403, { "x-ratelimit-remaining": "0" }), true);
  assert.equal(isRateLimited(403, { "retry-after": "30" }), true);
  assert.equal(isRateLimited(401, { "retry-after": "30" }), false);
  assert.equal(isRateLimited(404, { "x-ratelimit-remaining": "0" }), false);
});

test("the wait a response asks for: Retry-After seconds or date, else a spent quota's reset", () => {
  const now = Date.UTC(2026, 0, 1, 12, 0, 0);
  assert.equal(retryAfterMs({ "retry-after": "7" }, now), 7000);
  assert.equal(retryAfterMs({ "retry-after": new Date(now + 4000).toUTCString() }, now), 4000);
  assert.equal(retryAfterMs({ "retry-after": new Date(now - 4000).toUTCString() }, now), 0);
  assert.equal(retryAfterMs({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(now / 1000 + 12) }, now), 12000);
  assert.equal(retryAfterMs({ "x-ratelimit-remaining": "5", "x-ratelimit-reset": String(now / 1000 + 12) }, now), null);
  assert.equal(retryAfterMs({ "retry-after": "soon" }, now), null);
  assert.equal(retryAfterMs({}, now), null);
});

test("backoff: 429 then 200 succeeds, waiting what Retry-After asks", suite, async () => {
  const s = await scripted([[429, { "retry-after": "3" }], OK]);
  const r = recordedSleep();
  try {
    assert.deepEqual(await httpGetJson(`${s.origin}/releases`, { sleep: r.sleep }), { ok: true });
    assert.equal(s.seen.length, 2);
    assert.deepEqual(r.waits, [3000]);
  } finally {
    await s.close();
  }
});

test("backoff: without Retry-After the built-in steps are used, growing", suite, async () => {
  const s = await scripted([[429], [503], OK]);
  const r = recordedSleep();
  try {
    assert.deepEqual(await httpGetJson(`${s.origin}/releases`, { sleep: r.sleep }), { ok: true });
    assert.equal(s.seen.length, 3);
    assert.equal(r.waits.length, 2);
    assert.ok(r.waits[0] >= 2000 && r.waits[0] < 2500, String(r.waits[0]));
    assert.ok(r.waits[1] >= 6000 && r.waits[1] < 6500, String(r.waits[1]));
  } finally {
    await s.close();
  }
});

test("backoff: a 403 carrying rate-limit headers is asked again", suite, async () => {
  const s = await scripted([[403, { "x-ratelimit-remaining": "0", "retry-after": "1" }], OK]);
  const r = recordedSleep();
  try {
    assert.deepEqual(await httpGetJson(`${s.origin}/releases`, { sleep: r.sleep }), { ok: true });
    assert.equal(s.seen.length, 2);
    assert.deepEqual(r.waits, [1000]);
  } finally {
    await s.close();
  }
});

for (const status of [401, 403, 404]) {
  test(`backoff: a plain ${status} is a refusal and is never asked again`, suite, async () => {
    const s = await scripted([[status], OK]);
    const r = recordedSleep();
    try {
      await assert.rejects(() => httpGetJson(`${s.origin}/releases`, { sleep: r.sleep }), (e) => {
        assert.ok(e instanceof HttpError);
        assert.equal(e.statusCode, status);
        assert.equal(e.rateLimited, false);
        return true;
      });
      assert.equal(s.seen.length, 1);
      assert.deepEqual(r.waits, []);
    } finally {
      await s.close();
    }
  });
}

test("backoff: at most two more attempts, then the error says it was throttled", suite, async () => {
  const s = await scripted([[429, { "retry-after": "1" }]]);
  const r = recordedSleep();
  try {
    await assert.rejects(() => httpGetJson(`${s.origin}/releases`, { sleep: r.sleep }), (e) => {
      assert.ok(e instanceof HttpError);
      assert.equal(e.statusCode, 429);
      assert.equal(e.rateLimited, true);
      assert.match(e.message, /^HTTP 429 for .*\(rate limited\)$/);
      return true;
    });
    assert.equal(s.seen.length, 3);
    assert.deepEqual(r.waits, [1000, 1000]);
  } finally {
    await s.close();
  }
});

test("backoff: retries: 0 turns it off", suite, async () => {
  const s = await scripted([[503], OK]);
  const r = recordedSleep();
  try {
    await assert.rejects(() => httpGetJson(`${s.origin}/releases`, { sleep: r.sleep, retries: 0 }));
    assert.equal(s.seen.length, 1);
  } finally {
    await s.close();
  }
});

test("backoff: a wait longer than the cap is not waited out — the request fails now", suite, async () => {
  // An hourly quota that resets in 40 minutes: the next scheduled run retries.
  const reset = String(Math.floor(Date.now() / 1000) + 40 * 60);
  const s = await scripted([[403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset }], OK]);
  const r = recordedSleep();
  try {
    await assert.rejects(() => httpGetJson(`${s.origin}/releases`, { sleep: r.sleep }), (e) => {
      assert.equal(e.rateLimited, true);
      assert.ok(e.retryAfterMs > 30 * 60 * 1000);
      return true;
    });
    assert.equal(s.seen.length, 1);
    assert.deepEqual(r.waits, []);
  } finally {
    await s.close();
  }
});

test("backoff: a wait that would cross the deadline is not started", suite, async () => {
  const s = await scripted([[429, { "retry-after": "20" }], OK]);
  const r = recordedSleep();
  try {
    await assert.rejects(
      () => httpGetJson(`${s.origin}/releases`, { sleep: r.sleep, deadlineMs: 5000 }),
      (e) => e instanceof HttpError && e.statusCode === 429
    );
    assert.equal(s.seen.length, 1);
    assert.deepEqual(r.waits, []);
  } finally {
    await s.close();
  }
});

test("backoff: the deadline still bounds the whole call, waits included", suite, async () => {
  const s = await scripted([[503, { "retry-after": "0" }]]);
  try {
    const started = Date.now();
    await assert.rejects(
      () =>
        httpGetJson(`${s.origin}/releases`, {
          deadlineMs: 300,
          retries: 1000,
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms + 20)),
        }),
      /exceeded .* deadline|HTTP 503/
    );
    assert.ok(Date.now() - started < 3000, "stopped by the deadline, not by the attempt count");
  } finally {
    await s.close();
  }
});

test("backoff: a download refused once is fetched whole on the next attempt", suite, async () => {
  const s = await scripted([[503], [200, {}, IMAGE]]);
  const r = recordedSleep();
  try {
    const dir = tmpDir();
    const dest = path.join(dir, "image.bin");
    assert.equal(await httpDownloadToFile(`${s.origin}/asset`, dest, { sleep: r.sleep }), IMAGE.length);
    assert.deepEqual(fs.readFileSync(dest), IMAGE);
    assert.deepEqual(fs.readdirSync(dir), ["image.bin"]);
    assert.equal(s.seen.length, 2);
  } finally {
    await s.close();
  }
});

// --- release mirror ----------------------------------------------------------
// End to end against a real HTTPS server standing in for the mirror: listing,
// signature and image are all read from it, the selection is the one the
// GitHub listing gives, and the configured credential (an obvious fake) never
// reaches it on any request.
test("mirror: listing, signature and image are read without the credential ever being sent", suite, async () => {
  const FAKE_TOKEN = "FAKE-TOKEN-not-a-real-credential";
  const doc = parseCompatibility(fs.readFileSync(path.join(__dirname, "fixtures", "compat", "compatibility.json"), "utf8")).doc;
  const tags = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "releases", "S1TTXX-firmware.json"), "utf8"));
  const s = await startServer((req, res) => {
    if (req.url === "/v1/firmware/S1TTXX/releases.json") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(listing(s.origin)));
    }
    if (/\.bin\.sig$/.test(req.url)) {
      res.writeHead(200);
      return res.end(IMAGE_SIG);
    }
    if (/\.bin$/.test(req.url)) {
      res.writeHead(200);
      return res.end(IMAGE);
    }
    res.writeHead(404);
    res.end();
  });
  // The mirror's trimmed shape: names, sizes and browser_download_url only.
  const listing = (origin) =>
    tags.map((r) => {
      const v = r.tagName.replace(/^(dev-)?v/, "");
      const at = (name) => `${origin}/v1/firmware/S1TTXX/${r.tagName}/${name}`;
      return {
        tag_name: r.tagName,
        draft: r.isDraft,
        prerelease: r.isPrerelease,
        assets: [`S1TTXX-firmware-${v}.bin.sig`, `S1TTXX-merged-${v}.bin`, `S1TTXX-firmware-${v}.bin`].map((name) => ({
          name,
          size: name.endsWith(".sig") ? 64 : IMAGE.length,
          browser_download_url: at(name),
        })),
      };
    });
  const device = (kind, version) => ({
    kind, boardAddress: 0, slotIndex: kind === "powerbank" ? 1 : null, name: null,
    versionRaw: version, version: version.split(".").map(Number), status: 0, reachable: true, error: null,
  });
  try {
    const source = { provider: "github", repo: "Tomorrow-Tech-s-r-l/S1TTXX-firmware", mirror: `${s.origin}/v1/firmware/S1TTXX` };
    const opts = {
      channel: "stable",
      sources: { interface: source },
      token: FAKE_TOKEN,
      cliVersion: [0, 5, 0],
      cacheDir: tmpDir(),
      cacheKeepPerKind: 2,
      warnings: [],
      releaseSigningKey: SIGNER.pubFile,
      compat: { doc, origin: "network", location: "x", sequence: doc.sequence, generatedAt: null, error: null },
      installed: installedSet(doc, { cliVersion: [0, 5, 0], channel: "stable", cliTag: "dev-v0.5.0" }, [device("interface", "3.0.1")], [device("powerbank", "3.0.2")]),
    };
    const viaGithub = await selectGithubCandidate("interface", { provider: "github", repo: source.repo }, listing("https://api.github.com"), { ...opts, warnings: [] });
    const c = await resolveCandidate("interface", opts);
    assert.equal(c?.tag, "v3.0.3", opts.warnings.join("\n"));
    assert.equal(c.tag, viaGithub.tag, "the same release the GitHub listing selects");
    assert.equal(c.assetName, viaGithub.assetName);
    assert.equal(c.assetUrl, `${s.origin}/v1/firmware/S1TTXX/v3.0.3/S1TTXX-firmware-3.0.3.bin`);

    const file = await ensureImage(c, opts);
    assert.deepEqual(fs.readFileSync(file), IMAGE);

    assert.deepEqual(s.seen.map((r) => r.url), [
      "/v1/firmware/S1TTXX/releases.json",
      "/v1/firmware/S1TTXX/v3.0.3/S1TTXX-firmware-3.0.3.bin.sig",
      "/v1/firmware/S1TTXX/v3.0.3/S1TTXX-firmware-3.0.3.bin",
    ]);
    for (const r of s.seen) {
      assert.equal(r.headers.authorization, undefined, `no Authorization header to the mirror (${r.url})`);
      assert.equal(JSON.stringify(r.headers).includes(FAKE_TOKEN), false, `no credential in any header (${r.url})`);
    }
  } finally {
    await s.close();
  }
});

test("mirror: an image it serves without a valid signature is refused, like any other", suite, async () => {
  const s = await startServer((req, res) => {
    res.writeHead(200);
    res.end(req.url.endsWith(".sig") ? SIGNER.sign(Buffer.from("some other image")) : IMAGE);
  });
  try {
    const cacheDir = tmpDir();
    const candidate = {
      kind: "interface", tag: "v1.0.0", version: [1, 0, 0], prerelease: false,
      assetName: "S1TTXX-firmware-1.0.0.bin",
      assetUrl: `${s.origin}/v1/firmware/S1TTXX/v1.0.0/S1TTXX-firmware-1.0.0.bin`,
      assetSizeBytes: IMAGE.length, minCliVersion: null,
      signatureUrl: `${s.origin}/v1/firmware/S1TTXX/v1.0.0/S1TTXX-firmware-1.0.0.bin.sig`,
    };
    const opts = { channel: "stable", sources: {}, token: null, cliVersion: [0, 5, 0], cacheDir, cacheKeepPerKind: 2, warnings: [], releaseSigningKey: SIGNER.pubFile };
    await assert.rejects(ensureImage(candidate, opts), (e) => e.code === "SIGNATURE");
    assert.deepEqual(fs.readdirSync(cacheDir), [], "nothing is left in the cache");
  } finally {
    await s.close();
  }
});

test("urlForDisplay hides a mirror's ticket and a signed query, and nothing else", () => {
  assert.equal(
    urlForDisplay("https://api.example.test/station/v1/releases/TICKET.part-2/repos/o/r/releases.json"),
    "https://api.example.test/station/v1/releases/<redacted>/repos/o/r/releases.json"
  );
  assert.equal(urlForDisplay("https://cdn.example.test/a.bin?sig=SECRET&x=1"), "https://cdn.example.test/a.bin?<redacted>");
  for (const plain of [
    "https://api.github.com/repos/o/r/releases/tags/v1.0.0",
    "https://mirror.example.test/v1/firmware/S1TTXX/releases.json",
  ]) {
    assert.equal(urlForDisplay(plain), plain);
  }
});

test("mirror: its ticket is in no warning, error or report when it cannot be read", suite, async () => {
  const s = await startServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  try {
    const mirror = `${s.origin}/station/v1/releases/TICKET.abc/repos/o/r`;
    const warnings = [];
    const opts = { channel: "stable", sources: { interface: { provider: "github", repo: "o/r", mirror } }, token: null, cliVersion: [0, 5, 0], cacheDir: tmpDir(), cacheKeepPerKind: 2, warnings };
    assert.equal(await resolveCandidate("interface", opts), null);

    const compat = { repo: "o/r", tag: "current", asset: "compatibility.json", mirror };
    const github = { getJson: async () => ({ assets: [] }), getBuffer: httpGetBuffer };
    await assert.rejects(compatFetcher(github)(compat, null, { warnings }));

    assert.equal(warnings.length, 2);
    for (const w of warnings) {
      assert.match(w, /releases\/<redacted>\/.*HTTP 404/);
      assert.doesNotMatch(w, /TICKET/);
    }
    assert.ok(s.seen.every((r) => r.url.includes("TICKET.abc")), "the requests do carry it");

    // Read well, the address ends up in the report's `location`.
    const context = { warnings: [] };
    const doc = fs.readFileSync(path.join(__dirname, "fixtures", "compat", "compatibility.computed.json"));
    await compatFetcher({ ...github, getBuffer: async () => doc })(compat, null, context);
    assert.doesNotMatch(context.location, /TICKET/);
  } finally {
    await s.close();
  }
});
