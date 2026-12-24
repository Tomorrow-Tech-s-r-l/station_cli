# EN 18031-1: station-cli evidence (S1TT30 station)

This file covers station-cli's part of the EN 18031-1 work for the S1TT30
station: how board and powerbank firmware is authenticated before it is
flashed (SUM-2), how station-cli itself stays updated (SUM-3), its software
bill of materials and known-vulnerability handling (GEC-1), its part in
removing the fleet-wide GitHub token (CCK-3, release mirror), and the limits
that remain. The installer repository
(`amperry_kiosk_app_installer_cli`) holds the station-wide evidence
(firewall, SSH switch, time service, installer verification), and the kiosk
repository (`docs/EN18031_KIOSK.md`) covers how the kiosk verifies
the station-cli binary itself. This file cites clause and requirement IDs
only. For the requirement text, see the standard.

## SUM-2: update mechanisms (E.Info.SUM-2.SUM)

station-cli is the only component that writes firmware to the interface
boards (S1TTXX) and the powerbanks (P1TT2C). Every path below ends in the
same flash session, which verifies the signature again on the exact bytes it
streams.

| Mechanism | Who triggers it | Image source | Verification | On failure |
|---|---|---|---|---|
| `fw-apply` (automatic) | The kiosk, at maintenance windows | GitHub release asset of the firmware repo (`github` source) | `<asset>.sig` fetched first, then the image; Ed25519 check before caching, again before streaming | Stage `SIGNATURE`, logged (JSONL `error`), nothing cached, device untouched, not quarantined |
| `fw-apply` with a `dir` source | Bench/emulator only (configuration) | Local folder laid out like releases | Same as above when a `.sig` is present | Same; an image without `.sig` only with the dev override (see "Local maintenance overrides") |
| `firmware-update` / `pb-firmware-update --image` | A person logged in on the station | Local file | `<image>.sig` checked before the serial port is opened, and again by the session | Refused before any frame is sent; logged |
| station-cli itself | The kiosk (`StationCliService`) | station_cli GitHub release | The kiosk verifies `<binary>.sig` (see the kiosk evidence) | Download deleted, installed binary kept |

Implementation category: IC.SUM-2.AuthIntVal.Sign (digital signatures only).

### Signature scheme (E.Info.SUM-2.SUM.Sign, CRY-1)

- **Algorithm.** Ed25519 (RFC 8032), detached. `<asset>.sig` holds the 64
  raw signature bytes over the whole asset, the format
  `openssl pkeyutl -sign -rawin` writes. Verification uses Node's
  `crypto.verify` (OpenSSL). Ed25519 gives about 128-bit security and is
  deterministic, so no per-signature randomness can leak the key.
- **Trust anchor.** `keys/release-signing.pub`, packed into the executable
  (pkg asset). The installer's pinned copy
  (`/usr/local/share/amperry-kiosk-local/keys/release-signing.pub`, root,
  0644) is added through `firmware.releaseSigningKey`. Every valid Ed25519
  key in either file is trusted, which lets a rotation ship the new key
  before it signs anything. The pinned key is the real fleet key, DER
  SHA-256 `35fb5982bd54b2f300179fceb2d2840cf2e1922dcb16b4ce371c4416ce425ab5`
  (`tests/unit/release_signing_key.test.js`). A file with the
  `AMPERRY-PLACEHOLDER-KEY` marker still counts as no key (guard).
- **Fail closed.** No usable key, a missing, short, modified or wrong-key
  signature, or a signature that cannot be downloaded: the image is refused
  and the refusal is logged.
- **Self-check of the shipped binary.** `station-cli verify-signature
  --embedded-only <file>` verifies with the packed key alone. The release job
  runs it on the packaged binary against the files it has just signed and
  fails the release if the binary cannot load its own key (this was checked
  by hand with a pkg build: the key is read from
  `/snapshot/station_cli/keys/release-signing.pub`).

### Functional evidence (AU.SUM-2.Sign)

Run with `npm test`. Keys are throwaway pairs generated at test time
(`tests/helpers/signing.js`); no private key is in the repository.

