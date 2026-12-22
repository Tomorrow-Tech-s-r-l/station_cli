/**
 * Shared vocabulary for the firmware-update engine.
 *
 * The JSON these types serialise to is a cross-repo contract: the kiosk app
 * (amperry-kiosk-local) parses `fw-status`, `fw-plan` and `fw-apply` output to
 * decide what to report to the cloud and when to retry. Fields may be ADDED
 * freely; renaming or removing one is a breaking change: the kiosk × CLI
 * contract run (kiosk_cli_contract) fails, and compatibility.json stops
 * offering the pair.
 */

import { Version } from "./version";
import type { CompatRequirement } from "../../compat/compatibility";

/** The two updatable device classes in a station. */
export type TargetKind = "interface" | "powerbank";

/** Release channel. `beta` additionally accepts GitHub pre-releases. */
export type Channel = "stable" | "beta";

/**
 * One updatable device.
 *
 * An `interface` target is an S1TTXX board, addressed by `boardAddress`; its
 * `slotIndex` is null because the board owns six slots. A `powerbank` target
 * is a P1TT2C pack, addressed by the 1-based `slotIndex` it is docked in
 * (`boardAddress` is the board that slot belongs to, kept for logging).
 */
export interface TargetRef {
  kind: TargetKind;
  boardAddress: number;
  slotIndex: number | null;
}

/** What the engine found on a device during inventory. */
export interface InstalledTarget extends TargetRef {
  /** Reported firmware name, e.g. `S1TTXX-firmware`. Null when unreadable. */
  name: string | null;
  /** Raw version string as the device reported it. Null when unreadable. */
  versionRaw: string | null;
  /** Parsed `versionRaw`, or null when absent/unparseable. */
  version: Version | null;
  /** Protocol status byte from the read, 0 on success. */
  status: number;
  /** True when the device answered the version query at all. */
  reachable: boolean;
  /** Populated for powerbank targets only. */
  slot?: SlotCondition;
  /** Why the version could not be read, when `reachable` is false. */
  error: string | null;
  /** Stable token for `error` (docs/ERROR_RESPONSES.md), when a request failed. */
  errorCode?: string;
  /**
   * The application did not answer but the bootloader did: the device has no
   * valid application — the state an interrupted flash leaves behind — and is
   * planned for a recovery flash rather than written off as unreachable.
   */
  inBootloader?: boolean;
}

/**
 * Per-slot hardware condition, used by the safety gates. All fields come from
 * the existing `slots` + `status` commands — no new firmware support needed.
 */
export interface SlotCondition {
  /** Pack physically detected in the slot. */
  present: boolean;
  /** Slot reports the pack as retained (not mid-eject). */
  locked: boolean;
  /** State of charge, 0-100. Null when the pack did not answer. */
  powerLevel: number | null;
  /** Pack is actively charging. */
  charging: boolean;
  /** Pack reported a low-voltage condition; never flash one of these. */
  lowVoltage: boolean;
  /**
   * Pack voltage from STATUS (LTC2943 vtr), mV. 0 means not measured: either
   * the pack predates the voltage field (P1TT2C < 3.1.0) or its gauge is
   * unconfigured. Absent when the status was not read.
   */
  packVoltageMv?: number;
  /** Pack serial, when known. */
  powerbankId: string | null;
  /**
   * False when the pack's STATUS (charge, low-voltage flag, serial) was not
   * read because the plan did not need it: the pack could not be flashed this
   * run anyway (already up to date, or past the per-run cap). The fields it
   * fills are then unknown, not measured. Absent means it was read. A pack is
   * never flashed on an unread charge: the plan reads it first, and the
   * engine re-reads it immediately before the flash regardless.
   */
  chargeRead?: boolean;
}

/** A firmware build available for download. */
export interface ReleaseCandidate {
  kind: TargetKind;
  /** GitHub release tag, e.g. `v1.4.2`. */
  tag: string;
  version: Version;
  /** True when GitHub marks the release as a pre-release. */
  prerelease: boolean;
  /** Name of the raw `.bin` asset the flasher consumes. */
  assetName: string;
  /** API URL used to download the asset (works for private repos). */
  assetUrl: string;
  assetSizeBytes: number;
  /**
   * Minimum station-cli version this firmware requires, when declared: the
   * computed floor, or for a legacy release never tested with this CLI its
   * metadata.json `min_cli_version`.
   */
  minCliVersion: Version | null;
  /** `sha256:<hex>` digest GitHub reports for the asset, when it reports one. */
  digest: string | null;
  /**
   * Where the detached Ed25519 signature `<asset>.sig` is downloaded from (an
   * API URL, or `file://` for a `dir` source). Null/absent: the release
   * publishes none, and ensureImage refuses the image (fail closed).
   */
  signatureUrl?: string | null;
  /**
   * The compatibility.json entry that made this release installable (GitHub
   * sources). Absent for a `dir` source, which uses the legacy metadata rule.
   */
  compat?: {
    sequence: number;
    origin: string;
    requires: Partial<Record<string, CompatRequirement>>;
    /** Published before the cutover (see compat/compatibility.ts isLegacy). */
    legacy?: boolean;
    /** Components left to the release's legacy rule: legacy pairs nobody tested. */
    untestedLegacy?: string[];
  };
}

