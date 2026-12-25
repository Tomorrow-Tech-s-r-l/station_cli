/**
 * The layered configuration: precedence, validation, and — above all — that a
 * credential can never be printed by accident or supplied on the command line.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const util = require("node:util");

const { loadConfig, printableConfig, deepMerge, envLayer } = require("../dist/config/loader");
const {
  defaultConfig,
  validateRaw,
  effectiveLockFile,
  CONFIG_JSON_SCHEMA,
  VALIDATOR_KNOWN_KEYS,
  mirrorUrlProblem,
  mirrorListingUrl,
  compatMirrorUrl,
} = require("../dist/config/schema");
const { credentialHint } = require("../dist/config/cli");
const { Secret } = require("../dist/config/secret");

const CANARY = "ghp_CANARY_must_never_be_printed_0123456789";

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cfg-"));
}
function writeJson(dir, name, obj, mode = 0o600) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, JSON.stringify(obj));
  fs.chmodSync(p, mode);
  return p;
}
/** Isolated load: no real /etc, no real home, no inherited env. */
function load(opts = {}) {
  const dir = tmp();
  return loadConfig({
    systemConfigPath: path.join(dir, "absent-system.json"),
    userConfigPath: path.join(dir, "absent-user.json"),
    env: {},
    ...opts,
  });
}

// --- defaults -------------------------------------------------------------

test("built-in defaults carry no deployment knowledge", () => {
  const d = defaultConfig();
  assert.deepEqual(d.firmware.sources, {}, "no firmware repositories are baked in");
  assert.equal(d.credentials.github.token, null);
  // The one name built in is where compatibility.json is published — part of
  // the release contract every component reads, not a deployment. Everything
  // else stays generic.
  const { compat, ...rest } = d;
  const text = JSON.stringify(rest).toLowerCase();
  for (const word of ["amperry", "tomorrow", "github.com"]) {
    assert.ok(!text.includes(word), `defaults must not mention "${word}"`);
  }
  assert.deepEqual(compat, { repo: "Tomorrow-Tech-s-r-l/release-compatibility-cli", tag: "current", asset: "compatibility.json" });
});

test("defaults are conservative", () => {
  const f = defaultConfig().firmware;
  assert.equal(f.channel, "stable");
  assert.equal(f.minBatteryPercent, 30);
  assert.equal(f.maxTargets, 6, "a hand-run fw-apply is capped by default (F11)");
  assert.ok(f.maxDurationSeconds > 0, "runs have a time budget by default (F8)");
});

test("the lock sits next to the state file unless set explicitly", () => {
  const f = { ...defaultConfig().firmware, stateFile: "/var/lib/x/fwu-state.json", lockFile: null };
  assert.equal(effectiveLockFile(f), "/var/lib/x/fwu.lock");
  assert.equal(effectiveLockFile({ ...f, lockFile: "/run/fwu.lock" }), "/run/fwu.lock");
});

// --- precedence -----------------------------------------------------------

test("layers apply in order: system < user < env < file < stdin < flags", async () => {
  const dir = tmp();
  const system = writeJson(dir, "system.json", { firmware: { channel: "beta", minBatteryPercent: 10, maxTargets: 1, attemptsPerTarget: 1, maxFailures: 1 } });
  const user = writeJson(dir, "user.json", { firmware: { minBatteryPercent: 20, maxTargets: 2, attemptsPerTarget: 2, maxFailures: 2 } });
  const file = writeJson(dir, "file.json", { firmware: { maxTargets: 4, attemptsPerTarget: 4, maxFailures: 4 } });
  const r = await loadConfig({
    systemConfigPath: system,
    userConfigPath: user,
    env: { STATION_CLI_FWU_CACHE_DIR: "/env/cache" },
    configPath: file,
    configStdin: true,
    readStdin: async () => JSON.stringify({ firmware: { attemptsPerTarget: 5, maxFailures: 5 } }),
    flags: { firmware: { maxFailures: 7 } },
  });
  assert.deepEqual(r.errors, []);
  const f = r.config.firmware;
  assert.equal(f.channel, "beta"); // system only
  assert.equal(f.minBatteryPercent, 20); // user over system
  assert.equal(f.cacheDir, "/env/cache"); // env
  assert.equal(f.maxTargets, 4); // file over user
  assert.equal(f.attemptsPerTarget, 5); // stdin over file
  assert.equal(f.maxFailures, 7); // flags over everything
  assert.deepEqual(
    r.layers.filter((l) => l.applied).map((l) => l.name),
    ["defaults", "system", "user", "env", "file", "stdin", "flags"]
  );
});

