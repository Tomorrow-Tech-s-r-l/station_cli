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
 * therefore remembers, per pack serial, whether it armed the pack on its last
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
  return resting.fresh || !previous
    ? { armed, restMv: resting.mv, restAtMs: nowMs }
    : { armed, restMv: previous.restMv, restAtMs: previous.restAtMs };
}

/** How long `slots` remembers a pack it no longer sees. */
export const REST_RECORD_KEEP_MS = 24 * 60 * 60 * 1000;

/** Where `slots` keeps the records. Override: STATION_CLI_CHARGE_STATE_FILE. */
export function restStorePath(): string {
  const override = process.env.STATION_CLI_CHARGE_STATE_FILE?.trim();
  if (override) return override;
  const stateHome =
    process.env.XDG_STATE_HOME?.trim() ||
    path.join(os.homedir(), ".local", "state");
  return path.join(stateHome, "station-cli", "charge_scan.json");
}

/** Reads the records. A missing or unreadable file is an empty store. */
export function loadRestStore(filePath: string = restStorePath()): RestStore {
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
          };
        }
      }
    }
    return store;
  } catch {
    return {};
  }
}

/** Writes the records atomically (write + rename), best-effort. */
export function saveRestStore(
  store: RestStore,
  filePath: string = restStorePath()
): void {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store));
    fs.renameSync(tmp, filePath);
  } catch (e) {
    debug.log(
      `could not persist charge scan state to ${filePath}: ` +
        (e instanceof Error ? e.message : e)
    );
  }
}
