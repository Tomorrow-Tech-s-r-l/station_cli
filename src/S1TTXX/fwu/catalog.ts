import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";

import { httpGetJson, httpDownloadToFile, httpGetBuffer, HttpError, urlForDisplay } from "./http";
import {
  Version,
  parseVersion,
  compareVersions,
  formatVersion,
  versionStringFromTag,
  isAtLeast,
} from "./version";
import { Channel, ReleaseCandidate, TargetKind } from "./types";
import { Secret } from "../../config/secret";
import { FirmwareSourceConfig, mirrorListingUrl } from "../../config/schema";
import { ComponentId, classifyTag, compareSemVer, parseSemVer } from "../../compat/semver";
import { InstalledComponent, channelFloor, checkInstall, stationChannel } from "../../compat/compatibility";
import { CompatLoad } from "../../compat/source";
import { JsonlLog } from "../../utils/jsonl_log";
import {
  SIGNATURE_SUFFIX,
  SignatureError,
  TrustedKeys,
  assertSigned,
  loadTrustedKeys,
  unsignedAllowed,
} from "../../utils/release_signature";

/**
 * Resolves which firmware build each device class *should* be running, from
 * the GitHub Releases of the repository configured for it, and keeps the
 * downloaded images in a verified on-disk cache.
 *
 * Where firmware comes from is configuration (`firmware.sources`), never
 * source code: this binary is published and carries no deployment knowledge.
 *
 * A `github` source may name a `mirror`: a static, credential-free copy of
 * the release listing and assets. It is read first and the selection below
 * runs on it unchanged; GitHub with the token is the way back when the mirror
 * cannot be read. Nothing about trust changes: every image, whichever host
 * served it, must carry a signature made with the pinned release key.
 *
 * ## Which release may be installed
 * For a `github` source the answer comes from compatibility.json (see
 * src/compat): release tags are classified by their grammar (`vX.Y.Z`
 * production, `dev-vX.Y.Z` development), walked newest first in SemVer order,
 * and the first one the consumer rule accepts — tested, and compatible both
 * ways with this CLI and with the firmware installed on the station — wins.
 * No compatibility data means nothing is installed: the catalog fails closed.
 *
 * Releases published before the cutover (`enforced_from`, see
 * src/compat/compatibility.ts `isLegacy`) are LEGACY: missing evidence never
 * blocks them. For a pair nobody tested (`untestedLegacy`), the release keeps
 * the rule it shipped with — towards this CLI, its `metadata.json`
 * `min_cli_version` (absent meaning no floor); towards the board or the packs,
 * none, as before compatibility.json. A TESTED failure still blocks it.
 *
 * A `dir` source (bench and emulator builds that were never published, so
 * cannot be in compatibility.json) keeps the legacy rule: the release folder's
 * own `metadata.json` `min_cli_version`, absent meaning no floor.
 */

/** The compatibility.json component each device class runs. */
export const COMPONENT_OF: Record<TargetKind, ComponentId> = {
  interface: "S1TTXX",
  powerbank: "P1TT2C",
};

/** Skipped releases listed one by one in the warnings before the rest are summarised. */
const SKIP_DETAIL_LIMIT = 5;

/**
 * Built-in default for which asset is the application image, per device
 * class. These name the device families this CLI's protocol supports, not any
 * deployment, and a source can override them with `assetPattern`.
 */
const DEFAULT_ACCEPT: Record<TargetKind, string> = {
  interface: "^S1TTXX-firmware-[0-9][^/]*\\.bin$",
  powerbank: "^P1TT2C-firmware-[0-9][^/]*\\.bin$",
};

/**
 * Asset names ALWAYS refused, whatever the configuration says.
 *
 * Both firmware families also publish a `merged` image (bootloader + header +
 * app, linked at 0x08000000) for SWD bring-up of a blank MCU. Streamed through
 * the update path it would write bootloader bytes into the application slot:
 * the CRC check passes, the header is stamped, and the device jumps into
 * garbage — bricked until someone attaches a programmer. A source's
 * `rejectPattern` can add to this floor; nothing can remove it.
 *
 * Also never an OTA image: a serial-trace debug build (`trace`, bench only),
 * a software bill of materials (`sbom`, `.spdx…`, `.cdx…`, EN 18031-1 GEC-1)
 * or a detached signature (`.sig`), whatever a permissive `assetPattern`
 * would let through.
 */
const REJECT_FLOOR = /(merged|bootloader|trace|sbom|\.spdx(\.json)?$|\.cdx(\.json)?$|\.sig$)/i;

/**
 * The one application image of a release, from its asset names.
 *
 * Only names the rules accept are candidates. Of those, the canonical
 * `<component>-firmware-<version>.bin` for the release's own version wins
 * outright; otherwise a single remaining candidate is used. Several
 * candidates and no canonical name is AMBIGUOUS: the release is skipped
 * (never fatal) rather than flashing whichever happened to be listed first.
 */
export type ImagePick =
  | { kind: "image"; name: string }
  | { kind: "none" }
  | { kind: "ambiguous"; names: string[] };

