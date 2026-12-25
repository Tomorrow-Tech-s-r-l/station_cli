import * as os from "node:os";
import * as path from "node:path";

import { Secret } from "./secret";

/**
 * The station-cli configuration document.
 *
 * One JSON shape, assembled from several layers (see `loader.ts`). This file is
 * the single definition of what the document may contain: the TypeScript
 * types, the defaults, the validator and the published JSON Schema all live
 * here, side by side, so they cannot drift apart unnoticed — and a test checks
 * the schema and the validator agree.
 *
 * ## What belongs here, and what must never
 * The binary is published. Its built-in defaults therefore contain no
 * deployment knowledge: no hosts, no credentials, no firmware sources.
 * Everything specific to a deployment — where firmware comes from, where state
 * lives, the token that reads private releases — arrives from outside at run
 * time. The one name built in is where compatibility.json is published
 * (`compat`): it is part of the product's release contract, like the firmware
 * family names in `catalog.ts`, and is overridable like everything else.
 */

export const CONFIG_VERSION = 1;

export type Channel = "stable" | "beta";
export type FirmwareKind = "interface" | "powerbank";

/**
 * Where one device class's firmware images come from.
 *
 * - `github`: the Releases of `repo` (the production path).
 * - `dir`: a local folder laid out like a set of releases — one sub-folder per
 *   tag (`v3.2.0/`, `dev-v3.3.0/` …) holding the assets, or the `.bin` files
 *   directly (version read from the file name). For bench and emulator tests
 *   of a firmware build before it is published; a `dev-` tag or a `PRERELEASE`
 *   marker file makes a release beta-only, exactly like a GitHub pre-release.
 *
 * A `github` source may also name a `mirror`: a static HTTPS copy of the same
 * releases that needs no credential. It is read first; GitHub (with the token)
 * stays the way back. The images it serves are signature-checked like any
 * other, so a mirror can withhold a release but cannot forge one.
 */
export interface FirmwareSourceConfig {
  provider: "github" | "dir";
  /** `owner/name` of the repository whose Releases carry the images (`github`). */
  repo?: string;
  /** Absolute path of the release folder (`dir`). */
  path?: string;
  /**
   * HTTPS base URL of a release mirror (`github`). `<mirror>/releases.json`
   * is a release listing in the GitHub shape (`tag_name`, `draft`,
   * `prerelease`, `assets[].name/size/browser_download_url`). No credential
   * is ever sent to it.
   */
  mirror?: string;
  /** Regex (source text, case-insensitive) an asset name must match. Defaults per device class. */
  assetPattern?: string;
  /**
   * Extra regex of asset names to refuse. ADDS to the built-in floor, which
   * always rejects `merged` and `bootloader` images — config can tighten that
   * rule but never loosen it, because a merged image streamed through the
   * update path bricks the device.
   */
  rejectPattern?: string;
}

export interface FirmwareConfig {
  channel: Channel;
  minBatteryPercent: number;
  maxTargets: number;
  /** No new device is started once a run has lasted this long. 0 disables. */
  maxDurationSeconds: number;
  attemptsPerTarget: number;
  maxFailures: number;
  cacheDir: string;
  /** Images kept per device class after a run; older ones are pruned. */
  cacheKeepPerKind: number;
  stateFile: string;
  /** Held for the whole of a flash. `null` derives `<dir of stateFile>/fwu.lock`. */
  lockFile: string | null;
  /**
   * PEM file with the release-signing public key (Ed25519) every image must be
   * signed with. `null` uses only the key packed into this executable. Never
   * an escape from verification: a missing or placeholder file just adds no key.
   */
  releaseSigningKey: string | null;
  sources: Partial<Record<FirmwareKind, FirmwareSourceConfig>>;
}

/**
 * Where compatibility.json is published: asset `asset` of the GitHub release
 * tagged `tag` in `repo`. Read with credentials.github.token.
 *
 * `mirror`, when set, is a static HTTPS copy read first and without any
 * credential: the URL of the file itself when it ends in `.json`, otherwise
 * of the folder that holds `asset`. GitHub stays the way back.
 */
export interface CompatSourceConfig {
  repo: string;
  tag: string;
  asset: string;
  mirror?: string;
}

