#!/usr/bin/env node
/**
 * EN 18031-1 GEC-1: the software bill of materials of a station-cli release.
 *
 *   node scripts/sbom.js build --out station-cli.cdx.json [--npm-sbom <file>]
 *   node scripts/sbom.js node-runtime
 *
 * `build` runs `npm sbom --omit dev --sbom-format cyclonedx --package-lock-only`
 * (or reads its output from --npm-sbom, for tests) — the runtime npm packages
 * exactly as package-lock.json pins them, which is what `npm ci` installs and
 * pkg packs — and adds what npm cannot see: the Node.js runtime that pkg embeds
 * in every executable. Its version is the one @yao-pkg/pkg-fetch (as locked,
 * read from node_modules) builds for the major in package.json `pkg.targets`;
 * `node-runtime` prints just that.
 *
 * The SBOM is published as the release asset `station-cli.cdx.json` with its
 * detached `station-cli.cdx.json.sig`. The name matches no selector a station
 * uses (`station-cli-linux-arm64`, `metadata.json`, `compatibility.json`,
 * `*.bin`): see the update-compatibility contract, rules C3/C8/S5-S8.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");

/** The Node.js major pkg targets, from package.json `pkg.targets` (e.g. node22-linux-arm). */
function targetNodeMajor(pkgJson) {
  const majors = new Set(
    ((pkgJson.pkg && pkgJson.pkg.targets) || [])
      .map((t) => /^node(\d+)-/.exec(String(t)))
      .filter(Boolean)
      .map((m) => Number(m[1]))
  );
  // The executable build scripts name their own target; they must agree.
  for (const script of Object.values(pkgJson.scripts || {})) {
    for (const m of String(script).matchAll(/--targets\s+node(\d+)-/g)) majors.add(Number(m[1]));
  }
  if (majors.size !== 1) {
    throw new Error(`package.json must target exactly one Node.js major for pkg, found: ${[...majors].join(", ") || "none"}`);
  }
  return [...majors][0];
}

/**
 * The exact Node.js version pkg-fetch builds for `major`, from its
 * patches/patches.json (one patched version per major).
 */
