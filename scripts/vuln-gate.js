#!/usr/bin/env node
/**
 * EN 18031-1 GEC-1: the known-vulnerability gate of a station-cli build.
 *
 *   node scripts/vuln-gate.js --osv osv.json --sbom station-cli.cdx.json \
 *     [--vex security/vex.openvex.json] [--osv-config osv-scanner.toml] \
 *     [--kev known_exploited_vulnerabilities.json] [--node-index index.json] \
 *     [--today YYYY-MM-DD]
 *
 * Reads osv-scanner's JSON report of package-lock.json and decides, for every
 * finding, with the fleet scan policy. A finding FAILS the build only when all
 * of these hold:
 *   - it is in a shipped runtime component (listed in the release SBOM;
 *     devDependencies are reported, never shipped);
 *   - CVSS score >= 7.0, no known score at all (unscored findings count as
 *     high until scored), or the CVE is in CISA's Known Exploited
 *     Vulnerabilities catalogue;
 *   - a fixed version exists;
 *   - no valid VEX statement (OpenVEX, status not_affected or fixed, with a
 *     reason and an unexpired "review by YYYY-MM-DD" in status_notes) covers it.
 * Everything else is listed in the report. osv-scanner's own ignores
 * (osv-scanner.toml) must each carry a reason and an ignoreUntil date.
 *
 * The Node.js runtime pkg embeds is not in package-lock.json: with
 * --node-index (nodejs.org/dist/index.json) a security release of its major
 * newer than the embedded version is reported as a warning.
 *
 * Prints a Markdown report; exit 1 when the build must not ship, 2 on bad input.
 */
"use strict";

const fs = require("node:fs");

const SEVERITY_WORDS = { CRITICAL: 9.0, HIGH: 7.0, MODERATE: 5.0, MEDIUM: 5.0, LOW: 2.0 };
const GATE_SCORE = 7.0;

function npmKey(name, version) {
  return `${String(name).toLowerCase()}@${version}`;
}

/** name@version of every npm component in the SBOM (runtime only, by construction). */
function runtimeSet(sbom) {
  const set = new Set();
  for (const c of (sbom && sbom.components) || []) {
    if (c && typeof c.purl === "string" && c.purl.startsWith("pkg:npm/")) set.add(npmKey(c.name, c.version));
  }
  return set;
}

function scoreOf(group, vulns) {
  const n = Number.parseFloat(group && group.max_severity);
  if (Number.isFinite(n)) return n;
  let best = null;
  for (const v of vulns) {
    const word = String((v.database_specific && v.database_specific.severity) || "").toUpperCase();
    if (word in SEVERITY_WORDS) best = Math.max(best ?? 0, SEVERITY_WORDS[word]);
  }
  return best;
}

function hasFix(vulns, name) {
  return vulns.some((v) =>
    (v.affected || []).some(
      (a) =>
        (!a.package || !a.package.name || a.package.name.toLowerCase() === String(name).toLowerCase()) &&
        (a.ranges || []).some((r) => (r.events || []).some((e) => e && typeof e.fixed === "string" && e.fixed))
    )
  );
}

/** Purl forms a VEX product may use for an npm package. */
function purlsFor(name, version) {
  const enc = String(name).replace(/^@/, "%40");
  const raw = String(name);
  return new Set([`pkg:npm/${enc}@${version}`, `pkg:npm/${raw}@${version}`, `pkg:npm/${enc}`, `pkg:npm/${raw}`]);
}

/**
 * Valid exemptions from an OpenVEX document: vulnerability id -> statements.
 * Statements without a reason or with an expired/missing review date are
 * returned in `invalid` and exempt nothing.
 */