| Assessment item | Test |
|---|---|
| Best-practice cryptography (CRY-1) | `tests/fwu_signature.test.js` "only Ed25519 PEM public keys are accepted"; `tests/unit/release_signing_script.test.js` (the CI signer writes raw 64-byte Ed25519 signatures the pinned key verifies) |
| An unsigned update is not installed | `fwu_signature.test.js` "ensureImage refuses a missing .sig"; "engine: nothing signed at all — nothing flashed, the run SUCCEEDS"; `compat_catalog.test.js` "with no signed eligible release nothing is offered"; `fwu_http.test.js` "a release that publishes no .sig is refused without downloading the image"; `fwu_cli.test.js` manual commands |
| A modified signature is not installed | `fwu_signature.test.js` "ensureImage refuses a modified signature" |
| A modified update with a valid signature for the original is not installed | `fwu_signature.test.js` "ensureImage refuses a tampered image"; "a cached image whose cached signature no longer verifies …"; "the flash session refuses before any frame reaches the device …" |
| A signature from an unauthorized entity is not installed | `fwu_signature.test.js` "ensureImage refuses a signature by another key"; `fwu_cli.test.js` "signed by another key" |
| No trust anchor means nothing installs | `fwu_signature.test.js` "ensureImage refuses the placeholder key", "assertSigned with no usable key refuses" |
| The pinned trust anchor is the real key | `tests/unit/release_signing_key.test.js` (DER SHA-256 `35fb5982…`, embedded copy, `check-pinned`) |

## Key custody and access control (E.Info.SUM-2.SUM.Sign)

IC.SUM-2.AuthIntVal.Sign relies on signatures "by authorized entities". The
authorized entity is whoever can make the release job use
`RELEASE_SIGNING_KEY`. Decided model:

- the secret is a plain **repository** secret named `RELEASE_SIGNING_KEY` in
  each publishing repository (station_cli, S1TTXX-firmware, P1TT2C-firmware,
  amperry-kiosk-local, amperry_kiosk_app_installer_cli); no GitHub
  Environment is required by the workflows;
- the `release` job reads it only in the "Sign release assets" step, through
  the environment, and fails clearly (naming the secret, never its value)
  when it is missing;
- it runs on the persistent self-hosted runner `[self-hosted, Linux, X64]`
  and signs development pre-releases as well as production releases.

Residual risk, recorded for the assessor: anyone who can push a workflow
change to `main` or `development`, or a process left behind on that runner,
can obtain signatures every station accepts; GitHub's masking does not
prevent exfiltration. Compensating controls are branch protection with
required review on both branches and the workflow lint
(`scripts/check-workflows.js`: no fork-controllable triggers on self-hosted
runners). Possible later hardening (not required by the decided model): a
GitHub Environment with reviewers, a dedicated ephemeral signing job, and a
separate development key. Record who holds the private key, how it is backed
up and how it is rotated.

## Known limits

### No version binding, no anti-rollback (finding: signed bytes only)

The signature covers only the image bytes. The version station-cli stamps
into the application header comes from the release tag or asset name (manual
path: `metadata.json` next to the image or `--app-version`), none of which
is signed. The same key signs S1TTXX and P1TT2C images, development and
production releases, and station-cli binaries. Consequence: someone who can
publish a release in a firmware repository (and get its tag accepted by
compatibility.json, which is not signed either) can re-publish an older,
genuinely signed image under a newer version, and stations will flash it and
believe they are up to date. Product compatibility, not authenticity, keeps
P1TT2C images off interface boards (asset-name rules per device class,
bootloader CRC and header checks), but those are not cryptographic.

What exists today: the policy never flashes an older version over a newer
one (`NEWER_THAN_RELEASE`, `--allow-downgrade` is manual only), and every
image is still authentic firmware made by the publisher. The standard
describes preventing downgrades as best practice in the SUM-2 guidance
(6.3.2.3), not as a requirement, so SUM-2 itself is met; this is recorded so
the assessor's question has a documented answer.

Phase 2 (planned): sign a small manifest next to each image (device family,
version, channel, sha256 of the image), verify it, take the header version
from it rather than from the tag, refuse on a mismatch with the candidate,
and sign compatibility.json. A distinct key or a manifest channel field
separates dev from production signatures.

### Local maintenance overrides

The binary that ships to stations keeps two ways to flash an image without a
signature, for bench and SWD work on builds that were never published:

- `firmware-update` / `pb-firmware-update --allow-unsigned`, only when the
  image has no `.sig` (a present `.sig` is always verified);
- a `dir` firmware source with `STATION_CLI_ALLOW_UNSIGNED_FIRMWARE=1`.