export function pickImageAsset(
  names: ReadonlyArray<string | undefined | null>,
  rules: { accepts: (name: string) => boolean },
  component: string,
  version: Version | null
): ImagePick {
  const accepted = [...new Set(names.filter((n): n is string => !!n && rules.accepts(n)))];
  if (accepted.length === 0) return { kind: "none" };
  if (version) {
    const canonical = `${component}-firmware-${formatVersion(version)}.bin`.toLowerCase();
    const exact = accepted.filter((n) => n.toLowerCase() === canonical);
    if (exact.length === 1) return { kind: "image", name: exact[0] };
  }
  if (accepted.length === 1) return { kind: "image", name: accepted[0] };
  return { kind: "ambiguous", names: accepted.sort() };
}

function ambiguousLine(release: string, where: string, names: string[]): string {
  return (
    `Release ${release} of ${where} has several OTA images (${names.join(", ")}) and none is the ` +
    `canonical name — skipping it rather than guess.`
  );
}

/** Upper bound on an application image, as a sanity check before flashing. */
const MAX_IMAGE_BYTES = 256 * 1024;

/** Pages of 100 releases read per repository (500 releases). */
const MAX_RELEASE_PAGES = 5;

/** Ceilings on reading a mirror's listing: a dead mirror must not stall the run. */
const MIRROR_LIST_TIMEOUT_MS = 15_000;
const MIRROR_LIST_DEADLINE_MS = 60_000;

/** Wall-clock ceiling on one image download, on top of the socket idle timeout. */
const DOWNLOAD_DEADLINE_MS = 10 * 60 * 1000;

/** Upper bound on a detached signature download (a raw Ed25519 one is 64 B). */
const MAX_SIGNATURE_BYTES = 4 * 1024;

interface GitHubAsset {
  name?: string;
  url?: string;
  browser_download_url?: string;
  size?: number;
  digest?: string | null;
}

export interface GitHubRelease {
  tag_name?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: GitHubAsset[];
}

export interface CatalogOptions {
  channel: Channel;
  /** Configured source per device class. A missing entry means "not configured". */
  sources: Partial<Record<TargetKind, FirmwareSourceConfig>>;
  /** Credential with read access to private firmware repositories. */
  token: Secret | null;
  /** Version of this CLI, used to honour a `dir` release's `min_cli_version`. */
  cliVersion: Version;
  /**
   * compatibility.json as loaded for this run. Required for `github` sources:
   * absent, null or without a document, nothing is offered from GitHub.
   */
  compat?: CompatLoad | null;
  /**
   * What is installed — this CLI, the interface boards, the docked packs —
   * for the consumer rule. Pack images need the board versions in here.
   */
  installed?: InstalledComponent[];
  /** Where downloaded images live between runs. */
  cacheDir: string;
  /** Images kept per device class after a download; older ones are pruned. */
  cacheKeepPerKind: number;
  /** Collected non-fatal problems, appended in place. */
  warnings: string[];
  /**
   * Reads a GitHub release's legacy CLI floor (`metadata.json`
   * `min_cli_version`, null when it declares none), for a legacy release
   * never tested with this CLI. Defaults to downloading that asset; tests
   * inject it.
   */
  legacyMinCli?: (release: GitHubRelease, repo: string, opts: CatalogOptions) => Promise<Version | null>;
  /** Reads a release listing. Defaults to `httpGetJson`; tests inject it. */
  listReleases?: typeof httpGetJson;
  /**
   * Release listings already fetched this run, by repository. A run that
   * resolves the same class twice (the pack release, against the boards as
   * they are and as this run leaves them) lists its releases once.
   */
  releaseCache?: Map<string, GitHubRelease[]>;
  /**
   * Configured release-signing public key file (`firmware.releaseSigningKey`).
   * The key packed into the executable is always trusted as well.
   */
  releaseSigningKey?: string | null;
  /** Keys already loaded for this run; loaded from `releaseSigningKey` when absent. */
  trustedKeys?: TrustedKeys;
  /** Where a refused image is logged. */
  log?: JsonlLog;
  /** Environment read for the dev-only unsigned override. Default process.env. */
  env?: NodeJS.ProcessEnv;
}

/** The trusted release-signing keys for a catalog run, loaded once. */
export function trustedKeysFor(opts: CatalogOptions): TrustedKeys {
  if (!opts.trustedKeys) opts.trustedKeys = loadTrustedKeys(opts.releaseSigningKey ?? null);
  return opts.trustedKeys;
}

/**
 * True when an image of this candidate may go unsigned: only a `dir` source
 * (an unpublished bench build) that has no `.sig` next to it, and only with
 * the dev-only override set. Never a GitHub release.
 */
export function unsignedPermitted(candidate: ReleaseCandidate, opts: CatalogOptions): boolean {
  return (
    candidate.assetUrl.startsWith("file://") &&
    !candidate.signatureUrl &&
    unsignedAllowed(opts.env ?? process.env)
  );
}

