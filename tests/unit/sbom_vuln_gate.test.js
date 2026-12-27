// EN 18031-1 GEC-1: the release SBOM (scripts/sbom.js) and the
// known-vulnerability gate (scripts/vuln-gate.js). No network: osv-scanner's
// report, the KEV catalogue and nodejs.org's index are synthetic fixtures.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..", "..");
const sbomLib = require("../../scripts/sbom");
const gate = require("../../scripts/vuln-gate");

const RT = { version: "22.23.4", major: 22, pkgFetchVersion: "3.6.7", targets: ["node22-linux-arm"] };

function npmSbom() {
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    metadata: { component: { "bom-ref": "station-cli@0.5.9", type: "library", name: "station-cli", version: "0.5.9" } },
    components: [
      { "bom-ref": "chalk@4.1.2", type: "library", name: "chalk", version: "4.1.2", purl: "pkg:npm/chalk@4.1.2" },
      {
        "bom-ref": "@serialport/bindings-cpp@13.0.0",
        type: "library",
        name: "@serialport/bindings-cpp",
        version: "13.0.0",
        purl: "pkg:npm/%40serialport/bindings-cpp@13.0.0",
      },
    ],
    dependencies: [{ ref: "station-cli@0.5.9", dependsOn: ["chalk@4.1.2"] }],
  };
}

// --- SBOM --------------------------------------------------------------------

test("sbom: the pkg target names exactly one Node.js major", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(sbomLib.targetNodeMajor(pkg), 22);
  assert.throws(
    () => sbomLib.targetNodeMajor({ pkg: { targets: ["node22-linux-arm"] }, scripts: { b: "pkg . --targets node20-linux-x64" } }),
    /exactly one Node\.js major/
  );
});

test("sbom: the embedded Node.js version is pkg-fetch's patched version for that major", () => {
  assert.equal(sbomLib.pkgNodeVersion(22, { "v20.19.0": [], "v22.23.4": [], "v24.1.0": [] }), "22.23.4");
  assert.throws(() => sbomLib.pkgNodeVersion(18, { "v22.23.4": [] }), /0 Node\.js 18 versions/);
  // The real toolchain, as npm ci installed it.
  const rt = sbomLib.nodeRuntime(ROOT);
  assert.match(rt.version, /^22\.\d+\.\d+$/);
});

test("sbom: the release SBOM is the application plus the Node.js runtime it embeds", () => {
  const s = sbomLib.buildSbom(npmSbom(), RT, { devNames: ["typescript"] });
  assert.equal(s.metadata.component.type, "application");
  const node = s.components.find((c) => c.name === "node");
  assert.equal(node.version, "22.23.4");
  assert.equal(node.type, "platform");
  assert.equal(node.cpe, "cpe:2.3:a:nodejs:node.js:22.23.4:*:*:*:*:*:*:*");
  assert.ok(s.dependencies.find((d) => d.ref === "station-cli@0.5.9").dependsOn.includes("nodejs-runtime@22.23.4"));
  // Idempotent: built twice, one runtime component.
  const again = sbomLib.buildSbom(s, RT);
  assert.equal(again.components.filter((c) => c.name === "node").length, 1);
});

test("sbom: a devDependency in the runtime SBOM fails the build", () => {
  const n = npmSbom();
  n.components.push({ "bom-ref": "typescript@5.9.3", name: "typescript", version: "5.9.3", purl: "pkg:npm/typescript@5.9.3" });
  assert.throws(() => sbomLib.buildSbom(n, RT, { devNames: ["typescript"] }), /devDependencies in the runtime SBOM: typescript/);
});