Neither applies to a GitHub release: the automatic path always verifies.
Both print a warning and write a JSONL `warn` record on every use. The kiosk
and the installer never pass them (checked: no use in either repository).

Classification: local maintenance by authorized, authenticated personnel,
as the NOTE in the SUM-2 guidance (6.3.2.3) allows. Reaching either path
needs an interactive session as the station user on the device: SSH (key
only, and only while the SSH switch is on; installer evidence), Raspberry
Pi Connect (account-authenticated), or the physical console in the locked
cabinet. That user is in the `dialout` group, so whoever can run the flag can
already write to the serial port directly; the protective boundary is the
login access control (ACM/AUM evidence in the installer), not the flag. If
the assessor does not accept this, the fallback is to compile both overrides
out of release binaries (a build-time dev flag); bench builds would then use
a dev build of station-cli.

## Availability under fail-closed (rollout behaviour)

- **Unsigned release published by mistake.** A release without a `.sig`
  is skipped, with a warning naming it, and the newest SIGNED eligible
  release is offered instead, so one publishing mistake does not stop board
  updates for a device class. When no eligible release is signed nothing is
  offered: devices keep the firmware they run, the run exits 0, and one line
  says so (`No eligible … is signed (newest unsigned: <tag>) — keeping the
  firmware the devices run now`). An older signed release is never flashed
  over a newer installed build (`NEWER_THAN_RELEASE`; `--force` does not
  downgrade, only `--allow-downgrade`). Tests:
  `tests/unit/compat_catalog.test.js`, `tests/fwu_signature.test.js`
  "engine: …", `tests/fwu_catalog.test.js` "dir: a release without its .sig
  is skipped …".
- **Invalid signature.** A `.sig` that is present but does not verify is a
  tampering or key problem, not a rollout gap: it is refused as `SIGNATURE`,
  logged, the device untouched and not quarantined, and the run reports
  failure so support sees it.
- **Metered LTE.** The 64-byte signature is fetched before the image. A
  release with no `.sig`, or whose `.sig` cannot be fetched, is refused
  before the image is downloaded; a `SIGNATURE` failure is not quarantined,
  so without this every run would pull the full image again
  (`tests/fwu_http.test.js`).

- **Which asset is the image.** Of the release assets the device-class rule
  accepts (`^S1TTXX-firmware-[0-9][^/]*\.bin$` / `^P1TT2C-firmware-…`, contract
  S8), the canonical `<component>-firmware-<version>.bin` of the release's own
  version is taken; a single other match is used as before; several matches
  and no canonical name make the release AMBIGUOUS: it is skipped with a
  warning and the next older eligible release is considered (never fatal,
  never "the first one listed"). Serial-trace builds (`trace`), SBOMs
  (`sbom`, `.spdx…`, `.cdx…`) and signatures (`.sig`) are refused by the
  same floor as `merged`/`bootloader`, which no `assetPattern` can lift.
  Tests: `tests/fwu_catalog.test.js` "pickImageAsset …", "trace builds,
  SBOMs …", "dir: the canonical image wins …";
  `tests/unit/compat_catalog.test.js` "catalog: the canonical image wins …",
  "catalog: several OTA images …".

## SUM-3: station-cli kept up to date automatically

station-cli has no updater of its own. Kiosks from 1.4.0+26 install exactly
the station-cli release compatibility.json selects for their kiosk version
(update-compatibility contract, class F), and the hardened kiosk verifies
`station-cli-linux-arm64.sig` before installing it (kiosk evidence,
`docs/EN18031_KIOSK.md`). Older kiosks still in the field pull GitHub
"Latest" (contract rule C4). A security fix therefore reaches stations as a new
station-cli release plus a compatibility.json entry, with no action on the
station. The firmware it flashes is updated by the same automatic `fw-apply`
run (SUM-2 table above). Operating-system packages are covered by the
installer (`amperry-os-update`), not here.

## CCK-3: release mirror (station-cli side of removing the fleet-wide GitHub token)

**Status (24 December 2026): done in development, not in production.** The
finding is that every station holds the same GitHub read token. The installer
on `development` no longer contains or writes that token: a station asks the
station cloud, with its own id and password, for a mirror address that reads
the releases for two hours, and hands it to station-cli as the `mirror` below.
The finding stays open in the field until the cloud and the installer are in
production, each station has deleted its old token file, and the shared token
is revoked. Without a `mirror`, station-cli behaves exactly as before.