/** The accept/reject pair actually applied for a source. */
export function assetRules(kind: TargetKind, source: FirmwareSourceConfig | undefined) {
  const accept = new RegExp(source?.assetPattern ?? DEFAULT_ACCEPT[kind], "i");
  const extraReject = source?.rejectPattern ? new RegExp(source.rejectPattern, "i") : null;
  return {
    accepts: (name: string) =>
      accept.test(name) && !REJECT_FLOOR.test(name) && !(extraReject?.test(name) ?? false),
    describe: source?.assetPattern ?? DEFAULT_ACCEPT[kind],
  };
}

/**
 * Why `listing` cannot be used as a mirror's release listing, or null when it
 * can. The mirror is a file somebody generates, so its shape is checked before
 * the selection reads it: a non-empty array of objects, each with a string
 * `tag_name` and, when present, an `assets` array of objects with a string
 * `name`. An empty listing counts as unusable too — a firmware repository
 * always has releases, so "none" means the copy is broken, and saying so lets
 * the run fall back to GitHub instead of silently offering nothing.
 */
export function releaseListingProblem(listing: unknown): string | null {
  if (!Array.isArray(listing)) return "expected a JSON array";
  if (listing.length === 0) return "the listing is empty";
  const isObj = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  const optionalString = (v: unknown) => v === undefined || v === null || typeof v === "string";
  for (let i = 0; i < listing.length; i++) {
    const entry: unknown = listing[i];
    if (!isObj(entry)) return `entry ${i} is not an object`;
    if (typeof entry.tag_name !== "string" || !entry.tag_name.trim()) {
      return `entry ${i} has no tag_name string`;
    }
    if (entry.assets === undefined || entry.assets === null) continue;
    if (!Array.isArray(entry.assets)) return `assets of entry ${i} is not an array`;
    for (const asset of entry.assets as unknown[]) {
      if (!isObj(asset) || typeof asset.name !== "string") {
        return `an asset of entry ${i} has no name string`;
      }
      if (!optionalString(asset.browser_download_url) || !optionalString(asset.url)) {
        return `an asset of entry ${i} has a download URL that is not a string`;
      }
    }
  }
  return null;
}

/**
 * Returns the newest release for `kind` that is eligible on the channel and
 * compatible with this CLI, or null when there is nothing to offer (including
 * when no source is configured — the planner reports that as NO_SOURCE).
 */
export async function resolveCandidate(
  kind: TargetKind,
  opts: CatalogOptions
): Promise<ReleaseCandidate | null> {
  const source = opts.sources[kind];
  if (!source) return null;
  if (source.provider === "dir") return resolveLocalCandidate(kind, source, opts);

  const repo = source.repo ?? "";
  const cached = opts.releaseCache?.get(repo.toLowerCase());
  if (cached) return selectGithubCandidate(kind, source, cached, opts);

  const getJson = opts.listReleases ?? httpGetJson;

  // The mirror first, when one is configured: a static copy of the listing
  // that needs no credential and has no request quota.
  const mirrorUrl = mirrorListingUrl(source);
  if (mirrorUrl) {
    let mirrored: GitHubRelease[] | null = null;
    try {
      // No credential is handed to the HTTP layer for a mirror request, on
      // top of that layer's own rule of sending one to GitHub hosts only.
      const listing = await getJson<unknown>(mirrorUrl, {
        token: null,
        accept: "application/json",
        timeoutMs: MIRROR_LIST_TIMEOUT_MS,
        deadlineMs: MIRROR_LIST_DEADLINE_MS,
      });
      const problem = releaseListingProblem(listing);
      if (problem) throw new Error(`not a release listing (${problem})`);
      mirrored = listing as GitHubRelease[];
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      if (!opts.token) {
        opts.warnings.push(
          `Cannot list ${repo} releases from the mirror ${urlForDisplay(mirrorUrl)}: ${why} — no GitHub credential is ` +
            `configured to fall back on, so no ${kind} firmware is offered this run.`
        );
        return null;
      }
      opts.warnings.push(
        `Cannot list ${repo} releases from the mirror ${urlForDisplay(mirrorUrl)}: ${why} — falling back to GitHub.`
      );
    }
    // Outside the try: only a listing that could not be read or is not one
    // sends the run to GitHub, never a failure of the selection itself.
    if (mirrored) {
      opts.releaseCache?.set(repo.toLowerCase(), mirrored);
      return selectGithubCandidate(kind, source, mirrored, opts);
    }
  }

  // Every page, not only the first: the listing is ordered by creation date,
  // not by version, so a patch release of an older line can sit on page 2.
  let releases: GitHubRelease[] = [];
  try {
    for (let page = 1; page <= MAX_RELEASE_PAGES; page++) {
      const url = `https://api.github.com/repos/${repo}/releases?per_page=100&page=${page}`;
      const batch = await getJson<GitHubRelease[]>(url, { token: opts.token });
      if (!Array.isArray(batch)) {
        releases = batch as unknown as GitHubRelease[];
        break;
      }
      releases = releases.concat(batch);
      if (batch.length < 100) break;
    }
  } catch (e) {
    const hint =
      e instanceof HttpError && e.rateLimited
        ? " (GitHub is throttling this address or credential; the next run tries again)"
        : e instanceof HttpError && (e.statusCode === 401 || e.statusCode === 404)
          ? " (private repository? check credentials.github.token)"
          : "";
    opts.warnings.push(
      `Cannot list releases for ${repo}: ${e instanceof Error ? e.message : String(e)}${hint}`
    );
    return null;
  }

  if (!Array.isArray(releases)) {
    opts.warnings.push(`Unexpected releases payload for ${repo}`);
    return null;
  }
  opts.releaseCache?.set(repo.toLowerCase(), releases);

  return selectGithubCandidate(kind, source, releases, opts);
}