function pkgNodeVersion(major, patches) {
  const hits = Object.keys(patches).filter((v) => new RegExp(`^v${major}\\.\\d+\\.\\d+$`).test(v));
  if (hits.length !== 1) {
    throw new Error(`pkg-fetch patches.json lists ${hits.length} Node.js ${major} versions (${hits.join(", ")}); expected one`);
  }
  return hits[0].slice(1);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** Node runtime facts from the installed toolchain. */
function nodeRuntime(root = ROOT) {
  const pkgJson = readJson(path.join(root, "package.json"));
  const fetchDir = path.join(root, "node_modules", "@yao-pkg", "pkg-fetch");
  let patches;
  let fetchVersion;
  try {
    patches = readJson(path.join(fetchDir, "patches", "patches.json"));
    fetchVersion = readJson(path.join(fetchDir, "package.json")).version;
  } catch (e) {
    throw new Error(`cannot read @yao-pkg/pkg-fetch (run npm ci first): ${e.message}`);
  }
  const major = targetNodeMajor(pkgJson);
  return {
    version: pkgNodeVersion(major, patches),
    major,
    pkgFetchVersion: fetchVersion,
    targets: (pkgJson.pkg && pkgJson.pkg.targets) || [],
  };
}

/** The CycloneDX component for the embedded Node.js runtime. */
function nodeComponent(rt) {
  return {
    "bom-ref": `nodejs-runtime@${rt.version}`,
    type: "platform",
    supplier: { name: "OpenJS Foundation" },
    name: "node",
    version: rt.version,
    description:
      "Node.js runtime embedded in every station-cli executable by @yao-pkg/pkg " +
      `(binary built by @yao-pkg/pkg-fetch ${rt.pkgFetchVersion} from the upstream release, with pkg's patches)`,
    scope: "required",
    licenses: [{ license: { id: "MIT" } }],
    purl: `pkg:generic/node@${rt.version}?download_url=https://nodejs.org/dist/v${rt.version}/`,
    cpe: `cpe:2.3:a:nodejs:node.js:${rt.version}:*:*:*:*:*:*:*`,
    externalReferences: [
      { type: "website", url: "https://nodejs.org/" },
      { type: "advisories", url: "https://nodejs.org/en/blog/vulnerability" },
    ],
    properties: [
      { name: "station-cli:embedded-by", value: `@yao-pkg/pkg-fetch@${rt.pkgFetchVersion}` },
      { name: "station-cli:pkg-targets", value: rt.targets.join(",") },
    ],
  };
}

/**
 * Turns npm's SBOM into the release SBOM: the root is the application, the
 * Node runtime is a component it depends on, nothing from devDependencies.
 */
function buildSbom(npmSbom, rt, { devNames = [] } = {}) {
  if (!npmSbom || npmSbom.bomFormat !== "CycloneDX" || !Array.isArray(npmSbom.components)) {
    throw new Error("not a CycloneDX SBOM from npm");
  }
  const sbom = JSON.parse(JSON.stringify(npmSbom));
  const root = sbom.metadata && sbom.metadata.component;
  if (!root || !root["bom-ref"]) throw new Error("npm SBOM has no root component");
  root.type = "application";
  sbom.metadata.lifecycles = [{ phase: "build" }];
  const leaked = sbom.components.filter((c) => devNames.includes(c.name)).map((c) => c.name);
  if (leaked.length) throw new Error(`devDependencies in the runtime SBOM: ${leaked.join(", ")}`);

  const node = nodeComponent(rt);
  sbom.components = sbom.components.filter((c) => c["bom-ref"] !== node["bom-ref"]);
  sbom.components.push(node);
  sbom.dependencies = sbom.dependencies || [];
  let rootDep = sbom.dependencies.find((d) => d.ref === root["bom-ref"]);
  if (!rootDep) {
    rootDep = { ref: root["bom-ref"], dependsOn: [] };
    sbom.dependencies.push(rootDep);
  }
  if (!rootDep.dependsOn.includes(node["bom-ref"])) rootDep.dependsOn.push(node["bom-ref"]);
  if (!sbom.dependencies.some((d) => d.ref === node["bom-ref"])) {
    sbom.dependencies.push({ ref: node["bom-ref"], dependsOn: [] });
  }
  return sbom;
}

function runNpmSbom(root = ROOT) {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  return execFileSync(
    npm,
    ["sbom", "--omit", "dev", "--sbom-format", "cyclonedx", "--sbom-type", "application", "--package-lock-only"],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }
  );
}

function arg(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

function main(argv) {
  const cmd = argv[0];
  if (cmd === "node-runtime") {
    process.stdout.write(`${nodeRuntime().version}\n`);
    return 0;
  }
  if (cmd === "build") {
    const out = arg(argv, "--out");
    if (!out) throw new Error("--out is required");
    const from = arg(argv, "--npm-sbom");
    const npmSbom = JSON.parse(from ? fs.readFileSync(from, "utf8") : runNpmSbom());
    const pkgJson = readJson(path.join(ROOT, "package.json"));
    const sbom = buildSbom(npmSbom, nodeRuntime(), { devNames: Object.keys(pkgJson.devDependencies || {}) });
    fs.writeFileSync(out, `${JSON.stringify(sbom, null, 2)}\n`);
    console.log(`${out}: ${sbom.components.length} components (node ${nodeRuntime().version} included)`);
    return 0;
  }
  console.error("usage: sbom.js build --out <file> [--npm-sbom <file>] | node-runtime");
  return 2;
}

module.exports = { targetNodeMajor, pkgNodeVersion, nodeRuntime, nodeComponent, buildSbom };

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`sbom: ${e.message}`);
    process.exitCode = 1;
  }
}