/**
 * The mirror URL rule as published in the JSON Schema: lowercase `https://`,
 * a host without userinfo, an optional path, and no whitespace, `?` or `#`
 * anywhere. `mirrorUrlProblem` applies it to the raw text, so the validator
 * never accepts what the schema refuses.
 */
const MIRROR_URL_PATTERN = "^https://[^\\s/?#@]+(/[^\\s?#]*)?$";

/**
 * Why `value` cannot be used as a mirror URL, or null when it can. A mirror
 * is public and read without credentials, so the URL must be plain HTTPS and
 * must not carry any (user:password@, query string): it is printed in
 * warnings and logs. The ticket of a station cloud mirror is not printed
 * (`urlForDisplay`).
 */
export function mirrorUrlProblem(value: unknown): string | null {
  const rule = "must be an https:// URL without credentials or query string";
  if (typeof value !== "string" || !value.trim() || value !== value.trim()) return rule;
  // The raw text, not only the parsed URL: the parser reports nothing for a
  // bare trailing `?` or `#` and lower-cases the scheme, and a URL built by
  // appending to such a base would ask for the wrong path.
  if (!new RegExp(MIRROR_URL_PATTERN).test(value)) return rule;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return rule;
  }
  if (url.protocol !== "https:" || !url.hostname) return rule;
  if (url.username || url.password || url.search || url.hash) return rule;
  return null;
}

/** `<mirror>/releases.json` of a firmware source; null when it has no mirror. */
export function mirrorListingUrl(source: FirmwareSourceConfig): string | null {
  if (!source.mirror || mirrorUrlProblem(source.mirror)) return null;
  return `${source.mirror.replace(/\/+$/, "")}/releases.json`;
}

/** Where the mirrored compatibility.json is; null when no mirror is set. */
export function compatMirrorUrl(source: CompatSourceConfig): string | null {
  if (!source.mirror || mirrorUrlProblem(source.mirror)) return null;
  const base = source.mirror.replace(/\/+$/, "");
  return /\.json$/i.test(base) ? base : `${base}/${encodeURIComponent(source.asset)}`;
}

export interface LoggingConfig {
  /** Append structured JSONL records here. `null` disables. */
  jsonlFile: string | null;
}

export interface CredentialsConfig {
  github: { token: Secret | null };
}

export interface StationCliConfig {
  version: 1;
  firmware: FirmwareConfig;
  compat: CompatSourceConfig;
  logging: LoggingConfig;
  credentials: CredentialsConfig;
}

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

function xdg(envVar: string, fallback: string[]): string {
  const fromEnv = process.env[envVar];
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  return path.join(os.homedir(), ...fallback);
}

/**
 * Built-in defaults. Generic by construction: XDG paths, conservative safety
 * limits, and no firmware sources at all — a deployment must say where its
 * firmware lives.
 */
export function defaultConfig(): StationCliConfig {
  return {
    version: CONFIG_VERSION,
    firmware: {
      channel: "stable",
      minBatteryPercent: 30,
      maxTargets: 6,
      maxDurationSeconds: 20 * 60,
      attemptsPerTarget: 2,
      maxFailures: 3,
      cacheDir: path.join(xdg("XDG_CACHE_HOME", [".cache"]), "station-cli", "firmware"),
      cacheKeepPerKind: 2,
      stateFile: path.join(
        xdg("XDG_STATE_HOME", [".local", "state"]),
        "station-cli",
        "fwu-state.json"
      ),
      lockFile: null,
      releaseSigningKey: null,
      sources: {},
    },
    compat: { ...DEFAULT_COMPAT_SOURCE },
    logging: { jsonlFile: null },
    credentials: { github: { token: null } },
  };
}

/** The published compatibility.json every component reads (release-compatibility-cli's `current`). */
export const DEFAULT_COMPAT_SOURCE: Readonly<CompatSourceConfig> = Object.freeze({
  repo: "Tomorrow-Tech-s-r-l/release-compatibility-cli",
  tag: "current",
  asset: "compatibility.json",
});