test("deep merge combines objects and replaces everything else", () => {
  const merged = deepMerge(
    { firmware: { sources: { interface: { provider: "github", repo: "a/b" } }, channel: "stable" } },
    { firmware: { sources: { powerbank: { provider: "github", repo: "c/d" } } } }
  );
  assert.deepEqual(Object.keys(merged.firmware.sources), ["interface", "powerbank"]);
  assert.equal(merged.firmware.channel, "stable");
});

test("optional layers may be absent; an explicitly requested --config may not", async () => {
  const r = await load();
  assert.deepEqual(r.errors, []);
  const bad = await load({ configPath: "/definitely/not/here.json" });
  assert.equal(bad.errors.length, 1);
  assert.match(bad.errors[0], /--config/);
});

test("STATION_CLI_CONFIG names a file when --config is not given", async () => {
  const dir = tmp();
  const f = writeJson(dir, "c.json", { firmware: { channel: "beta" } });
  const r = await load({ env: { STATION_CLI_CONFIG: f } });
  assert.equal(r.config.firmware.channel, "beta");
});

// --- environment ----------------------------------------------------------

test("env: STATION_CLI_* wins over the legacy and conventional names", () => {
  const e = envLayer({ STATION_CLI_GITHUB_TOKEN: "a", AMPERRY_FWU_GITHUB_TOKEN: "b", GITHUB_TOKEN: "c", GH_TOKEN: "d" });
  assert.equal(e.credentials.github.token, "a");
  assert.equal(envLayer({ AMPERRY_FWU_GITHUB_TOKEN: "b", GITHUB_TOKEN: "c" }).credentials.github.token, "b");
  assert.equal(envLayer({ GITHUB_TOKEN: "c", GH_TOKEN: "d" }).credentials.github.token, "c");
});

test("env: legacy AMPERRY_FWU_* paths are still honoured", () => {
  const e = envLayer({ AMPERRY_FWU_CACHE_DIR: "/c", AMPERRY_FWU_STATE_FILE: "/s.json" });
  assert.equal(e.firmware.cacheDir, "/c");
  assert.equal(e.firmware.stateFile, "/s.json");
});

// --- validation -----------------------------------------------------------

test("an error names the layer it came from", async () => {
  const r = await load({
    configStdin: true,
    readStdin: async () => JSON.stringify({ firmware: { channel: "nightly" } }),
  });
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /^stdin: firmware\.channel must be "stable" or "beta"/);
});

test("unknown keys are warnings (typos), not errors", async () => {
  const r = await load({
    configStdin: true,
    readStdin: async () => JSON.stringify({ firmware: { minBaterryPercent: 50 } }),
  });
  assert.deepEqual(r.errors, []);
  assert.ok(r.warnings.some((w) => /firmware\.minBaterryPercent unknown key/.test(w)));
});

test("malformed JSON on stdin is a clear error", async () => {
  const r = await load({ configStdin: true, readStdin: async () => "{nope" });
  assert.match(r.errors[0], /--config-stdin: not valid JSON/);
});

test("empty stdin is simply not applied", async () => {
  const r = await load({ configStdin: true, readStdin: async () => "  \n" });
  assert.deepEqual(r.errors, []);
  assert.equal(r.layers.find((l) => l.name === "stdin").applied, false);
});

test("an editor's $schema key is accepted and ignored", async () => {
  const r = await load({
    configStdin: true,
    readStdin: async () => JSON.stringify({ $schema: "x", firmware: { channel: "beta" } }),
  });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.warnings, []);
});

test("validation catches bad values", () => {
  const cases = [
    [{ version: 2 }, /unsupported version/],
    [{ firmware: { minBatteryPercent: 150 } }, /between 0 and 100/],
    [{ firmware: { attemptsPerTarget: 0 } }, /between 1 and 10/],
    [{ firmware: { sources: { interface: { provider: "github", repo: "no-slash" } } } }, /owner\/name/],
    [{ firmware: { sources: { interface: { provider: "s3", repo: "a/b" } } } }, /must be "github"/],
    [{ firmware: { sources: { interface: { provider: "dir", path: "relative/dir" } } } }, /absolute path/],
    [{ firmware: { sources: { interface: { provider: "dir" } } } }, /absolute path/],
    [{ firmware: { sources: { interface: { provider: "github", repo: "a/b", assetPattern: "(" } } } }, /invalid regular expression/],
    [{ credentials: { github: { token: 42 } } }, /string or null/],
    [[], /JSON object/],
  ];
  for (const [doc, re] of cases) {
    const { errors } = validateRaw(doc);
    assert.ok(errors.some((e) => re.test(e.message)), `${JSON.stringify(doc)} should fail with ${re}`);
  }
});

