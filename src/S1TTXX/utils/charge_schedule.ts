import {
  CHARGE_HOLD_MAX_MS,
  DEEP_DISCHARGE_FLOOR_MV,
  FULL_REST_VOLTAGE_MV,
  MAXIMUM_POWERBANK_TO_CHARGE_PER_BOARD,
  PB_STATUS_CHARGING,
  PB_STATUS_PLUGGED_IN,
  VOLTAGE_RECOVERY_TURN_MS,
} from "../../utils/constants";
import { isUnderVoltage } from "./power_level";

/** One slot of one board, as `slots` sees it after reading the board. */
export interface ChargeCandidate {
  slotIndex: number;
  isPowerbankPresent: boolean;
  /** The pack's CMD_STATUS reply (status, currentCharge, totalCharge, ...). */
  powerBankInfo: any;
  powerLevel: number;
  packVoltageMv?: number;
  needsCharging: boolean;
  /**
   * Leave this pack unarmed for this scan, so the next one reads its voltage
   * with the charger off (see rest_voltage.ts). A pack that reports CHARGING
   * and still needs charge keeps the charger regardless.
   */
  holdOff?: boolean;
  /**
   * Switching this pack on now would be its second switch-on within one turn
   * (see rearmBlocked in rest_voltage.ts). Only consulted for a pack with no
   * voltage reading whose counter reads full: see priority 2.
   */
  rearmBlocked?: boolean;
  /**
   * How long this pack has been armed without a break, in ms, as recorded by
   * the charge scan state (rest_voltage.ts). Undefined when not known: no
   * state, or the last scan did not arm it.
   */
  armedForMs?: number;
}

export interface ChargeScheduleOptions {
  /**
   * False when the operator switched charging off for this station
   * (`slots --no-charge`, driven by the kiosk's `chargingEnabled` setting).
   * No slot is armed, so the caller sends CMD_SET_CHARGE=0 to every docked
   * pack: the pack charger stays off until the host arms it, so this stops
   * all charging on the board within one scan.
   */
  chargingEnabled: boolean;
  /** Wall-clock time in ms, for the turn rotation. Default: now. */
  nowMs?: number;
}

/** "No slot": what each priority returns when it has nobody to arm. */
const NONE = -1;

// ---------------------------------------------------------------------------
// What a single pack's readings say. Each predicate looks at one candidate.
// ---------------------------------------------------------------------------

const voltageOf = (slot: ChargeCandidate) => slot.packVoltageMv ?? 0;

/**
 * Known voltage under DEEP_DISCHARGE_FLOOR_MV. Such a pack is never armed by
 * a scan, by any rule, and one that is charging is released: charging cells
 * taken that low is an operator's decision, not a scan's.
 */
function isTooDeepToCharge(slot: ChargeCandidate): boolean {
  const mv = voltageOf(slot);
  return mv > 0 && mv < DEEP_DISCHARGE_FLOOR_MV;
}

/**
 * The coulomb counter says the pack is short of full: its level is under
 * MAXIMUM_POWER_LEVEL and the counter has not reached the pack's own full
 * anchor. On firmware without the ACR cap the integrator keeps climbing past
 * totalCharge while the charger tops off a pack that is already full, so
 * currentCharge >= totalCharge means "full" here.
 */
function counterNeedsCharge(slot: ChargeCandidate): boolean {
  if (!slot.needsCharging) return false;
  const currentCharge = parseInt(slot.powerBankInfo?.currentCharge) || 0;
  const totalCharge = parseInt(slot.powerBankInfo?.totalCharge) || 0;
  return !(totalCharge > 0 && currentCharge >= totalCharge);
}

/**
 * The pack's own voltage says it is not full, whatever its counter claims.
 * Seen in the field: PLUGGED_IN at 15.67 V with the counter sitting on its
 * full anchor, charging at 1 A the moment it was armed by hand.
 */
function voltageNeedsCharge(slot: ChargeCandidate): boolean {
  const mv = voltageOf(slot);
  return mv > 0 && mv < FULL_REST_VOLTAGE_MV;
}

/** Counter and voltage agree that the pack is full. */
function isProvenFull(slot: ChargeCandidate): boolean {
  return voltageOf(slot) >= FULL_REST_VOLTAGE_MV && !counterNeedsCharge(slot);
}

