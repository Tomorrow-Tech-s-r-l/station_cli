import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  PB_STATUS_CHARGING,
  VOLTAGE_RECOVERY_TURN_MS,
} from "../../utils/constants";
import { debug } from "../../utils/debug";

/**
 * A pack's voltage reading is only its cells' voltage while its charger is
 * off. With the charger armed, a pack whose cells take no charge reads the
 * charger rail (~16.8 V), which looks exactly like a rested full pack. Seen
 * in the field: a dead pack at ~4 V was armed, read 16.9 V on the next scan,
 * was published at 100% and disarmed, read 4 V again, and so on, rentable on
 * every other scan.
 *
 * CMD_STATUS does not say whether the charger is armed, and such a pack does
 * not report CHARGING, so one poll cannot tell the two readings apart. `slots`
 * therefore remembers, per slot and pack serial (restKey), whether it armed
 * the pack on its last
 * scan and the last voltage it read with the charger off. Everything else in
 * `slots` stays one-shot; without the file it behaves as before.
 */
export interface RestRecord {
  /** The last `slots` scan left this pack's charger armed. */
  armed: boolean;
  /** Last voltage accepted as the cells' own, in mV (0 = none). */
  restMv: number;
  /** When restMv was read (ms since epoch). */
  restAtMs: number;
  /**
   * When a scan last switched this pack's charger on from off (ms since
   * epoch, 0 = not known). See rearmBlocked.
   */
  armedAtMs?: number;
}

export type RestStore = Record<string, RestRecord>;

export interface RestingVoltage {
  /** Voltage to judge the pack on, in mV (0 = unknown). */
  mv: number;
  /** True when `mv` is this scan's reading, false when it is the stored one. */
  fresh: boolean;
  /**
   * True when the stored reading is too old to keep charging on. The pack is
   * left unarmed for this scan, so the next one reads its cells again.
   */
  holdOff: boolean;
}

/**
 * The voltage to judge a pack on, given this scan's reading.
 *
 * A pack that reports CHARGING is read as before. So is one the last scan
 * did not arm. For a pack the last scan armed and that does not report
 * CHARGING, the reading may be the charger rail: the stored reading stands
 * in for it, for at most one VOLTAGE_RECOVERY_TURN_MS before a scan leaves
 * the pack unarmed to read it again.
 */
export function restingVoltage(
  readingMv: number | undefined,
  status: number | undefined,
  record: RestRecord | undefined,
  nowMs: number
): RestingVoltage {
  const reading = readingMv ?? 0;
  if (!record?.armed || status === PB_STATUS_CHARGING || reading <= 0) {
    return { mv: reading, fresh: true, holdOff: false };
  }
  const age = nowMs - record.restAtMs;
  return {
    mv: record.restMv,
    fresh: false,
    holdOff:
      record.restMv <= 0 || age < 0 || age >= VOLTAGE_RECOVERY_TURN_MS,
  };
}

/** The record to keep for a pack after a scan that armed it, or did not. */
export function nextRestRecord(
  resting: RestingVoltage,
  previous: RestRecord | undefined,
  armed: boolean,
  nowMs: number
): RestRecord {
  const armedAtMs =
    armed && !previous?.armed ? nowMs : previous?.armedAtMs ?? 0;
  return resting.fresh || !previous
    ? { armed, restMv: resting.mv, restAtMs: nowMs, armedAtMs }
    : { armed, restMv: previous.restMv, restAtMs: previous.restAtMs, armedAtMs };
}

/**
 * How long the pack has been armed without a break, in ms: from the switch-on
 * the record holds to now. Undefined when the last scan did not leave it
 * armed or the switch-on time is not known.
 */
export function armedForMs(
  record: RestRecord | undefined,
  nowMs: number
): number | undefined {
  if (!record?.armed) return undefined;
  const armedAt = record.armedAtMs ?? 0;
  if (armedAt <= 0) return undefined;
  return nowMs - armedAt;
}

/**
 * True when switching this pack's charger on now would be a second switch-on
 * within one VOLTAGE_RECOVERY_TURN_MS. A pack the last scan left armed is
 * not blocked: keeping it armed switches nothing on.
 *
 * Why: old pack firmware counts a charge cycle, in flash, every time its
 * charger is switched on. A pack full on its counter goes IDLE as soon as it
 * is armed and back to PLUGGED_IN once disarmed, so arming it whenever it
 * reports PLUGGED_IN switched it on every other scan: about 300 cycle writes
 * a day per pack, measured on a station. The scheduler uses this to give such
 * a pack one switch-on per turn.
 */
export function rearmBlocked(
  record: RestRecord | undefined,
  nowMs: number
): boolean {
  if (!record || record.armed) return false;
  const armedAt = record.armedAtMs ?? 0;
  if (armedAt <= 0) return false;
  const age = nowMs - armedAt;
  return age >= 0 && age < VOLTAGE_RECOVERY_TURN_MS;
}