What changed here:

| Item | Behaviour | Code |
|---|---|---|
| Optional `mirror` on `firmware.sources.<kind>` and on `compat` | A static HTTPS copy read first; `provider` and `repo` unchanged. Must be plain lowercase `https://` with no embedded credentials, query string, fragment or whitespace. Any other value is a warning, the key is dropped and the source is read from GitHub as if no mirror were set: a bad optional value never stops a firmware command, and a non-https mirror is never used | `src/config/schema.ts` (`mirrorUrlProblem`, `invalidMirrorPaths`), `src/config/loader.ts` |
| Listing | `<mirror>/releases.json` is shape-checked (a non-empty array of objects with a string `tag_name` and, when present, an `assets` array of objects with a string `name`), then goes through the unchanged selection (`selectGithubCandidate`); assets are fetched from the URLs it lists | `src/S1TTXX/fwu/catalog.ts` (`resolveCandidate`, `releaseListingProblem`) |
| compatibility.json | Mirror first, accepted only when it parses as valid; otherwise GitHub as before; sequence rule unchanged | `src/compat/source.ts` (`compatFetcher`) |
| Fallback | Mirror unreadable, malformed or empty and a token present: warn, use GitHub. No token: warn once, offer nothing from that source this run. A bad listing is never cached and never aborts the run | `resolveCandidate` |
| Token scope | The token is sent to `api.github.com` / `github.com` only (already so), and is not passed at all to a request that reads a mirror | `src/S1TTXX/fwu/http.ts` (`isGitHubApiHost`) |
| Throttling | 429, 5xx and 403 with rate-limit headers are repeated at most twice, honouring `Retry-After` up to 30 s, inside the request deadline; a plain 401/403/404 is not repeated | `src/S1TTXX/fwu/http.ts` (`get`) |

Security properties that do not depend on the mirror:

- **Authenticity is unchanged.** An image is flashed only if its detached
  signature verifies against the pinned release-signing key (SUM-2 above),
  whichever host served it. The mirror listing is protected by TLS only, as
  the GitHub listing is; a tampered or stale listing can withhold or reorder
  signed releases but cannot make an unsigned or re-signed image installable.
  The limits in "No version binding, no anti-rollback" apply to a mirror
  exactly as they do to GitHub.
- **The GitHub token never reaches the mirror.** Covered by an end-to-end test
  against a local HTTPS server with a (fake) token configured.
- **The address itself is a short-lived credential.** The station cloud's
  mirror address contains a ticket valid for two hours. From 0.5.13 it is
  removed from messages, reports and logs, and so are the signed addresses
  GitHub redirects downloads to (`urlForDisplay`; `tests/fwu_http.test.js`).
- **Old and new together.** A CLI that predates the key treats it as an
  unknown key (a warning) and keeps using GitHub with the token. Every tagged
  release that reads a configuration file (dev-v0.5.1 onwards) has this
  warn-and-ignore rule; older releases read no configuration file.

Evidence:

- `tests/unit/compat_catalog.test.js` ("mirror: …", "compat mirror: …", run
  by `npm test`): same candidate as the GitHub listing; no token handed to
  the mirror request; fallback with and without a token for 404, unreachable,
  not-a-listing, wrongly typed entries and an empty listing; compat mirror
  first, fallback, stale copy, cache.
- `tests/fwu_http.test.js` ("backoff: …", "mirror: …", run by
  `npm run test:unit`): 429 then 200; plain 401/403/404 not repeated;
  rate-limit 403 repeated; attempt, wait and deadline bounds; no
  `Authorization` header on any request to the mirror; a mirror-served image
  with a wrong signature is refused.
- `tests/config.test.js` ("mirror: …"): https accepted; http, embedded
  credentials, query strings, a bare trailing `?` or `#`, an upper-case
  scheme, whitespace and non-URLs warned about and dropped from the effective
  configuration with no error; the validator accepts nothing the published
  JSON Schema pattern refuses.

Not covered here, and required before the finding can be closed: the cloud and
installer changes in production, and revoking the shared token once no fielded
build needs it. Those are cloud, installer and owner steps.

## GEC-1: software bill of materials and known vulnerabilities