test("sbom: the asset name matches no selector a station or installer uses (C3, C8, S5-S8)", () => {
  const name = "station-cli.cdx.json";
  for (const n of [name, `${name}.sig`]) {
    assert.notEqual(n, "station-cli-linux-arm64");
    assert.notEqual(n, "metadata.json");
    assert.notEqual(n, "compatibility.json");
    assert.ok(!/\.bin$/.test(n));
    assert.ok(!/^S1TTXX-firmware-[0-9][^/]*\.bin$/i.test(n) && !/^P1TT2C-firmware-[0-9][^/]*\.bin$/i.test(n));
    assert.ok(!(/arm64/i.test(n) && n.endsWith(".tar.gz")));
  }
});

test("build.yml signs and publishes the SBOM, after the binaries, and keeps every legacy asset", () => {
  // Windows checkouts get CRLF line endings; the patterns below expect LF.
  const wf = fs.readFileSync(path.join(ROOT, ".github", "workflows", "build.yml"), "utf8").replace(/\r\n/g, "\n");
  const files = /files: \|\n((?:\s{12}\S.*\n)+)/.exec(wf)[1].trim().split(/\s+/);
  for (const a of ["station-cli-linux-arm64", "station-cli-linux-arm64.sig", "metadata.json", "metadata.json.sig"]) {
    assert.ok(files.includes(a), `${a} still published`);
  }
  assert.ok(files.includes("station-cli.cdx.json") && files.includes("station-cli.cdx.json.sig"));
  assert.ok(files.indexOf("station-cli.cdx.json") > files.indexOf("station-cli-linux-arm64"));
  assert.match(wf, /release-signing\.js sign[\s\S]*?station-cli\.cdx\.json/);
  assert.match(wf, /osv-scanner/);
  // `--output` is deprecated in osv-scanner v2; a release dropping it would
  // leave no report and block every release.
  assert.match(wf, /--output-file osv-report\.json/);
  assert.doesNotMatch(wf, /--output osv-report/);
  assert.match(wf, /needs: \[build, fwu-e2e, fw-contract, gate, vuln-scan\]/);
});

// --- vulnerability gate -------------------------------------------------------

function osvReport(pkgs) {
  return { results: [{ source: { path: "package-lock.json", type: "lockfile" }, packages: pkgs }] };
}

function finding(name, version, { id = "GHSA-aaaa-bbbb-cccc", cve = "CVE-2026-0001", score = "7.5", fixed = "9.9.9" } = {}) {
  return {
    package: { name, version, ecosystem: "npm" },
    vulnerabilities: [
      {
        id,
        aliases: [cve],
        affected: [{ package: { name, ecosystem: "npm" }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, ...(fixed ? [{ fixed }] : [])] }] }],
      },
    ],
    groups: [{ ids: [id], aliases: [id, cve], max_severity: score }],
  };
}

const SBOM = sbomLib.buildSbom(npmSbom(), RT);
const TODAY = "2026-12-08";

test("gate: a high runtime finding with a fix blocks the release", () => {
  const r = gate.evaluate({ osv: osvReport([finding("chalk", "4.1.2")]), sbom: SBOM, kev: { vulnerabilities: [] }, today: TODAY });
  assert.equal(r.ok, false);
  assert.equal(r.blocking.length, 1);
  assert.match(gate.report(r), /Release blocked/);
});

test("gate: dev-only, below 7, and no-fix findings are reported, not blocking", () => {
  const r = gate.evaluate({
    osv: osvReport([
      finding("tar", "7.5.1"), // devDependency of pkg: not in the runtime SBOM
      finding("chalk", "4.1.2", { score: "5.3" }),
      finding("@serialport/bindings-cpp", "13.0.0", { fixed: null }),
    ]),
    sbom: SBOM,
    kev: { vulnerabilities: [] },
    today: TODAY,
  });
  assert.equal(r.ok, true, gate.report(r));
  assert.equal(r.findings.length, 3);
});