/**
 * Picks the release to offer from a GitHub releases listing. Pure apart from
 * appending to `opts.warnings` and reading a legacy release's metadata.json
 * (`opts.legacyMinCli`), so the selection is tested from fixtures.
 */
export async function selectGithubCandidate(
  kind: TargetKind,
  source: FirmwareSourceConfig,
  releases: GitHubRelease[],
  opts: CatalogOptions
): Promise<ReleaseCandidate | null> {
  const repo = source.repo ?? "";
  const component = COMPONENT_OF[kind];
  const doc = opts.compat?.doc ?? null;
  if (!doc) {
    opts.warnings.push(
      `no compatibility data, so no ${kind} firmware is offered from ${repo} ` +
        `(fail closed: station-cli installs only releases compatibility.json lists as compatible)`
    );
    return null;
  }
  const listed = doc.components[component]?.repo;
  if (listed && listed.toLowerCase() !== repo.toLowerCase()) {
    opts.warnings.push(
      `compatibility.json describes ${component} releases of ${listed}, but firmware.sources.${kind} ` +
        `reads ${repo} — no ${kind} firmware is offered`
    );
    return null;
  }

  const installed = opts.installed ?? [];
  if (kind === "powerbank" && !installed.some((i) => i.component === COMPONENT_OF.interface)) {
    opts.warnings.push(
      "no interface board firmware version could be read, and a powerbank image is only offered " +
        "when every board it may be docked in is compatible with it — no powerbank firmware is offered"
    );
    return null;
  }

  // The floors of this station's channel: a stable station installs only
  // production releases, so a failing dev release of another component does
  // not hold it back; a beta one may install either, and uses both.
  const channel = stationChannel(opts.channel);
  const rules = assetRules(kind, source);
  const eligible = releases
    .filter((r) => r && r.draft !== true)
    .map((r) => ({ release: r, classified: classifyTag(component, r.tag_name ?? "") }))
    .filter(
      (e): e is { release: GitHubRelease; classified: NonNullable<ReturnType<typeof classifyTag>> } =>
        e.classified !== null
    )
    // The channel is read from the tag, never from GitHub's prerelease flag.
    .filter((e) => (opts.channel === "stable" ? e.classified.channel === "production" : true))
    // Newest first in SemVer order (dev-v3.2.0 < v3.2.0), so the first
    // installable hit is the best one.
    .sort((a, b) => compareSemVer(b.classified.version, a.classified.version));

  const skipped: string[] = [];
  const flushSkipped = () => {
    for (const line of skipped.slice(0, SKIP_DETAIL_LIMIT)) opts.warnings.push(line);
    if (skipped.length > SKIP_DETAIL_LIMIT) {
      opts.warnings.push(
        `… and ${skipped.length - SKIP_DETAIL_LIMIT} older ${component} release(s) of ${repo} skipped for the same reasons`
      );
    }
  };

  // The newest eligible release passed over for having no signature, named
  // in the "nothing signed" line below.
  let newestUnsigned: string | null = null;
  for (const entry of eligible) {
    const tag = entry.classified.tag;
    const assets = entry.release.assets ?? [];
    const cv = entry.classified.version;
    const pick = pickImageAsset(
      assets.map((a) => a.name),
      rules,
      component,
      [cv.major, cv.minor, cv.patch]
    );
    if (pick.kind === "ambiguous") {
      skipped.push(ambiguousLine(tag, repo, pick.names));
      continue;
    }
    const asset = pick.kind === "image" ? assets.find((a) => a.name === pick.name) : undefined;
    if (!asset || !asset.name) {
      skipped.push(`Release ${tag} of ${repo} has no asset matching ${rules.describe} — skipping.`);
      continue;
    }
    const verdict = checkInstall(doc, component, tag, installed, { channel });
    if (!verdict.installable) {
      skipped.push(`Release ${tag} of ${repo} is not installable here: ${verdict.reasons.join("; ")} — skipping.`);
      continue;
    }
    // Prefer the API asset URL: it works for private repositories with a
    // token, whereas browser_download_url needs the release to be public.
    const assetUrl = asset.url ?? asset.browser_download_url;
    if (!assetUrl) {
      skipped.push(`Asset ${asset.name} of ${tag} has no download URL — skipping.`);
      continue;
    }
    // A legacy release never tested with this CLI: its own metadata.json
    // floor decides, as it did before compatibility.json.
    let minCliVersion: Version | null;
    if (verdict.untestedLegacy.includes("station_cli")) {
      minCliVersion = await (opts.legacyMinCli ?? readMinCliVersion)(entry.release, repo, opts);
      if (minCliVersion && !isAtLeast(opts.cliVersion, minCliVersion)) {
        skipped.push(
          `Release ${tag} of ${repo} (legacy, never tested with this station-cli) needs station-cli >= ` +
            `${formatVersion(minCliVersion)} per its metadata.json, running ${formatVersion(opts.cliVersion)} — skipping.`
        );
        continue;
      }
    } else {
      const cliFloor = parseSemVer(
        channelFloor(doc.components[component]?.releases[tag]?.requires.station_cli, channel)?.min ?? null
      );
      minCliVersion = cliFloor ? [cliFloor.major, cliFloor.minor, cliFloor.patch] : null;
    }
    // The detached signature published with the image. A release without
    // one is never installable, so it is SKIPPED like any other ineligible
    // release (update-compatibility contract I6): the newest SIGNED eligible
    // release is offered instead, and the unsigned one is named in a warning.
    // When no eligible release is signed nothing is offered: every device
    // keeps the firmware it runs (NO_RELEASE) and the run succeeds. An older
    // signed release is never flashed over a newer installed build — the
    // planner skips that device as NEWER_THAN_RELEASE.
    const sigAsset = (entry.release.assets ?? []).find((a) => a.name === `${asset.name}${SIGNATURE_SUFFIX}`);
    const signatureUrl = sigAsset?.url ?? sigAsset?.browser_download_url ?? null;
    const v = entry.classified.version;
    const candidate: ReleaseCandidate = {
      kind,
      tag,
      version: [v.major, v.minor, v.patch],
      prerelease: entry.classified.channel === "development",
      assetName: asset.name,
      assetUrl,
      assetSizeBytes: asset.size ?? 0,
      minCliVersion,
      digest: asset.digest ?? null,
      signatureUrl,
      compat: {
        sequence: doc.sequence,
        origin: opts.compat?.origin ?? "none",
        requires: doc.components[component]?.releases[tag]?.requires ?? {},
        legacy: verdict.legacy,
        untestedLegacy: verdict.untestedLegacy,
      },
    };
    if (!signatureUrl) {
      opts.warnings.push(
        `Release ${tag} of ${repo} publishes no ${asset.name}${SIGNATURE_SUFFIX} — not installable ` +
          `(SUM-2: unsigned firmware is never flashed); looking for an older signed release.`
      );
      if (!newestUnsigned) newestUnsigned = tag;
      continue;
    }
    flushSkipped();
    for (const note of verdict.notes) opts.warnings.push(`compatibility: ${note}`);
    return candidate;
  }

  flushSkipped();
  if (newestUnsigned) opts.warnings.push(noSignedReleaseLine(component, repo, newestUnsigned));
  return null;
}