/** The last good compatibility.json, kept next to the firmware images. */
export function compatCacheFile(firmware: FirmwareConfig): string {
  return path.join(firmware.cacheDir, "compatibility.json");
}

/** The lock path actually used: explicit, or next to the state file. */
export function effectiveLockFile(firmware: FirmwareConfig): string {
  return firmware.lockFile ?? path.join(path.dirname(firmware.stateFile), "fwu.lock");
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export interface ValidationIssue {
  /** JSON path, e.g. `firmware.sources.interface.repo`. */
  path: string;
  message: string;
}

const KNOWN_KEYS: Record<string, readonly string[]> = {
  "": ["$schema", "version", "firmware", "compat", "logging", "credentials"],
  firmware: [
    "channel",
    "minBatteryPercent",
    "maxTargets",
    "maxDurationSeconds",
    "attemptsPerTarget",
    "maxFailures",
    "cacheDir",
    "cacheKeepPerKind",
    "stateFile",
    "lockFile",
    "releaseSigningKey",
    "sources",
  ],
  "firmware.sources": ["interface", "powerbank"],
  "firmware.sources.*": ["provider", "repo", "path", "mirror", "assetPattern", "rejectPattern"],
  compat: ["repo", "tag", "asset", "mirror"],
  logging: ["jsonlFile"],
  credentials: ["github"],
  "credentials.github": ["token"],
};

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const MIRROR_IGNORED = "mirror ignored, GitHub is read instead";

/**
 * Where in a raw document a `mirror` is set to something unusable, as key
 * paths (`["firmware", "sources", "interface"]`, `["compat"]`) of the objects
 * holding it. `validateRaw` warns about each; the loader removes them from the
 * effective configuration so the run continues on the GitHub path.
 */
export function invalidMirrorPaths(doc: unknown): string[][] {
  const out: string[][] = [];
  if (!isObject(doc)) return out;
  const bad = (o: unknown) => isObject(o) && o.mirror !== undefined && mirrorUrlProblem(o.mirror) !== null;
  const sources = isObject(doc.firmware) ? doc.firmware.sources : undefined;
  if (isObject(sources)) {
    for (const kind of ["interface", "powerbank"]) {
      if (bad(sources[kind])) out.push(["firmware", "sources", kind]);
    }
  }
  if (bad(doc.compat)) out.push(["compat"]);
  return out;
}

/**
 * Checks a raw (pre-merge or merged) document. Returns hard errors and, for
 * keys the schema does not know, warnings — an unknown key in a hand-edited
 * config file is almost always a typo that would otherwise be silently ignored.
 */
export function validateRaw(doc: unknown): { errors: ValidationIssue[]; warnings: ValidationIssue[] } {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];
  const err = (p: string, m: string) => errors.push({ path: p || "(root)", message: m });

  if (!isObject(doc)) {
    err("", "configuration must be a JSON object");
    return { errors, warnings };
  }

  const unknown = (obj: Record<string, unknown>, scope: string, known: readonly string[]) => {
    for (const key of Object.keys(obj)) {
      if (!known.includes(key)) {
        warnings.push({
          path: scope ? `${scope}.${key}` : key,
          message: "unknown key (typo?) — ignored",
        });
      }
    }
  };
  unknown(doc, "", KNOWN_KEYS[""]);

  if (doc.version !== undefined && doc.version !== CONFIG_VERSION) {
    err("version", `unsupported version ${JSON.stringify(doc.version)} (this CLI reads version ${CONFIG_VERSION})`);
  }

  const num = (obj: Record<string, unknown>, key: string, scope: string, min: number, max: number) => {
    const v = obj[key];
    if (v === undefined) return;
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
      err(`${scope}.${key}`, `must be an integer between ${min} and ${max}`);
    }
  };
  const str = (obj: Record<string, unknown>, key: string, scope: string, nullable = false) => {
    const v = obj[key];
    if (v === undefined) return;
    if (nullable && v === null) return;
    if (typeof v !== "string" || !v.trim()) {
      err(`${scope}.${key}`, nullable ? "must be a non-empty string or null" : "must be a non-empty string");
    }
  };
  const regex = (obj: Record<string, unknown>, key: string, scope: string) => {
    const v = obj[key];
    if (v === undefined) return;
    if (typeof v !== "string" || !v) {
      err(`${scope}.${key}`, "must be a non-empty regular expression");
      return;
    }
    try {
      new RegExp(v, "i");
    } catch (e) {
      err(`${scope}.${key}`, `invalid regular expression: ${(e as Error).message}`);
    }
  };

  const mirror = (obj: Record<string, unknown>, scope: string) => {
    if (obj.mirror === undefined) return;
    const problem = mirrorUrlProblem(obj.mirror);
    // A warning, not an error: the mirror is optional and GitHub is still
    // there, so a bad value must not stop firmware commands. The loader drops
    // the key (`invalidMirrorPaths`), which is also what a CLI from before the
    // key existed does with it.
    if (problem) warnings.push({ path: `${scope}.mirror`, message: `${MIRROR_IGNORED}: ${problem}` });
  };

  if (doc.firmware !== undefined) {
    if (!isObject(doc.firmware)) {
      err("firmware", "must be an object");
    } else {
      const f = doc.firmware;
      unknown(f, "firmware", KNOWN_KEYS.firmware);
      if (f.channel !== undefined && f.channel !== "stable" && f.channel !== "beta") {
        err("firmware.channel", 'must be "stable" or "beta"');
      }
      num(f, "minBatteryPercent", "firmware", 0, 100);
      num(f, "maxTargets", "firmware", 0, 1000);
      num(f, "maxDurationSeconds", "firmware", 0, 24 * 60 * 60);
      num(f, "attemptsPerTarget", "firmware", 1, 10);
      num(f, "maxFailures", "firmware", 1, 100);
      num(f, "cacheKeepPerKind", "firmware", 1, 100);
      str(f, "cacheDir", "firmware");
      str(f, "stateFile", "firmware");
      str(f, "lockFile", "firmware", true);
      str(f, "releaseSigningKey", "firmware", true);

      if (f.sources !== undefined) {
        if (!isObject(f.sources)) {
          err("firmware.sources", "must be an object");
        } else {
          unknown(f.sources, "firmware.sources", KNOWN_KEYS["firmware.sources"]);
          for (const kind of ["interface", "powerbank"] as const) {
            const s = f.sources[kind];
            const scope = `firmware.sources.${kind}`;
            if (s === undefined) continue;
            if (!isObject(s)) {
              err(scope, "must be an object");
              continue;
            }
            unknown(s, scope, KNOWN_KEYS["firmware.sources.*"]);
            if (s.provider === "dir") {
              if (typeof s.path !== "string" || !s.path.startsWith("/")) {
                err(`${scope}.path`, "must be an absolute path");
              }
            } else if (s.provider !== "github") {
              err(`${scope}.provider`, 'must be "github" or "dir"');
            } else if (
              typeof s.repo !== "string" ||
              !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s.repo)
            ) {
              err(`${scope}.repo`, 'must be "owner/name"');
            }
            mirror(s, scope);
            regex(s, "assetPattern", scope);
            regex(s, "rejectPattern", scope);
          }
        }
      }
    }
  }

  if (doc.compat !== undefined) {
    if (!isObject(doc.compat)) {
      err("compat", "must be an object");
    } else {
      unknown(doc.compat, "compat", KNOWN_KEYS.compat);
      const r = doc.compat.repo;
      if (r !== undefined && (typeof r !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r))) {
        err("compat.repo", 'must be "owner/name"');
      }
      str(doc.compat, "tag", "compat");
      str(doc.compat, "asset", "compat");
      mirror(doc.compat, "compat");
    }
  }

  if (doc.logging !== undefined) {
    if (!isObject(doc.logging)) {
      err("logging", "must be an object");
    } else {
      unknown(doc.logging, "logging", KNOWN_KEYS.logging);
      str(doc.logging, "jsonlFile", "logging", true);
    }
  }

  if (doc.credentials !== undefined) {
    if (!isObject(doc.credentials)) {
      err("credentials", "must be an object");
    } else {
      unknown(doc.credentials, "credentials", KNOWN_KEYS.credentials);
      const gh = doc.credentials.github;
      if (gh !== undefined) {
        if (!isObject(gh)) {
          err("credentials.github", "must be an object");
        } else {
          unknown(gh, "credentials.github", KNOWN_KEYS["credentials.github"]);
          const t = gh.token;
          if (t !== undefined && t !== null && typeof t !== "string") {
            err("credentials.github.token", "must be a string or null");
          }
        }
      }
    }
  }

  return { errors, warnings };
}