test("gate: a KEV-listed CVE blocks whatever its score", () => {
  const osv = osvReport([finding("chalk", "4.1.2", { score: "4.0", cve: "CVE-2026-4242" })]);
  assert.equal(gate.evaluate({ osv, sbom: SBOM, kev: { vulnerabilities: [] }, today: TODAY }).ok, true);
  assert.equal(gate.evaluate({ osv, sbom: SBOM, kev: { vulnerabilities: [{ cveID: "CVE-2026-4242" }] }, today: TODAY }).ok, false);
});

test("gate: the GHSA severity word stands in for a missing CVSS score", () => {
  const f = finding("chalk", "4.1.2", { score: "" });
  f.vulnerabilities[0].database_specific = { severity: "HIGH" };
  assert.equal(gate.evaluate({ osv: osvReport([f]), sbom: SBOM, today: TODAY }).ok, false);
});

test("gate: an unscored runtime finding with a fix blocks and reads 'unknown'", () => {
  const f = finding("chalk", "4.1.2", { score: "" });
  const r = gate.evaluate({ osv: osvReport([f]), sbom: SBOM, kev: { vulnerabilities: [] }, today: TODAY });
  assert.equal(r.findings[0].score, null);
  assert.equal(r.ok, false);
  assert.equal(r.blocking.length, 1);
  assert.match(gate.report(r), /\| unknown \|/);
  // ...but not when it is dev-only or has no fix.
  const dev = gate.evaluate({ osv: osvReport([finding("typescript", "5.0.0", { score: "" })]), sbom: SBOM, today: TODAY });
  assert.equal(dev.ok, true, gate.report(dev));
  const nofix = gate.evaluate({ osv: osvReport([finding("chalk", "4.1.2", { score: "", fixed: null })]), sbom: SBOM, today: TODAY });
  assert.equal(nofix.ok, true, gate.report(nofix));
});

function vex(statement) {
  return { "@context": "https://openvex.dev/ns/v0.2.0", statements: [statement] };
}

test("gate: a valid VEX statement exempts; no reason or an expired review date does not", () => {
  const osv = osvReport([finding("@serialport/bindings-cpp", "13.0.0")]);
  const base = {
    vulnerability: { name: "GHSA-aaaa-bbbb-cccc" },
    products: [{ "@id": "pkg:npm/%40serialport/bindings-cpp@13.0.0" }],
    status: "not_affected",
    justification: "vulnerable_code_not_in_execute_path",
  };
  const ok = gate.evaluate({ osv, sbom: SBOM, vex: vex({ ...base, status_notes: "review by 2027-03-01" }), today: TODAY });
  assert.equal(ok.ok, true, gate.report(ok));

  const expired = gate.evaluate({ osv, sbom: SBOM, vex: vex({ ...base, status_notes: "review by 2026-01-01" }), today: TODAY });
  assert.equal(expired.ok, false);
  assert.ok(expired.warnings.some((w) => /review date 2026-01-01 has passed/.test(w)));

  const noDate = gate.evaluate({ osv, sbom: SBOM, vex: vex(base), today: TODAY });
  assert.equal(noDate.ok, false);

  const otherProduct = gate.evaluate({
    osv,
    sbom: SBOM,
    vex: vex({ ...base, products: [{ "@id": "pkg:npm/chalk@4.1.2" }], status_notes: "review by 2027-03-01" }),
    today: TODAY,
  });
  assert.equal(otherProduct.ok, false, "a statement about another product exempts nothing");

  const { justification, ...noReason } = base;
  assert.ok(justification);
  const dateOnly = gate.evaluate({ osv, sbom: SBOM, vex: vex({ ...noReason, status_notes: "review by 2027-03-01" }), today: TODAY });
  assert.equal(dateOnly.ok, false, "a review date alone is not a reason");
  assert.ok(dateOnly.warnings.some((w) => /no justification/.test(w)));
  const idx = gate.vexIndex(vex({ ...noReason, status_notes: "review by 2027-03-01" }), TODAY);
  assert.equal(idx.byId.size, 0);

  const notesReason = gate.evaluate({
    osv,
    sbom: SBOM,
    vex: vex({ ...noReason, status_notes: "Only reached from the dev-only flasher. Review by 2027-03-01." }),
    today: TODAY,
  });
  assert.equal(notesReason.ok, true, "a reason written in status_notes besides the date counts");
});

