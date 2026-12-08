# EN 18031-1: station-cli evidence (S1TT30 station)

This file covers station-cli's part of the EN 18031-1 work for the S1TT30
station: how board and powerbank firmware is authenticated before it is
flashed (SUM-2), and the limits that remain. The installer repository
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
  before it signs anything. A file with the `AMPERRY-PLACEHOLDER-KEY` marker
  counts as no key.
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
| An unsigned update is not installed | `fwu_signature.test.js` "ensureImage refuses a missing .sig"; "engine: an unsigned image is refused as SIGNATURE, the board untouched"; `fwu_http.test.js` "a release that publishes no .sig is refused without downloading the image"; `fwu_cli.test.js` manual commands |
| A modified signature is not installed | `fwu_signature.test.js` "ensureImage refuses a modified signature" |
| A modified update with a valid signature for the original is not installed | `fwu_signature.test.js` "ensureImage refuses a tampered image"; "a cached image whose cached signature no longer verifies …"; "the flash session refuses before any frame reaches the device …" |
| A signature from an unauthorized entity is not installed | `fwu_signature.test.js` "ensureImage refuses a signature by another key"; `fwu_cli.test.js` "signed by another key" |
| No trust anchor means nothing installs | `fwu_signature.test.js` "ensureImage refuses the placeholder key", "assertSigned with no usable key refuses" |

## Key custody and access control (E.Info.SUM-2.SUM.Sign)

IC.SUM-2.AuthIntVal.Sign relies on signatures "by authorized entities". The
authorized entity is whoever can make the release job use
`RELEASE_SIGNING_KEY`. Today that is:

- the secret is a plain repository (or organisation) secret, present in
  station_cli and in both firmware repositories;
- the `release` job has no `environment:` protection and runs on the
  persistent self-hosted runner `[self-hosted, Linux, X64]`, which also runs
  `fwu-e2e` (emulator and Dart code);
- the same key signs development pre-releases built from every push to
  `development`.

So anyone who can push a workflow change to `main` or `development`, or a
process left behind on that runner, can obtain signatures that every station
accepts. GitHub's masking does not prevent exfiltration. **This is not yet
an acceptable access-control statement for the assessment.** Required before
the real key is provisioned (owner action, not code in this branch):

1. Move `RELEASE_SIGNING_KEY` into a GitHub Environment (e.g.
   `release-signing`) with required reviewers and a deployment-branch rule
   (`main`, plus `development` only if dev releases stay signed with it).
   Delete the repository/organisation-level copy.
2. Reference that environment from a dedicated signing job that receives
   only the built artifacts and runs on an ephemeral GitHub-hosted runner,
   not on the persistent self-hosted one.
3. Use a separate key for development pre-releases (stations on the stable
   channel would then not trust dev signatures), or keep production signing
   offline/HSM. Apply the same to both firmware repositories.
4. Record who the required reviewers are and how the private key is backed
   up and rotated; that record is the evidence for this section.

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

- **Unsigned release published by mistake.** The newest eligible release
  without a `.sig` is passed over, with a warning naming it, and the newest
  SIGNED eligible release is offered instead, so one publishing mistake does
  not stop board updates for a device class. Only when no eligible release
  is signed is the newest unsigned one returned, so it is refused as
  `SIGNATURE` and support sees it rather than reading "up to date"
  (`tests/unit/compat_catalog.test.js`).
- **Metered LTE.** The 64-byte signature is fetched before the image. A
  release with no `.sig`, or whose `.sig` cannot be fetched, is refused
  before the image is downloaded; a `SIGNATURE` failure is not quarantined,
  so without this every run would pull the full image again
  (`tests/fwu_http.test.js`).

## Merge prerequisites (blocking)

The release job refuses to publish while `keys/release-signing.pub` is the
placeholder or `RELEASE_SIGNING_KEY` is missing. Merging this branch into
`development` or `main` before the key exists would therefore block every
station-cli release, including hotfixes. Do not merge until:

1. the owner has generated the key pair (installer repository,
   `scripts/release-signing/generate-keypair.sh`);
2. the real public key is committed here and in the installer (and the
   kiosk's compiled-in copy);
3. the secret is set as described in "Key custody and access control", in
   station_cli and both firmware repositories;
4. the firmware releases that compatibility.json allows carry `.sig` assets
   (installer `scripts/release-signing/sign-existing-releases.sh`).