// ---------------------------------------------------------------------------
// Published JSON Schema
// ---------------------------------------------------------------------------

const source = {
  type: "object",
  additionalProperties: false,
  required: ["provider"],
  oneOf: [
    { properties: { provider: { const: "github" } }, required: ["repo"] },
    { properties: { provider: { const: "dir" } }, required: ["path"] },
  ],
  properties: {
    provider: { enum: ["github", "dir"] },
    repo: { type: "string", pattern: "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$" },
    path: {
      type: "string",
      pattern: "^/",
      description: "Local release folder (one sub-folder per tag, or the .bin files directly).",
    },
    mirror: {
      type: "string",
      pattern: MIRROR_URL_PATTERN,
      description:
        "HTTPS base URL of a credential-free release mirror, read before GitHub (<mirror>/releases.json).",
    },
    assetPattern: { type: "string", minLength: 1, description: "Case-insensitive regex an asset name must match." },
    rejectPattern: {
      type: "string",
      minLength: 1,
      description: "Extra regex of asset names to refuse; adds to the built-in merged/bootloader floor.",
    },
  },
};

const int = (minimum: number, maximum: number, description: string) => ({
  type: "integer",
  minimum,
  maximum,
  description,
});

/** JSON Schema (2020-12) for the configuration document. Printed by `config schema`. */
export const CONFIG_JSON_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://github.com/Tomorrow-Tech-s-r-l/station_cli/config.schema.json",
  title: "station-cli configuration",
  type: "object",
  additionalProperties: false,
  properties: {
    $schema: { type: "string" },
    version: { const: CONFIG_VERSION },
    firmware: {
      type: "object",
      additionalProperties: false,
      properties: {
        channel: { enum: ["stable", "beta"] },
        minBatteryPercent: int(0, 100, "Minimum powerbank state of charge to flash it."),
        maxTargets: int(0, 1000, "Devices one run may touch; 0 means no cap."),
        maxDurationSeconds: int(0, 86400, "No new device is started after this long; 0 disables."),
        attemptsPerTarget: int(1, 10, "Attempts per device before giving up."),
        maxFailures: int(1, 100, "Consecutive failures on one version before quarantine."),
        cacheDir: { type: "string", minLength: 1 },
        cacheKeepPerKind: int(1, 100, "Cached images kept per device class."),
        stateFile: { type: "string", minLength: 1 },
        lockFile: { type: ["string", "null"], minLength: 1 },
        releaseSigningKey: {
          type: ["string", "null"],
          minLength: 1,
          description: "PEM file with the Ed25519 release-signing public key; null uses only the embedded key.",
        },
        sources: {
          type: "object",
          additionalProperties: false,
          properties: { interface: source, powerbank: source },
        },
      },
    },
    compat: {
      type: "object",
      additionalProperties: false,
      description: "Where compatibility.json is published (a GitHub release asset, optionally mirrored).",
      properties: {
        repo: { type: "string", pattern: "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$" },
        tag: { type: "string", minLength: 1 },
        asset: { type: "string", minLength: 1 },
        mirror: {
          type: "string",
          pattern: MIRROR_URL_PATTERN,
          description:
            "HTTPS URL of a credential-free copy, read before GitHub: the file itself when it ends in .json, else the folder holding `asset`.",
        },
      },
    },
    logging: {
      type: "object",
      additionalProperties: false,
      properties: { jsonlFile: { type: ["string", "null"], minLength: 1 } },
    },
    credentials: {
      type: "object",
      additionalProperties: false,
      properties: {
        github: {
          type: "object",
          additionalProperties: false,
          properties: { token: { type: ["string", "null"] } },
        },
      },
    },
  },
} as const;

/** Keys the validator knows, exported so a test can prove the schema agrees. */
export const VALIDATOR_KNOWN_KEYS = KNOWN_KEYS;
