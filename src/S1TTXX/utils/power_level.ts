import {
  PB_STATUS_CHARGING,
  PB_STATUS_CUTOFF,
  LOW_VOLTAGE_THRESHOLD_MV,
  FULL_REST_VOLTAGE_MV,
} from "../../utils/constants";
import {
  BatteryChargeParams,
  DEFAULT_CHARGE_PERCENT,
  isUnprovenFull,
} from "./battery_info";

/**
 * Calculates the reported power level percentage. This is the number the
 * fleet sees: the powerbank ships raw mAh and the station relays them without
 * arithmetic, so no percentage exists anywhere upstream of here.
 *
 * The base measurement mirrors the powerbank's own SoC block (see
 * P1TT2C-firmware/App/Src/modules/charge_module.c): the same integer-division
 * order, multiplying by 100 before dividing, and the same flooring of both
 * differences at zero so an inverted anchor pair cannot produce a negative
 * denominator. The denominator is the calibrated span
 * totalCharge - cutoffCharge in every state.
 * @param currentCharge Current charge value (LTC2943_Status.acr_mAh on the powerbank)
 * @param totalCharge Total charge value (flashData.totalCap on the powerbank)
 * @param cutoffCharge Cutoff charge value (flashData.cutoffCap on the powerbank)
 * @returns Power level percentage, clamped to [0, 100]. An out-of-range raw
 *          value is logged to stderr before clamping.
 */
export function calculatePowerLevel(
  currentCharge: number | string | undefined,
  totalCharge: number | string | undefined,
  cutoffCharge: number | string | undefined = 0
): number {
  const totalCap = parseInt(String(totalCharge)) || 0;
  const currentCap = parseInt(String(currentCharge)) || 0;
  const cutoffCap = parseInt(String(cutoffCharge)) || 0;

  // measuredCap = (acr_mAh > cutoffCap) ? acr_mAh - cutoffCap : 0;
  const measuredCap = currentCap > cutoffCap ? currentCap - cutoffCap : 0;
  // prevCap = totalCap - cutoffCap;
  const prevCap = totalCap - cutoffCap;

  // soc = 100 * measuredCap / prevCap; (guarded against prevCap <= 0,
  // which the firmware doesn't need to guard against but JS should)
  const raw = prevCap > 0 ? Math.trunc((100 * measuredCap) / prevCap) : 0;

  // Clamp to [0, 100]. This is the percentage consumers read: the powerbank
  // ships raw mAh and the station relays them untouched, so whatever clamping
  // the pack does on-device never reaches this value.
  //
  // The clamp is a rail, not the computation: a pack whose firmware holds the
  // coulomb counter at the full anchor while CHARGED cannot exceed 100 here.
  // The rail covers packs running firmware without that cap, and it logs
  // rather than silently hiding the overshoot.
  //
  // prevCap above is a *signed* JS number: an inverted anchor pair (cutoffCap
  // greater than totalCap) makes it negative, the prevCap > 0 guard
  // returns 0, and a full pack reports 0%. Keep both the guard and the clamp;
  // dropping either turns that case into a negative percentage.
  if (raw > 100 || raw < 0) {
    console.error(
      `[power_level] SoC out of range, clamping: raw=${raw} ` +
        `current=${currentCap} total=${totalCap} cutoff=${cutoffCap}`
    );
  }
  return Math.max(0, Math.min(100, raw));
}

/**
 * Detects a low-voltage condition on a docked powerbank so the kiosk can warn
 * the operator. True when the firmware reports PB_STATUS_CUTOFF, or when the
 * LTC2943 pack voltage is known (> 0) and below the cutoff threshold.
 *
 * Such a pack is published at 0% (reportedPowerLevel) and gets a board's
 * charger when nothing else needs it (selectChargingSlot, priority 3). To
 * charge it at once, use `station_cli charge -i <index> -e true`.
 *
 * @param status Raw powerbank firmware status byte (PB_STATUS_*).
 * @param packVoltageMv Pack voltage in mV (0 = unknown / firmware too old).
 * @returns true when the pack has a low-voltage issue.
 */
export function isLowVoltage(
  status: number | undefined,
  packVoltageMv: number | undefined
): boolean {
  const mv = packVoltageMv ?? 0;
  return (
    status === PB_STATUS_CUTOFF ||
    (mv > 0 && mv < LOW_VOLTAGE_THRESHOLD_MV)
  );
}

/**
 * True when the pack's own voltage says it is not full: it reports CUTOFF, or
 * a known voltage below what a rested full pack shows. Unknown voltage (0)
 * proves nothing either way.
 *
 * @param status Raw powerbank firmware status byte (PB_STATUS_*).
 * @param packVoltageMv Pack voltage in mV (0 = unknown / firmware too old).
 */
export function isUnderVoltage(
  status: number | undefined,
  packVoltageMv: number | undefined
): boolean {
  const mv = packVoltageMv ?? 0;
  return status === PB_STATUS_CUTOFF || (mv > 0 && mv < FULL_REST_VOLTAGE_MV);
}

/**
 * The percentage published for a docked pack: what the kiosk shows and what
 * the cloud rents on. `counterLevel` (calculatePowerLevel) stays the number
 * charge arbitration ranks on; this only refuses to publish a level the pack's
 * other readings contradict:
 *
 *   - a full claim nothing backs up (isUnprovenFull)            -> 0
 *   - a low-voltage pack (CUTOFF, or a known voltage < 12.0 V)  -> 0
 *   - still taking charge, and no voltage to check it against    -> at most
 *     DEFAULT_CHARGE_PERCENT. A pack that leaves CUTOFF resumes its counter
 *     where it stopped (seen in the field: three packs back at 61% within
 *     minutes of their first charge turn, with almost nothing in the cells),
 *     and without a voltage nothing tells it apart from a pack that really
 *     is at 61%. The pack is published at its counter level again as soon
 *     as the charger finishes.
 *   - a known voltage under FULL_REST_VOLTAGE_MV                -> at most the
 *     share of the 12.0 V..16.0 V span that voltage covers
 *
 * It never raises a level, and a pack at or above FULL_REST_VOLTAGE_MV, or
 * one that reports no voltage and is not caught by the rules above, is
 * published exactly as before.
 *
 * @param counterLevel Level from calculatePowerLevel, 0..100.
 * @param info Charge parameters and status as reported by CMD_STATUS.
 * @param packVoltageMv Pack voltage in mV (0 = unknown / firmware too old).
 */
export function reportedPowerLevel(
  counterLevel: number,
  info: (Partial<BatteryChargeParams> & { status?: number }) | null | undefined,
  packVoltageMv: number | undefined
): number {
  const mv = packVoltageMv ?? 0;
  if (isUnprovenFull(info, mv)) return 0;
  if (isLowVoltage(info?.status, mv)) return 0;
  if (mv <= 0 && info?.status === PB_STATUS_CHARGING) {
    return Math.min(counterLevel, DEFAULT_CHARGE_PERCENT);
  }
  if (mv > 0 && mv < FULL_REST_VOLTAGE_MV) {
    const ceiling = Math.trunc(
      (100 * (mv - LOW_VOLTAGE_THRESHOLD_MV)) /
        (FULL_REST_VOLTAGE_MV - LOW_VOLTAGE_THRESHOLD_MV)
    );
    return Math.max(0, Math.min(counterLevel, ceiling));
  }
  return counterLevel;
}