/**
 * The pack was switched on less than CHARGE_HOLD_MAX_MS ago and has stayed
 * armed since (known only from the charge scan state).
 *
 * Old pack firmware reads full on its counter (currentCharge >= its own,
 * wrong, totalCharge; powerLevel 100) while it still takes charge: seen in
 * the field, packs at 13725 against a full mark of 13593 charging at ~1 A.
 * The counter alone released every such pack one scan after it went
 * CHARGING, and the charger moved on to packs that take nothing. A voltage
 * read while charging includes the charger's own and does not show the pack
 * full either. The hold keeps a CHARGING pack until it stops reporting
 * CHARGING (its charger reports full); the cap still releases a pack whose
 * status is stuck at CHARGING.
 */
function isWithinChargingHold(slot: ChargeCandidate): boolean {
  return (
    slot.armedForMs !== undefined &&
    slot.armedForMs >= 0 &&
    slot.armedForMs < CHARGE_HOLD_MAX_MS
  );
}

/**
 * A pack full on its counter with no voltage reading that was switched on
 * within the last turn, and is not armed now.
 *
 * Such a pack has nothing to show it needs charge but may still take some
 * (seen in the field: packs like this took 1 A and up to 999 mAh when
 * armed). On old pack firmware it goes IDLE as soon as it is armed and
 * PLUGGED_IN again once disarmed, and each switch-on writes a charge cycle to
 * its flash; arming it on every PLUGGED_IN read did so every other scan. It
 * gets one switch-on per turn: a pack that keeps taking charge reports
 * CHARGING and is kept by priority 1.
 */
function isLimitedToOneSwitchOnPerTurn(slot: ChargeCandidate): boolean {
  return (
    slot.rearmBlocked === true &&
    voltageOf(slot) <= 0 &&
    !counterNeedsCharge(slot)
  );
}

// ---------------------------------------------------------------------------
// The three priorities. Each returns the slot to arm, or NONE.
// ---------------------------------------------------------------------------

/**
 * Priority 1: a pack that reports CHARGING keeps the charger while it still
 * needs charge: by its counter, by a voltage under FULL_REST_VOLTAGE_MV, or
 * by the charging hold.
 *
 * Not unconditionally: re-confirming whichever slot reports CHARGING with no
 * ceiling lets a pack whose status is stuck at CHARGING pin the board's only
 * charger and starve the other five. Without the charge scan state the hold
 * is unknown and only the counter and voltage can keep a pack, as before
 * the hold existed.
 */
function keepChargingPack(docked: ChargeCandidate[]): number {
  const kept = docked.find(
    (slot) =>
      slot.powerBankInfo.status === PB_STATUS_CHARGING &&
      (counterNeedsCharge(slot) ||
        voltageNeedsCharge(slot) ||
        isWithinChargingHold(slot))
  );
  return kept ? kept.slotIndex : NONE;
}

/**
 * Priority 2: one PLUGGED_IN pack gets the charger, by turns of the clock.
 *
 * Ranked by the percentage, not the raw counter: currentCharge is a
 * coulomb-counter value relative to each pack's OWN anchors, so comparing it
 * across packs is meaningless. Ranking on it let a healthy pack at 10647 mAh
 * (a few %) beat packs frozen at 11674 reading 0% every scan, which then
 * never got a turn.
 *
 * The pick is the same on every scan within one turn and moves on with it. A
 * pack that answers its turn goes CHARGING and is kept by priority 1; one
 * that does not (a frozen counter, cells that take no charge) is still
 * PLUGGED_IN at the next turn, when another pack gets the charger. Picking
 * the same pack on every scan let one such pack hold a board's charger for
 * hours while the other five could have charged.
 *   - first choice: the packs whose voltage says they need charge, or with
 *     none of those the packs tied on the lowest level. Every turn when
 *     there are no others, else the even turns; taken in rotation.
 *   - the others, except those proven full: odd turns, in rotation, so a
 *     first choice that never responds cannot keep them out.
 *
 * (A CHARGING pack whose voltage is under FULL_REST_VOLTAGE_MV is always
 * kept by priority 1, so only PLUGGED_IN packs reach this pool.)
 */