test("gate: osv-scanner ignores need a reason and an ignoreUntil date", () => {
  const ok = gate.parseIgnores('[[IgnoredVulns]]\nid = "GHSA-x"\nignoreUntil = 2027-01-01T00:00:00Z\nreason = "dev only"\n');
  assert.deepEqual(gate.checkIgnores(ok), []);
  const bad = gate.parseIgnores('# header\n[[IgnoredVulns]]\nid = "GHSA-y"\nreason = "later"\n');
  assert.deepEqual(gate.checkIgnores(bad), ["GHSA-y: ignore without ignoreUntil"]);
  const r = gate.evaluate({ osv: osvReport([]), sbom: SBOM, ignores: bad, today: TODAY });
  assert.equal(r.ok, false);
});

test("gate: the repository's own osv-scanner.toml and VEX file are valid", () => {
  const ignores = gate.parseIgnores(fs.readFileSync(path.join(ROOT, "osv-scanner.toml"), "utf8"));
  assert.deepEqual(gate.checkIgnores(ignores), []);
  const v = JSON.parse(fs.readFileSync(path.join(ROOT, "security", "vex.openvex.json"), "utf8"));
  assert.equal(v["@context"], "https://openvex.dev/ns/v0.2.0");
  assert.deepEqual(gate.vexIndex(v, TODAY).invalid, []);
});

test("gate: an SBOM without the Node.js runtime fails; a newer Node security release warns", () => {
  const noNode = { ...SBOM, components: SBOM.components.filter((c) => c.name !== "node") };
  assert.equal(gate.evaluate({ osv: osvReport([]), sbom: noNode, today: TODAY }).ok, false);
  const idx = [
    { version: "v24.0.1", security: true },
    { version: "v22.23.5", security: true },
    { version: "v22.23.3", security: true },
    { version: "v22.24.0", security: false },
  ];
  assert.deepEqual(gate.nodeSecurityAfter(idx, "22.23.4"), ["v22.23.5"]);
  const r = gate.evaluate({ osv: osvReport([]), sbom: SBOM, nodeIndex: idx, kev: { vulnerabilities: [] }, today: TODAY });
  assert.equal(r.ok, true, "a Node.js runtime advisory warns, it does not block");
  assert.ok(r.warnings.some((w) => /Node\.js 22\.23\.4 has newer security releases \(v22\.23\.5\)/.test(w)));
});

test("gate CLI: an empty or missing scanner report is never a pass", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vuln-gate-"));
  const sbomFile = path.join(dir, "s.json");
  fs.writeFileSync(sbomFile, JSON.stringify(SBOM));
  fs.writeFileSync(path.join(dir, "osv.json"), "");
  const script = path.join(ROOT, "scripts", "vuln-gate.js");
  const empty = spawnSync(process.execPath, [script, "--osv", path.join(dir, "osv.json"), "--sbom", sbomFile], { encoding: "utf8" });
  assert.equal(empty.status, 2);
  fs.writeFileSync(path.join(dir, "osv.json"), JSON.stringify(osvReport([finding("chalk", "4.1.2")])));
  const blocked = spawnSync(process.execPath, [script, "--osv", path.join(dir, "osv.json"), "--sbom", sbomFile, "--today", TODAY], {
    encoding: "utf8",
  });
  assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr);
  fs.writeFileSync(path.join(dir, "osv.json"), JSON.stringify({ results: [] }));
  const clean = spawnSync(process.execPath, [script, "--osv", path.join(dir, "osv.json"), "--sbom", sbomFile, "--today", TODAY], {
    encoding: "utf8",
  });
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
});