function vexIndex(vex, today) {
  const byId = new Map();
  const invalid = [];
  for (const st of (vex && vex.statements) || []) {
    const v = st.vulnerability || {};
    const ids = [v.name, v["@id"], ...(v.aliases || [])].filter(Boolean);
    const label = ids[0] || "(unnamed)";
    if (!["not_affected", "fixed"].includes(st.status)) continue;
    const notes = String(st.status_notes || "");
    const reviewRe = /review[ -]by:?\s*(\d{4}-\d{2}-\d{2})/i;
    const review = reviewRe.exec(notes);
    // The review date is bookkeeping, not a reason: status_notes counts as
    // one only for what is left once the "review by" part is removed.
    const notesReason = notes.replace(reviewRe, "").replace(/[\s.,;:()\-]+/g, " ").trim();
    const reason = String(st.justification || "").trim() || String(st.impact_statement || "").trim() || notesReason;
    if (!reason) {
      invalid.push(`${label}: no justification, impact_statement or status_notes`);
      continue;
    }
    if (!review) {
      invalid.push(`${label}: no "review by YYYY-MM-DD" in status_notes`);
      continue;
    }
    if (review[1] < today) {
      invalid.push(`${label}: review date ${review[1]} has passed`);
      continue;
    }
    const products = new Set((st.products || []).map((p) => (typeof p === "string" ? p : p && p["@id"])).filter(Boolean));
    for (const id of ids) {
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push(products);
    }
  }
  return { byId, invalid };
}

function vexCovers(index, ids, name, version) {
  const purls = purlsFor(name, version);
  return ids.some((id) => (index.byId.get(id) || []).some((products) => [...products].some((p) => purls.has(p))));
}