/**
 * The one line a run logs when every eligible release lacks a signature:
 * nothing is offered, so the devices keep what they run and the run succeeds.
 */
function noSignedReleaseLine(component: string, where: string, newestUnsigned: string): string {
  return (
    `No eligible ${component} release of ${where} is signed (newest unsigned: ${newestUnsigned}) — ` +
    `keeping the firmware the devices run now; they update once a release publishes its ${SIGNATURE_SUFFIX}.`
  );
}

/**
 * The `dir` provider: a local folder laid out like a set of releases, so a
 * firmware build can go through the exact production path — channel filter,
 * CLI floor from `metadata.json`, version gates, cache, flash, read-back —
 * on the emulator or a bench station before it is published.
 *
 * Accepted layouts, mixable:
 *   <path>/<tag>/<asset>.bin [+ metadata.json] [+ PRERELEASE]
 *   <path>/<asset>.bin                         (tag `v<version from name>`)
 */
async function resolveLocalCandidate(
  kind: TargetKind,
  source: FirmwareSourceConfig,
  opts: CatalogOptions
): Promise<ReleaseCandidate | null> {
  const root = source.path ?? "";
  const rules = assetRules(kind, source);
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(root, { withFileTypes: true });
  } catch (e) {
    opts.warnings.push(
      `Cannot read firmware folder ${root}: ${e instanceof Error ? e.message : String(e)}`
    );
    return null;
  }

  interface LocalRelease {
    tag: string;
    version: Version;
    prerelease: boolean;
    dir: string;
    asset: string;
  }
  const component = COMPONENT_OF[kind];
  const found: LocalRelease[] = [];
  // Flat files grouped by the version in their name: two images of one
  // version are as ambiguous as two in one release folder.
  const flat = new Map<string, { version: Version; names: string[] }>();
  for (const e of entries) {
    if (e.isDirectory()) {
      const dir = path.join(root, e.name);
      const files = await fs.promises.readdir(dir).catch(() => [] as string[]);
      const version = parseVersion(versionStringFromTag(e.name));
      if (!version) continue;
      const pick = pickImageAsset(files, rules, component, version);
      if (pick.kind === "ambiguous") {
        opts.warnings.push(ambiguousLine(e.name, root, pick.names));
        continue;
      }
      if (pick.kind === "none") {
        opts.warnings.push(`Release ${e.name} in ${root} has no asset matching ${rules.describe} — skipping.`);
        continue;
      }
      found.push({
        tag: e.name,
        version,
        prerelease: e.name.startsWith("dev-") || files.includes("PRERELEASE"),
        dir,
        asset: pick.name,
      });
    } else if (e.isFile() && rules.accepts(e.name)) {
      const m = /(\d+\.\d+(?:\.\d+)?)/.exec(e.name);
      const version = m ? parseVersion(m[1]) : null;
      if (!version) continue;
      const key = formatVersion(version);
      const group = flat.get(key) ?? { version, names: [] };
      group.names.push(e.name);
      flat.set(key, group);
    }
  }
  for (const [key, group] of flat) {
    const tag = `v${key}`;
    const pick = pickImageAsset(group.names, rules, component, group.version);
    if (pick.kind === "ambiguous") {
      opts.warnings.push(ambiguousLine(tag, root, pick.names));
      continue;
    }
    if (pick.kind === "none") continue;
    found.push({ tag, version: group.version, prerelease: false, dir: root, asset: pick.name });
  }

  const eligible = found
    .filter((r) => (opts.channel === "stable" ? !r.prerelease : true))
    .sort((a, b) => compareVersions(b.version, a.version));

  // As for a GitHub source: a release without its .sig is skipped for the
  // newest signed one, unless the dev-only override lets unsigned bench
  // builds through (then the newest wins, as before signing, and is logged).
  const allowUnsigned = unsignedAllowed(opts.env ?? process.env);
  let newestUnsigned: string | null = null;
  for (const r of eligible) {
    const minCliVersion = await readLocalMinCliVersion(r.dir, r.tag, opts);
    if (minCliVersion && !isAtLeast(opts.cliVersion, minCliVersion)) {
      opts.warnings.push(
        `Release ${r.tag} in ${root} needs station-cli >= ${formatVersion(minCliVersion)}, ` +
          `running ${formatVersion(opts.cliVersion)} — skipping.`
      );
      continue;
    }
    const file = path.join(r.dir, r.asset);
    const stat = await fs.promises.stat(file);
    const sigFile = `${file}${SIGNATURE_SUFFIX}`;
    const hasSig = await fs.promises
      .stat(sigFile)
      .then((st) => st.isFile())
      .catch(() => false);
    if (!hasSig && !allowUnsigned) {
      opts.warnings.push(
        `Release ${r.tag} in ${root} has no ${r.asset}${SIGNATURE_SUFFIX} — not installable ` +
          `(SUM-2: unsigned firmware is never flashed); looking for an older signed release.`
      );
      if (!newestUnsigned) newestUnsigned = r.tag;
      continue;
    }
    return {
      kind,
      tag: r.tag,
      version: r.version,
      prerelease: r.prerelease,
      assetName: r.asset,
      assetUrl: `file://${file}`,
      assetSizeBytes: stat.size,
      minCliVersion,
      digest: null,
      signatureUrl: hasSig ? `file://${sigFile}` : null,
    };
  }
  if (newestUnsigned) opts.warnings.push(noSignedReleaseLine(COMPONENT_OF[kind], root, newestUnsigned));
  return null;
}