test("the published schema and the validator know the same keys", () => {
  const props = (o) => Object.keys(o.properties).sort();
  const s = CONFIG_JSON_SCHEMA.properties;
  assert.deepEqual(props(CONFIG_JSON_SCHEMA), [...VALIDATOR_KNOWN_KEYS[""]].sort());
  assert.deepEqual(props(s.firmware), [...VALIDATOR_KNOWN_KEYS.firmware].sort());
  assert.deepEqual(props(s.firmware.properties.sources), [...VALIDATOR_KNOWN_KEYS["firmware.sources"]].sort());
  assert.deepEqual(props(s.firmware.properties.sources.properties.interface), [...VALIDATOR_KNOWN_KEYS["firmware.sources.*"]].sort());
  assert.deepEqual(props(s.logging), [...VALIDATOR_KNOWN_KEYS.logging].sort());
  assert.deepEqual(props(s.compat), [...VALIDATOR_KNOWN_KEYS.compat].sort());
  assert.deepEqual(props(s.credentials.properties.github), [...VALIDATOR_KNOWN_KEYS["credentials.github"]].sort());
});

// --- release mirror -------------------------------------------------------

const MIRROR = "https://mirror.example.test/v1/firmware/S1TTXX";
const ghSource = (mirror) => ({ provider: "github", repo: "a/b", mirror });

test("mirror: an https URL is accepted for a firmware source and for compat", async () => {
  const doc = {
    firmware: { sources: { interface: ghSource(MIRROR), powerbank: ghSource(`${MIRROR}/`) } },
    compat: { mirror: "https://mirror.example.test/v1/compat/compatibility.json" },
  };
  assert.deepEqual(validateRaw(doc), { errors: [], warnings: [] }, "known key: no typo warning either");

  const r = await load({ configStdin: true, readStdin: async () => JSON.stringify(doc) });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.warnings, []);
  assert.equal(r.config.firmware.sources.interface.mirror, MIRROR);
  assert.equal(r.config.firmware.sources.interface.repo, "a/b", "provider and repo stay as they were");
  assert.equal(r.config.compat.mirror, doc.compat.mirror);
  assert.equal(r.config.compat.repo, "Tomorrow-Tech-s-r-l/release-compatibility-cli", "the default repo is kept");
});

// Values the validator must refuse. The last block are ones the WHATWG URL
// parser alone lets through (empty query or fragment, upper-case scheme,
// a space it escapes) and the published pattern does not.
const BAD_MIRRORS = [
  "http://mirror.example.test/v1/firmware/S1TTXX",
  "ftp://mirror.example.test/x",
  "file:///srv/mirror",
  "mirror.example.test/v1",
  "/v1/firmware/S1TTXX",
  "https://user:pw@mirror.example.test/v1",
  "https://mirror.example.test/v1?key=abc",
  "https://mirror.example.test/v1#frag",
  " https://mirror.example.test/v1",
  "",
  42,
  null,
  "https://mirror.example.test/x?",
  "https://mirror.example.test/x#",
  "HTTPS://mirror.example.test/x",
  "https://mirror.example.test/a b",
  "https://mirror.example.test/x\n",
  "https://@mirror.example.test/x",
];

test("mirror: anything but a plain https URL is a warning, never a hard error", () => {
  for (const value of BAD_MIRRORS) {
    assert.notEqual(mirrorUrlProblem(value), null, JSON.stringify(value));
    for (const [doc, where] of [
      [{ firmware: { sources: { interface: ghSource(value) } } }, "firmware.sources.interface.mirror"],
      [{ compat: { mirror: value } }, "compat.mirror"],
    ]) {
      const { errors, warnings } = validateRaw(doc);
      assert.deepEqual(errors, [], `${JSON.stringify(value)} must not stop the CLI`);
      assert.ok(
        warnings.some((w) => w.path === where && /mirror ignored.*https:\/\/ URL/.test(w.message)),
        `${JSON.stringify(value)} should be warned about at ${where}: ${JSON.stringify(warnings)}`
      );
    }
  }
});