/** Why a target was excluded from the plan. Stable, greppable tokens. */
export type SkipReason =
  | "UP_TO_DATE"
  | "NEWER_THAN_RELEASE"
  | "NO_RELEASE"
  | "UNREADABLE_VERSION"
  | "UNREACHABLE"
  | "SLOT_EMPTY"
  | "SLOT_UNLOCKED"
  | "BATTERY_TOO_LOW"
  | "BATTERY_UNKNOWN"
  | "LOW_VOLTAGE"
  | "CLI_TOO_OLD"
  | "VERSION_OVERFLOW"
  | "QUARANTINED"
  | "FILTERED_OUT"
  | "MAX_TARGETS_REACHED"
  /** No firmware source is configured for this device class. */
  | "NO_SOURCE"
  /** The interface board this pack is docked in failed its own update this run. */
  | "BOARD_UPDATE_FAILED"
  /** The slot changed between planning and flashing (pack removed, swapped, or drained). */
  | "SLOT_CHANGED"
  /** The run reached its time budget before this device's turn. */
  | "DEADLINE_REACHED";

/** One decided item: either an update to perform or a documented skip. */
export interface PlanItem {
  target: TargetRef;
  /** Human-facing label, e.g. `interface board 2` or `powerbank slot 13`. */
  label: string;
  installedVersion: string | null;
  candidateVersion: string | null;
  candidateTag: string | null;
  /** True when this item will be flashed. */
  update: boolean;
  /** Set when `update` is false. */
  skipReason: SkipReason | null;
  /**
   * Free-text detail: for a skip, why (e.g. the measured battery level); for a
   * recovery flash, what state the device was found in.
   */
  detail: string | null;
  /** True when this update rescues a device stuck in its bootloader. */
  recovery?: boolean;
}

/** Full plan: everything the engine looked at, with a verdict per target. */
export interface UpdatePlan {
  channel: Channel;
  cliVersion: string;
  /** Items in execution order: interface boards first, then powerbanks. */
  items: PlanItem[];
  /** Convenience counts so callers do not have to fold `items` themselves. */
  summary: {
    total: number;
    toUpdate: number;
    skipped: number;
    interfaceToUpdate: number;
    powerbankToUpdate: number;
  };
  /** Non-fatal problems encountered while building the plan. */
  warnings: string[];
}

/** Outcome of flashing a single target. */
export interface ApplyItemResult {
  target: TargetRef;
  label: string;
  fromVersion: string | null;
  toVersion: string;
  tag: string;
  success: boolean;
  /** Attempts spent, including the successful one. */
  attempts: number;
  durationMs: number;
  /** Version read back after the flash; null when the read-back failed. */
  verifiedVersion: string | null;
  error: { stage: string; code?: number; message: string } | null;
  /**
   * The FWU protocol the device's bootloader reported in HELLO, against the
   * one this CLI speaks. Present once a HELLO was answered.
   */
  bootloaderProtocol?: { reported: string; host: string; mismatch: boolean };
  /**
   * Why each failed attempt failed, in order — `error` above only holds the
   * last one. Present when at least one attempt failed.
   */
  attemptErrors?: { attempt: number; stage: string; code?: number; message: string }[];
  /**
   * DATA chunks re-sent after the link lost them, or resynced on the
   * bootloader's OFFSET_MISMATCH, over every attempt that got an answer.
   * Present when non-zero.
   */
  chunkRetries?: number;
}

/** Per-target failure bookkeeping, persisted between runs. */
export interface QuarantineEntry {
  /** Consecutive failed attempts. */
  failures: number;
  /** ISO timestamp of the last failure. */
  lastFailureAt: string;
  /** Version that failed, so a new release clears the quarantine. */
  lastFailedVersion: string;
}

/**
 * Written before a device is flashed and cleared after, so a run killed
 * mid-flash still leaves a record. The next run — which holds the firmware
 * lock, so cannot be racing the old one — counts it as a failure.
 */
export interface InFlightEntry {
  target: TargetRef;
  version: string;
  startedAt: string;
}

/** Shape of the engine's on-disk state file. */
export interface EngineState {
  version: 1;
  quarantine: Record<string, QuarantineEntry>;
  /** Present only while a flash is underway, or after one was interrupted. */
  inFlight?: InFlightEntry | null;
}