**What is published.** Every release carries `station-cli.cdx.json`
(CycloneDX 1.5 JSON) and its detached Ed25519 signature
`station-cli.cdx.json.sig`, signed with the same release key as the
binaries and checked, like them, by the packaged x64 binary with its
embedded key before publishing. It lists:

- every runtime npm package with exact version, purl and integrity hash, as
  `package-lock.json` pins them (`npm sbom --omit dev --sbom-format
  cyclonedx --package-lock-only`; devDependencies such as `pkg`, `typescript`
  are build tools and never shipped; `scripts/sbom.js` fails if one leaks in);
- the Node.js runtime pkg embeds in each executable (component `node`, type
  `platform`, with CPE `cpe:2.3:a:nodejs:node.js:<version>`). Its version is
  the one the locked `@yao-pkg/pkg-fetch` builds for the single Node major in
  `pkg.targets` (`node scripts/sbom.js node-runtime`; 22.23.4 with
  pkg-fetch 3.6.7).

The asset names match no selector stations use (contract §3: not
`station-cli-linux-arm64`, not `metadata.json`/`compatibility.json`, no
`.bin`, no `arm64` + `.tar.gz`); signatures follow C8 (`<name>.sig`). The
binaries, `metadata.json` and `station-cli --version` (C5) are unchanged.

**Known-vulnerability gate.** The `vuln-scan` job in
`.github/workflows/build.yml` (GitHub-hosted, push to `development`/`main`)
runs osv-scanner (pinned version and sha256) on `package-lock.json`, then
`scripts/vuln-gate.js`. The release job needs it, so a red gate publishes
nothing. A finding blocks only when ALL hold: the package is in the runtime
SBOM; CVSS ≥ 7.0, no known score at all (treated as high until scored),
or the CVE is in CISA's Known Exploited Vulnerabilities catalogue; a fixed version exists; and no valid VEX statement covers it.
Everything else is listed in the job summary (`vuln-report.md`, artifact
`station-cli-sbom` with the raw `osv-report.json`, kept 14 days).

- **Exceptions** live in `security/vex.openvex.json` (OpenVEX 0.2.0):
  status `not_affected` or `fixed`, scoped to the package purl, with a
  justification or impact statement (or a reason written in
  `status_notes` besides the date) and `review by YYYY-MM-DD` in
  `status_notes`. A statement past its review date stops exempting and the
  gate says so. `osv-scanner.toml` ignores are a last resort and each must
  carry `reason` and `ignoreUntil`; otherwise the gate fails.
- **Embedded Node.js.** Not in the lockfile, so osv-scanner cannot see it.
  The gate compares it with nodejs.org's release index and warns when a
  newer security release of the same major exists; the fix is a
  pkg/pkg-fetch bump and a new release. This is a warning, not a block,
  because the runtime is chosen by pkg-fetch and may lag upstream by days.
- **Unavailable feeds.** Without the KEV catalogue the CVSS rule still
  applies and the report says so; a missing or empty osv-scanner report is
  never a pass.
- **Monitoring between releases** (nightly re-scan of published SBOMs, issue
  per finding, triage deadlines) is run fleet-wide from the installer
  repository; see the technical file, documents 07 and 08.

Tests: `tests/unit/sbom_vuln_gate.test.js` (SBOM content, runtime-only rule,
asset-name selectors, workflow wiring, every gate rule, VEX validity and
expiry, ignore policy, CLI exit codes).

## Merge prerequisites

The real public key is pinned (`keys/release-signing.pub`, fingerprint
above). The release job refuses to publish while `RELEASE_SIGNING_KEY` is
missing from this repository, so before merging into `development` or
`main`:

1. set the repository secret `RELEASE_SIGNING_KEY` on station_cli (and on
   S1TTXX-firmware and P1TT2C-firmware) — otherwise every station-cli release,
   hotfixes included, stops at "Sign release assets";
2. back-fill `.sig` assets on the firmware releases compatibility.json
   allows (installer `scripts/release-signing/sign-existing-releases.sh`).
   Without them a verifying station-cli breaks nothing — devices keep their
   firmware and the run succeeds — but no firmware update happens.
3. the first release after this change publishes two extra assets,
   `station-cli.cdx.json` and `.sig`; nothing to configure (the vuln-scan
   job needs no secret). If it turns red on a runtime finding, bump the
   dependency or add a reviewed VEX statement; never an open-ended ignore.