test("mirror: an unusable value is dropped from the effective config and GitHub stays the source", async () => {
  // "" and a bare path are what an installer template gives with an empty base.
  for (const value of ["", "/v1/firmware/S1TTXX", "http://mirror.example.test/x", "https://mirror.example.test/x?"]) {
    const doc = {
      firmware: { sources: { interface: ghSource(value), powerbank: ghSource(MIRROR) } },
      compat: { mirror: value },
    };
    const r = await load({ configStdin: true, readStdin: async () => JSON.stringify(doc) });
    assert.deepEqual(r.errors, [], `${JSON.stringify(value)}: firmware commands must still run`);
    assert.equal(r.warnings.filter((w) => /mirror ignored/.test(w)).length, 2, r.warnings.join("\n"));
    const src = r.config.firmware.sources;
    assert.equal("mirror" in src.interface, false, "the key is gone, not kept with a bad value");
    assert.deepEqual({ provider: src.interface.provider, repo: src.interface.repo }, { provider: "github", repo: "a/b" });
    assert.equal(src.powerbank.mirror, MIRROR, "a valid mirror next to it is untouched");
    assert.equal("mirror" in r.config.compat, false);
    assert.equal(r.config.compat.asset, "compatibility.json", "the rest of compat is kept");
    assert.equal(mirrorListingUrl(src.interface), null);
    assert.equal(compatMirrorUrl(r.config.compat), null);
  }
});

test("mirror: an unusable value in a higher layer switches the lower layer's mirror off", async () => {
  const dir = tmp();
  const system = writeJson(dir, "system.json", {
    firmware: { sources: { interface: ghSource(MIRROR) } },
    compat: { mirror: "https://mirror.example.test/v1/compat" },
  });
  const r = await load({
    systemConfigPath: system,
    configStdin: true,
    readStdin: async () => JSON.stringify({ firmware: { sources: { interface: ghSource("") } } }),
  });
  assert.deepEqual(r.errors, []);
  assert.equal("mirror" in r.config.firmware.sources.interface, false);
  assert.equal(r.config.firmware.sources.interface.repo, "a/b");
  assert.equal(r.config.compat.mirror, "https://mirror.example.test/v1/compat", "only the one that was overridden");
});

test("mirror: the URL helpers never build a URL from an unusable value", () => {
  const compat = { repo: "a/b", tag: "current", asset: "compatibility.json" };
  for (const value of ["https://m.example.test/x?", "https://m.example.test/x#", "http://m.example.test/x", "/v1/x"]) {
    assert.equal(mirrorListingUrl(ghSource(value)), null, value);
    assert.equal(compatMirrorUrl({ ...compat, mirror: value }), null, value);
  }
});

test("mirror: the validator never accepts what the published schema's pattern refuses", () => {
  const src = CONFIG_JSON_SCHEMA.properties.firmware.properties.sources.properties.interface.properties.mirror;
  const compat = CONFIG_JSON_SCHEMA.properties.compat.properties.mirror;
  assert.equal(src.pattern, compat.pattern);
  const re = new RegExp(src.pattern);
  for (const value of [MIRROR, `${MIRROR}/`, "https://mirror.example.test", "https://storage.example.test:8443/a/b.json"]) {
    assert.equal(re.test(value), true, value);
    assert.equal(mirrorUrlProblem(value), null, value);
  }
  for (const value of BAD_MIRRORS.filter((v) => typeof v === "string")) {
    assert.equal(re.test(value), false, JSON.stringify(value));
    assert.notEqual(mirrorUrlProblem(value), null, JSON.stringify(value));
  }
  // The edge the parser hides: every string either side might see differently.
  const probes = ["?", "#", "?k", "#f", " ", "\t", "/", "//", "/a@b", ":443", ":443/x?"];
  for (const tail of probes) {
    for (const base of ["https://m.example.test", "https://m.example.test/x", "HTTPS://m.example.test/x", "https://u@m.example.test"]) {
      const value = base + tail;
      if (mirrorUrlProblem(value) === null) assert.equal(re.test(value), true, `validator accepts ${JSON.stringify(value)}, schema refuses`);
    }
  }
});

test("mirror: the listing and compat URLs are derived from the configured base", () => {
  assert.equal(mirrorListingUrl(ghSource(MIRROR)), `${MIRROR}/releases.json`);
  assert.equal(mirrorListingUrl(ghSource(`${MIRROR}//`)), `${MIRROR}/releases.json`);
  assert.equal(mirrorListingUrl({ provider: "github", repo: "a/b" }), null);
  const compat = { repo: "a/b", tag: "current", asset: "compatibility.json" };
  assert.equal(compatMirrorUrl(compat), null);
  assert.equal(compatMirrorUrl({ ...compat, mirror: "https://m.example.test/v1/compat/" }), "https://m.example.test/v1/compat/compatibility.json");
  assert.equal(compatMirrorUrl({ ...compat, mirror: "https://m.example.test/v1/compat/c.json" }), "https://m.example.test/v1/compat/c.json");
});