/** Minimal reader for osv-scanner.toml `[[IgnoredVulns]]` blocks. */
function parseIgnores(toml) {
  const out = [];
  let cur = null;
  for (const line of String(toml || "").split(/\r?\n/)) {
    const t = line.replace(/#.*$/, "").trim();
    if (!t) continue;
    if (/^\[\[\s*IgnoredVulns\s*\]\]$/.test(t)) {
      cur = {};
      out.push(cur);
    } else if (/^\[/.test(t)) {
      cur = null;
    } else if (cur) {
      const m = /^([A-Za-z]+)\s*=\s*(.+)$/.exec(t);
      if (m) cur[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
  return out;
}

function checkIgnores(ignores) {
  const problems = [];
  for (const ig of ignores) {
    if (!ig.id) problems.push("an [[IgnoredVulns]] entry has no id");
    else if (!ig.ignoreUntil) problems.push(`${ig.id}: ignore without ignoreUntil`);
    else if (!ig.reason) problems.push(`${ig.id}: ignore without reason`);
  }
  return problems;
}

function kevSet(kev) {
  return new Set(((kev && kev.vulnerabilities) || []).map((v) => v.cveID).filter(Boolean));
}

/** Node.js security releases of the embedded major newer than `version`. */
function nodeSecurityAfter(index, version) {
  const [maj, min, pat] = version.split(".").map(Number);
  const newer = (v) => {
    const [a, b, c] = v.replace(/^v/, "").split(".").map(Number);
    return a === maj && (b > min || (b === min && c > pat));
  };
  return (index || []).filter((r) => r && r.security === true && newer(String(r.version))).map((r) => r.version);
}

function evaluate({ osv, sbom, vex = null, kev = null, ignores = [], nodeIndex = null, today }) {
  const runtime = runtimeSet(sbom);
  const kevIds = kevSet(kev);
  const vexIdx = vexIndex(vex, today);
  const findings = [];
  for (const result of (osv && osv.results) || []) {
    for (const p of result.packages || []) {
      const pkg = p.package || {};
      if (pkg.ecosystem && pkg.ecosystem !== "npm") continue;
      const vulns = p.vulnerabilities || [];
      const groups = p.groups && p.groups.length ? p.groups : vulns.map((v) => ({ ids: [v.id], aliases: v.aliases || [] }));
      for (const g of groups) {
        const ids = [...new Set([...(g.ids || []), ...(g.aliases || [])])];
        const gv = vulns.filter((v) => ids.includes(v.id));
        for (const v of gv) for (const a of v.aliases || []) if (!ids.includes(a)) ids.push(a);
        const score = scoreOf(g, gv);
        const f = {
          id: (g.ids || [])[0] || ids[0],
          ids,
          package: pkg.name,
          version: pkg.version,
          runtime: runtime.has(npmKey(pkg.name, pkg.version)),
          score,
          kev: ids.some((i) => kevIds.has(i)),
          fix: hasFix(gv, pkg.name),
          vex: vexCovers(vexIdx, ids, pkg.name, pkg.version),
        };
        // An unscored finding (no CVSS, no severity word yet) is treated as
        // high: it blocks until it is scored, fixed or covered by VEX.
        f.blocking = f.runtime && (score === null || score >= GATE_SCORE || f.kev) && f.fix && !f.vex;
        findings.push(f);
      }
    }
  }
  const problems = [...checkIgnores(ignores)];
  const warnings = vexIdx.invalid.map((s) => `VEX statement ignored — ${s}`);
  if (!kev) warnings.push("CISA KEV catalogue not available: only the CVSS rule was applied");
  const node = ((sbom && sbom.components) || []).find((c) => c && c.name === "node" && c.type === "platform");
  if (!node) problems.push("the SBOM lists no Node.js runtime component");
  else if (nodeIndex) {
    const after = nodeSecurityAfter(nodeIndex, node.version);
    if (after.length) {
      warnings.push(
        `embedded Node.js ${node.version} has newer security releases (${after.join(", ")}): ` +
          `update @yao-pkg/pkg-fetch / pkg so the next build embeds a fixed runtime`
      );
    }
  }
  const blocking = findings.filter((f) => f.blocking);
  return { findings, blocking, problems, warnings, ok: blocking.length === 0 && problems.length === 0 };
}

function report(r) {
  const lines = ["## Known vulnerabilities (EN 18031-1 GEC-1)", ""];
  if (r.ok) lines.push(`No blocking finding (${r.findings.length} finding(s) in total).`);
  else lines.push(`**Release blocked**: ${r.blocking.length} blocking finding(s), ${r.problems.length} policy problem(s).`);
  lines.push("");
  for (const p of r.problems) lines.push(`- policy: ${p}`);
  for (const w of r.warnings) lines.push(`- warning: ${w}`);
  if (r.findings.length) {
    lines.push("", "| Blocking | Id | Package | Runtime | Score | KEV | Fix | VEX |", "|---|---|---|---|---|---|---|---|");
    for (const f of r.findings) {
      lines.push(
        `| ${f.blocking ? "YES" : "no"} | ${f.id} | ${f.package}@${f.version} | ${f.runtime ? "yes" : "dev"} | ` +
          `${f.score ?? "unknown"} | ${f.kev ? "yes" : "no"} | ${f.fix ? "yes" : "no"} | ${f.vex ? "yes" : "no"} |`
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

function arg(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

function readJsonOpt(file) {
  if (!file) return null;
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function main(argv) {
  const osvFile = arg(argv, "--osv");
  const sbomFile = arg(argv, "--sbom");
  if (!osvFile || !sbomFile) {
    console.error("usage: vuln-gate.js --osv <osv.json> --sbom <cdx.json> [--vex f] [--osv-config f] [--kev f] [--node-index f] [--today YYYY-MM-DD]");
    return 2;
  }
  // An empty or missing report means the scanner did not run: never a pass.
  const osvText = fs.existsSync(osvFile) ? fs.readFileSync(osvFile, "utf8").trim() : "";
  if (!osvText) {
    console.error(`vuln-gate: ${osvFile} is missing or empty — the scanner did not produce a report`);
    return 2;
  }
  const cfg = arg(argv, "--osv-config");
  const r = evaluate({
    osv: JSON.parse(osvText),
    sbom: JSON.parse(fs.readFileSync(sbomFile, "utf8")),
    vex: readJsonOpt(arg(argv, "--vex")),
    kev: readJsonOpt(arg(argv, "--kev")),
    ignores: cfg && fs.existsSync(cfg) ? parseIgnores(fs.readFileSync(cfg, "utf8")) : [],
    nodeIndex: readJsonOpt(arg(argv, "--node-index")),
    today: arg(argv, "--today") || new Date().toISOString().slice(0, 10),
  });
  process.stdout.write(report(r));
  return r.ok ? 0 : 1;
}

module.exports = { evaluate, report, parseIgnores, checkIgnores, vexIndex, nodeSecurityAfter, runtimeSet };

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`vuln-gate: ${e.message}`);
    process.exitCode = 2;
  }
}