/** How long `slots` remembers a pack it no longer sees. */
export const REST_RECORD_KEEP_MS = 24 * 60 * 60 * 1000;

/**
 * The key a pack's record is kept under: its slot index and its serial.
 * Serials are not unique in the field (uninitialised packs all report the
 * same unreadable one), so the serial alone would let one pack's record stand
 * in for another's. The serial keeps a pack swapped into the slot from
 * inheriting the previous pack's record.
 */
export function restKey(slotIndex: number, serial: string): string {
  return `${slotIndex}:${serial}`;
}

/** Where the records may live, in order of preference. */
export interface RestStoreLocation {
  dir: string;
  /** Create missing parent directories, or require the parent to exist. */
  createParents: boolean;
}

export const REST_STORE_FILE = "charge_scan.json";
export const KIOSK_STATE_DIR = "/var/lib/amperry-kiosk-local";

/**
 * Candidate directories for the records. The first one that can be written
 * is used. On a station the kiosk runs the CLI with neither XDG_STATE_HOME
 * set nor a writable ~/.local/state (~/.local belongs to root), so the
 * kiosk's own state directory comes before the home-directory fallbacks. It
 * is only used when it already exists: the CLI does not create it.
 */
export function restStoreLocations(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
  kioskStateDir: string = KIOSK_STATE_DIR
): RestStoreLocation[] {
  const locations: RestStoreLocation[] = [];
  const xdgState = env.XDG_STATE_HOME?.trim();
  if (xdgState) {
    locations.push({ dir: path.join(xdgState, "station-cli"), createParents: true });
  }
  locations.push(
    { dir: path.join(kioskStateDir, "station-cli"), createParents: false },
    { dir: path.join(home, ".local", "share", ".station-cli"), createParents: true },
    { dir: path.join(home, ".local", "state", "station-cli"), createParents: true }
  );
  return locations;
}

/** Candidate files; STATION_CLI_CHARGE_STATE_FILE replaces them all. */
export function restStorePaths(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
  kioskStateDir: string = KIOSK_STATE_DIR
): Array<{ file: string; createParents: boolean }> {
  const override = env.STATION_CLI_CHARGE_STATE_FILE?.trim();
  if (override) return [{ file: override, createParents: true }];
  return restStoreLocations(env, home, kioskStateDir).map((l) => ({
    file: path.join(l.dir, REST_STORE_FILE),
    createParents: l.createParents,
  }));
}

/** Reads the records. A missing or unreadable file is an empty store. */
export function loadRestStore(
  candidates: Array<{ file: string }> | string = restStorePaths()
): RestStore {
  const files =
    typeof candidates === "string" ? [candidates] : candidates.map((c) => c.file);
  const filePath = files.find((f) => fs.existsSync(f));
  if (filePath === undefined) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const store: RestStore = {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [serial, value] of Object.entries(parsed)) {
        const record = value as Partial<RestRecord> | null;
        if (
          record &&
          typeof record.armed === "boolean" &&
          Number.isFinite(record.restMv) &&
          Number.isFinite(record.restAtMs)
        ) {
          store[serial] = {
            armed: record.armed,
            restMv: record.restMv as number,
            restAtMs: record.restAtMs as number,
            armedAtMs: Number.isFinite(record.armedAtMs)
              ? (record.armedAtMs as number)
              : 0,
          };
        }
      }
    }
    return store;
  } catch {
    return {};
  }
}

function writeAtomically(
  store: RestStore,
  filePath: string,
  createParents: boolean
): void {
  const dir = path.dirname(filePath);
  if (createParents) {
    fs.mkdirSync(dir, { recursive: true });
  } else if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir); // throws when the parent is missing
  }
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store));
  fs.renameSync(tmp, filePath);
}

/**
 * Writes the records atomically (write + rename) to the first candidate that
 * accepts them, and returns the file written, or null. When none does, it
 * says so on stderr (stdout carries the JSON the kiosk parses): without the
 * file the armed-pack voltage rule does nothing, and that must not go
 * unnoticed again.
 */
export function saveRestStore(
  store: RestStore,
  candidates:
    | Array<{ file: string; createParents: boolean }>
    | string = restStorePaths()
): string | null {
  const list =
    typeof candidates === "string"
      ? [{ file: candidates, createParents: true }]
      : candidates;
  const failures: string[] = [];
  for (const { file, createParents } of list) {
    try {
      writeAtomically(store, file, createParents);
      debug.log(`charge scan state written to ${file}`);
      return file;
    } catch (e) {
      failures.push(`${file}: ${e instanceof Error ? e.message : e}`);
    }
  }
  console.error(
    "[charge_state] could not write the charge scan state; packs armed by " +
      "this scan will be judged on their live voltage next time. Set " +
      "STATION_CLI_CHARGE_STATE_FILE to a writable path. Tried: " +
      failures.join("; ")
  );
  return null;
}