test("mirror: the missing-credential hint is dropped when nothing needs GitHub, softened when something does", async () => {
  const cfg = async (doc) => (await load({ configStdin: true, readStdin: async () => JSON.stringify(doc) })).config;
  const compat = { mirror: "https://mirror.example.test/v1/compat" };

  // As before the mirror key: the original hint.
  assert.match(credentialHint(await cfg({})), /private firmware repositories will be unreadable/);
  assert.match(
    credentialHint(await cfg({ firmware: { sources: { interface: { provider: "github", repo: "a/b" } } } })),
    /private firmware repositories will be unreadable/
  );
  // Everything mirrored: no credential needed, nothing to say.
  assert.equal(
    credentialHint(await cfg({ firmware: { sources: { interface: ghSource(MIRROR), powerbank: ghSource(MIRROR) } }, compat })),
    null
  );
  // Partly mirrored: name what still reads GitHub.
  const partial = credentialHint(await cfg({ firmware: { sources: { interface: ghSource(MIRROR), powerbank: { provider: "github", repo: "a/c" } } }, compat }));
  assert.match(partial, /firmware\.sources\.powerbank has no mirror/);
  assert.doesNotMatch(partial, /firmware\.sources\.interface/);
  assert.match(credentialHint(await cfg({ firmware: { sources: { interface: ghSource(MIRROR) } } })), /compat has no mirror/);
});

// --- secrets --------------------------------------------------------------

test("a credential cannot be printed by any ordinary means", async () => {
  const r = await load({
    configStdin: true,
    readStdin: async () => JSON.stringify({ credentials: { github: { token: CANARY } } }),
  });
  const token = r.config.credentials.github.token;
  assert.ok(token instanceof Secret);
  assert.equal(token.reveal(), CANARY, "reveal() is the one way in");
  for (const rendering of [
    JSON.stringify(r.config),
    JSON.stringify(printableConfig(r.config)),
    String(token),
    `${token}`,
    util.inspect(r.config, { depth: 10 }),
    util.format("%o %s %j", r.config, token, r.config),
    JSON.stringify(r.layers),
  ]) {
    assert.ok(!rendering.includes(CANARY), `leaked in: ${rendering.slice(0, 80)}…`);
  }
  assert.equal(printableConfig(r.config).credentials.github.token, "<redacted: present>");
});

test("the layer report lists a credential by path, never by value", async () => {
  const r = await load({
    configStdin: true,
    readStdin: async () => JSON.stringify({ credentials: { github: { token: CANARY } } }),
  });
  assert.deepEqual(r.layers.find((l) => l.name === "stdin").keys, ["credentials.github.token"]);
});

test("credentials can never arrive as flags", async () => {
  const r = await load({ flags: { credentials: { github: { token: CANARY } } } });
  assert.ok(r.errors.some((e) => /credentials cannot be supplied as command-line flags/.test(e)));
  assert.equal(r.config.credentials.github.token, null);
});

test("a world-readable file holding a credential is flagged, like ssh does", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX permissions only");
  const dir = tmp();
  const loose = writeJson(dir, "loose.json", { credentials: { github: { token: CANARY } } }, 0o644);
  const tight = writeJson(dir, "tight.json", { credentials: { github: { token: CANARY } } }, 0o600);
  const noSecret = writeJson(dir, "plain.json", { firmware: { channel: "beta" } }, 0o644);
  assert.ok((await load({ configPath: loose })).warnings.some((w) => /chmod 600/.test(w)));
  assert.ok(!(await load({ configPath: tight })).warnings.some((w) => /chmod/.test(w)));
  assert.ok(!(await load({ configPath: noSecret })).warnings.some((w) => /chmod/.test(w)));
  // and the warning itself never carries the value
  assert.ok(!(await load({ configPath: loose })).warnings.join().includes(CANARY));
});

test("a blank credential is treated as absent", async () => {
  const r = await load({
    configStdin: true,
    readStdin: async () => JSON.stringify({ credentials: { github: { token: "   " } } }),
  });
  assert.equal(r.config.credentials.github.token, null);
});