function pickPluggedInPack(docked: ChargeCandidate[], turn: number): number {
  const pool = docked.filter(
    (slot) =>
      slot.powerBankInfo.status === PB_STATUS_PLUGGED_IN &&
      !slot.holdOff &&
      !isLimitedToOneSwitchOnPerTurn(slot)
  );
  if (pool.length === 0) return NONE;

  const notProvenFull = pool.filter((slot) => !isProvenFull(slot));
  const candidates = notProvenFull.length > 0 ? notProvenFull : pool;

  let first = candidates.filter(voltageNeedsCharge);
  if (first.length === 0) {
    const lowest = Math.min(...candidates.map((slot) => slot.powerLevel));
    first = candidates.filter((slot) => slot.powerLevel === lowest);
  }
  const others = candidates.filter((slot) => !first.includes(slot));

  if (others.length === 0) {
    return first[turn % first.length].slotIndex;
  }
  const group = turn % 2 === 1 ? others : first;
  return group[Math.floor(turn / 2) % group.length].slotIndex;
}

/**
 * Priority 3: the board's charger is idle. Give it to a pack whose voltage
 * says it is not full but whose status keeps it out of the two rules above
 * (CUTOFF, or IDLE on a counter that claims full). Such a pack never asks
 * for a turn by itself, so without this it sits docked and flat for ever.
 * CMD_SET_CHARGE drives the pack's charge pin directly, whatever its state
 * machine believes. It only ever takes a charger nothing else wants, and
 * several such packs take turns by the clock so one that never recovers
 * cannot keep the others waiting.
 */
function pickUnderVoltagePack(docked: ChargeCandidate[], turn: number): number {
  const underVoltage = docked.filter(
    (slot) =>
      !slot.holdOff &&
      slot.powerBankInfo.status !== PB_STATUS_CHARGING &&
      slot.powerBankInfo.status !== PB_STATUS_PLUGGED_IN &&
      isUnderVoltage(slot.powerBankInfo.status, slot.packVoltageMv)
  );
  if (underVoltage.length === 0) return NONE;
  return underVoltage[turn % underVoltage.length].slotIndex;
}

/**
 * Which slot of one board (its index within the board) should charge after
 * this scan, or -1 for none. Every other docked pack gets CMD_SET_CHARGE=0.
 *
 * Only one pack per board charges at a time. The first priority that names a
 * pack wins:
 *   1. a CHARGING pack that still needs charge keeps the charger
 *      (keepChargingPack);
 *   2. otherwise a PLUGGED_IN pack, by turns of the clock
 *      (pickPluggedInPack);
 *   3. otherwise an under-voltage pack in any other status, by turns
 *      (pickUnderVoltagePack).
 * A pack under DEEP_DISCHARGE_FLOOR_MV is never armed, and PB_STATUS_IDLE
 * packs (finished charging) are only reached by priority 3.
 */
export function selectChargingSlot(
  boardSlots: ChargeCandidate[],
  options: ChargeScheduleOptions = { chargingEnabled: true }
): number {
  if (!options.chargingEnabled) return NONE;

  // The one-per-board rule is enforced structurally: a single slot index is
  // returned, so the constant is never read by the selection logic. Assert
  // the two agree, so raising the constant above 1 fails loudly here instead
  // of being silently ignored.
  if (MAXIMUM_POWERBANK_TO_CHARGE_PER_BOARD !== 1) {
    throw new Error(
      "MAXIMUM_POWERBANK_TO_CHARGE_PER_BOARD is " +
        MAXIMUM_POWERBANK_TO_CHARGE_PER_BOARD +
        " but the selection logic below can only arm one slot per board"
    );
  }

  const turn = Math.floor(
    (options.nowMs ?? Date.now()) / VOLTAGE_RECOVERY_TURN_MS
  );
  const docked = boardSlots.filter(
    (slot) =>
      slot.isPowerbankPresent && slot.powerBankInfo && !isTooDeepToCharge(slot)
  );

  for (const pick of [
    () => keepChargingPack(docked),
    () => pickPluggedInPack(docked, turn),
    () => pickUnderVoltagePack(docked, turn),
  ]) {
    const slotIndex = pick();
    if (slotIndex !== NONE) return slotIndex;
  }
  return NONE;
}