async function readLocalMinCliVersion(
  dir: string,
  tag: string,
  opts: CatalogOptions
): Promise<Version | null> {
  const file = path.join(dir, "metadata.json");
  let body: string;
  try {
    body = await fs.promises.readFile(file, "utf8");
  } catch {
    return null;
  }
  try {
    const raw = (JSON.parse(body) as Record<string, unknown>).min_cli_version;
    if (typeof raw !== "string") return null;
    const parsed = parseVersion(raw);
    if (!parsed) {
      opts.warnings.push(`metadata.json of ${tag} has unparseable min_cli_version "${raw}" — ignoring.`);
    }
    return parsed;
  } catch (e) {
    opts.warnings.push(
      `Cannot read metadata.json of ${tag}: ${e instanceof Error ? e.message : String(e)} — assuming no CLI floor.`
    );
    return null;
  }
}

/**
 * Reads `min_cli_version` from a GitHub release's `metadata.json` asset: the
 * legacy CLI floor, still published (computed, and never raised without a
 * tested failure) for CLIs that predate compatibility.json. Absent asset or
 * field means "no declared floor"; an unreadable one is warned about and
 * treated the same, as the catalog always did.
 */
async function readMinCliVersion(
  release: GitHubRelease,
  repo: string,
  opts: CatalogOptions
): Promise<Version | null> {
  const asset = (release.assets ?? []).find((a) => a.name === "metadata.json");
  const url = asset?.url ?? asset?.browser_download_url;
  if (!url) return null;
  try {
    const body = await httpGetBuffer(url, {
      token: opts.token,
      accept: "application/octet-stream",
      timeoutMs: 15_000,
    });
    const raw = (JSON.parse(body.toString("utf8")) as Record<string, unknown>).min_cli_version;
    if (typeof raw !== "string") return null;
    const parsed = parseVersion(raw);
    if (!parsed) {
      opts.warnings.push(
        `metadata.json of ${release.tag_name} (${repo}) has unparseable min_cli_version "${raw}" — ignoring.`
      );
    }
    return parsed;
  } catch (e) {
    opts.warnings.push(
      `Cannot read metadata.json of ${release.tag_name} (${repo}): ` +
        `${e instanceof Error ? e.message : String(e)} — assuming no CLI floor.`
    );
    return null;
  }
}

/** Cache file name for a candidate. The kind prefix scopes pruning. */
function cacheFileName(c: ReleaseCandidate): string {
  return `${c.kind}-${c.tag}-${c.assetName}`;
}

/**
 * Ensures the candidate's image is in the cache and returns its path.
 *
 * A cached file is reused only when its size — and digest, when GitHub
 * reports one — matches, AND its detached signature (cached next to it as
 * `<image>.sig`) verifies against the pinned release-signing key. Anything
 * else is re-downloaded: a stale or truncated image that passed the
 * bootloader's CRC by coincidence is exactly the failure mode that bricks a
 * board, and an image nobody can prove the publisher made is never flashed.
 * After a successful fetch, older images of the same device class are pruned.
 *
 * Throws SignatureError (logged) when the image is not authentic; nothing of
 * it stays in the cache.
 */
export async function ensureImage(
  candidate: ReleaseCandidate,
  opts: CatalogOptions
): Promise<string> {
  await fs.promises.mkdir(opts.cacheDir, { recursive: true });
  const cachePath = path.join(opts.cacheDir, cacheFileName(candidate));
  const sigPath = `${cachePath}${SIGNATURE_SUFFIX}`;
  const digest = candidate.digest;
  const label = `${candidate.assetName} (${candidate.tag})`;
  const unsigned = unsignedPermitted(candidate, opts);

  if (await imageIsIntact(cachePath, candidate.assetSizeBytes, digest)) {
    if (unsigned || (await cachedSignatureVerifies(cachePath, sigPath, opts, label))) {
      if (unsigned) noteUnsigned(candidate, opts);
      await pruneCache(opts.cacheDir, candidate.kind, opts.cacheKeepPerKind, cachePath);
      return cachePath;
    }
  }

  await fs.promises.rm(cachePath, { force: true });
  await fs.promises.rm(sigPath, { force: true });

  // Logs a refused image and leaves nothing of it in the cache.
  const refuseSignature = async (e: unknown): Promise<never> => {
    await fs.promises.rm(cachePath, { force: true });
    await fs.promises.rm(sigPath, { force: true });
    const err = e instanceof SignatureError ? e : new SignatureError(`${label}: ${(e as Error).message}`);
    opts.log?.error("firmware image refused: signature verification failed", {
      asset: candidate.assetName,
      tag: candidate.tag,
      kind: candidate.kind,
      error: err.message,
    });
    throw err;
  };

  // The signature first: it is 64 bytes, the image may be megabytes. A
  // release that publishes none (or whose .sig cannot be fetched) is refused
  // before the image is downloaded, so a station on metered LTE does not pull
  // a full image on every run only to throw it away.
  if (!unsigned) {
    try {
      await fetchSignature(candidate, sigPath, opts, label);
    } catch (e) {
      await refuseSignature(e);
    }
  }

  let written: number;
  if (candidate.assetUrl.startsWith("file://")) {
    // `dir` provider: copied through a .part file like a download, so a
    // half-copied image can never be mistaken for a cached one.
    const part = `${cachePath}.part`;
    await fs.promises.copyFile(candidate.assetUrl.slice("file://".length), part);
    await fs.promises.rename(part, cachePath);
    written = (await fs.promises.stat(cachePath)).size;
  } else {
    written = await httpDownloadToFile(candidate.assetUrl, cachePath, {
      token: opts.token,
      accept: "application/octet-stream",
      timeoutMs: 120_000,
      deadlineMs: DOWNLOAD_DEADLINE_MS,
    });
  }

  const refuse = async (why: string): Promise<never> => {
    await fs.promises.rm(cachePath, { force: true });
    await fs.promises.rm(sigPath, { force: true });
    throw new Error(why);
  };
  if (candidate.assetSizeBytes > 0 && written !== candidate.assetSizeBytes) {
    await refuse(
      `Downloaded ${candidate.assetName} is ${written} B but GitHub reported ` +
        `${candidate.assetSizeBytes} B — refusing to flash a partial image.`
    );
  }
  if (written === 0) {
    await refuse(`Downloaded ${candidate.assetName} is empty — refusing to flash.`);
  }
  if (written > MAX_IMAGE_BYTES) {
    await refuse(
      `Downloaded ${candidate.assetName} is ${written} B, above the ${MAX_IMAGE_BYTES} B ` +
        `sanity limit — refusing to flash (wrong asset?).`
    );
  }
  if (digest && !(await digestMatches(cachePath, digest))) {
    await refuse(
      `Downloaded ${candidate.assetName} does not match the digest GitHub reported — refusing to flash.`
    );
  }

  if (unsigned) {
    noteUnsigned(candidate, opts);
  } else {
    try {
      assertSigned(await fs.promises.readFile(cachePath), sigPath, trustedKeysFor(opts), label);
    } catch (e) {
      await refuseSignature(e);
    }
  }

  await pruneCache(opts.cacheDir, candidate.kind, opts.cacheKeepPerKind, cachePath);
  return cachePath;
}

/** Downloads (or copies) the candidate's detached signature to `sigPath`. */
async function fetchSignature(
  candidate: ReleaseCandidate,
  sigPath: string,
  opts: CatalogOptions,
  label: string
): Promise<void> {
  const url = candidate.signatureUrl;
  if (!url) {
    throw new SignatureError(
      `${label}: release publishes no ${candidate.assetName}${SIGNATURE_SUFFIX} — refusing to flash an unsigned image (fail closed)`
    );
  }
  let body: Buffer;
  try {
    if (url.startsWith("file://")) {
      body = await fs.promises.readFile(url.slice("file://".length));
    } else {
      body = await httpGetBuffer(url, {
        token: opts.token,
        accept: "application/octet-stream",
        timeoutMs: 30_000,
      });
    }
  } catch (e) {
    throw new SignatureError(
      `${label}: cannot download its signature: ${e instanceof Error ? e.message : String(e)} — refusing to flash`
    );
  }
  if (body.length > MAX_SIGNATURE_BYTES) {
    throw new SignatureError(`${label}: signature is ${body.length} B — not a signature, refusing to flash`);
  }
  await fs.promises.writeFile(sigPath, body);
}

/** True when a cached image's cached signature verifies (it is then reused). */
async function cachedSignatureVerifies(
  cachePath: string,
  sigPath: string,
  opts: CatalogOptions,
  label: string
): Promise<boolean> {
  try {
    assertSigned(await fs.promises.readFile(cachePath), sigPath, trustedKeysFor(opts), label);
    return true;
  } catch (e) {
    opts.warnings.push(
      `cached ${label} not reused: ${e instanceof Error ? e.message : String(e)} — fetching it again`
    );
    return false;
  }
}

/** Logs every use of the dev-only unsigned override. */
function noteUnsigned(candidate: ReleaseCandidate, opts: CatalogOptions): void {
  const msg =
    `${candidate.assetName} (${candidate.tag}) from a local dir source is used WITHOUT signature ` +
    `verification (dev-only override STATION_CLI_ALLOW_UNSIGNED_FIRMWARE)`;
  opts.warnings.push(msg);
  opts.log?.warn("unsigned firmware image allowed by dev-only override", {
    asset: candidate.assetName,
    tag: candidate.tag,
    kind: candidate.kind,
  });
}

/**
 * Keeps `keep` images of one device class — always including `protect`, the
 * image just resolved, whatever its age — and deletes the rest, oldest first.
 *
 * The in-use image is not necessarily the newest: a cached image is reused
 * without touching its mtime, and a rollback resolves an older release. It is
 * counted inside the budget rather than on top of it, so the cache never holds
 * more than `keep` images per class. Best-effort: a failure to prune never
 * fails the run, it only costs disk.
 */
export async function pruneCache(
  cacheDir: string,
  kind: TargetKind,
  keep: number,
  protect: string
): Promise<string[]> {
  const removed: string[] = [];
  try {
    const entries = await fs.promises.readdir(cacheDir);
    const mine = entries.filter(
      (n) => n.startsWith(`${kind}-`) && !n.endsWith(".part") && !n.endsWith(SIGNATURE_SUFFIX)
    );
    const withTimes = await Promise.all(
      mine.map(async (n) => {
        const p = path.join(cacheDir, n);
        return { p, mtime: (await fs.promises.stat(p)).mtimeMs };
      })
    );
    const protectedPath = path.resolve(protect);
    const others = withTimes
      .filter((e) => path.resolve(e.p) !== protectedPath)
      .sort((a, b) => b.mtime - a.mtime);
    // One slot of the budget is always the protected image.
    for (const e of others.slice(Math.max(0, Math.max(1, keep) - 1))) {
      await fs.promises.rm(e.p, { force: true });
      await fs.promises.rm(`${e.p}${SIGNATURE_SUFFIX}`, { force: true });
      removed.push(e.p);
    }
  } catch {
    // best-effort by design
  }
  return removed;
}

async function imageIsIntact(
  filePath: string,
  expectedSize: number,
  digest: string | null
): Promise<boolean> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(filePath);
  } catch {
    return false;
  }
  if (!stat.isFile() || stat.size === 0) return false;
  if (expectedSize > 0 && stat.size !== expectedSize) return false;
  if (digest) return digestMatches(filePath, digest);
  return true;
}

/** Verifies a `sha256:<hex>` digest as returned by the GitHub Releases API. */
async function digestMatches(filePath: string, digest: string): Promise<boolean> {
  const [algo, expected] = digest.split(":");
  if (!algo || !expected) return true; // unknown format — do not block on it
  let hash: crypto.Hash;
  try {
    hash = crypto.createHash(algo);
  } catch {
    return true; // unsupported algorithm — do not block on it
  }
  const actual = hash.update(await fs.promises.readFile(filePath)).digest("hex");
  return actual.toLowerCase() === expected.toLowerCase();
}
