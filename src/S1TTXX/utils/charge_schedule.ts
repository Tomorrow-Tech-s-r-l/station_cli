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
  /** Wall-clock time in ms, for the under-voltage rotation. Default: now. */
  nowMs?: number;
}

/**
 * Which slot of one board (its index within the board) should charge after
 * this scan, or -1 for none. Every other docked pack gets CMD_SET_CHARGE=0.
 */
export function selectChargingSlot(
  boardSlots: ChargeCandidate[],
  options: ChargeScheduleOptions = { chargingEnabled: true }
): number {
  if (!options.chargingEnabled) return -1;

  // Which slot (if any) should charge. Only ONE powerbank per board can
  // charge at a time.
  //   Priority 1: a pack that is CHARGING and whose counter is still short
  //               of full keeps the charger.
  //   Priority 2: otherwise one PLUGGED_IN pack gets it. A pack whose known
  //               voltage is under FULL_REST_VOLTAGE_MV goes first, then the
  //               lowest counter level. No pack holds it for good: see below.
  //   Priority 3: otherwise an under-voltage pack in any other status.
  // Packs in PB_STATUS_IDLE (finished charging) are only reached by 3.
  let chargingSlotIndex = -1;

  // The one-per-board rule is enforced structurally: chargingSlotIndex
  // holds a single slot, so the constant is never read by the
  // selection logic. Assert the two agree, so raising the constant
  // above 1 fails loudly here instead of being silently ignored.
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
  // A pack whose known voltage is under DEEP_DISCHARGE_FLOOR_MV is never
  // armed here, by any rule, and one that is charging is released: charging
  // cells taken that low is an operator's decision, not a scan's.
  const docked = boardSlots.filter((slot) => {
    if (!slot.isPowerbankPresent || !slot.powerBankInfo) return false;
    const mv = slot.packVoltageMv ?? 0;
    return !(mv > 0 && mv < DEEP_DISCHARGE_FLOOR_MV);
  });

  // A pack reporting CHARGING may keep the slot, but not
  // unconditionally: re-confirming whichever slot reports CHARGING
  // with no ceiling, latch or timer lets a pack whose status is stuck
  // at CHARGING pin the board's only charging slot indefinitely and
  // starve the other five.
  //
  // Two independent release conditions, both computable from one poll
  // (this command is one-shot; there is no cross-run state to lean on):
  //   1. needsCharging — powerLevel < MAXIMUM_POWER_LEVEL.
  //   2. the coulomb counter has reached or passed the pack's own full
  //      anchor. On firmware without the ACR cap the integrator keeps
  //      climbing past totalCharge while the charger tops off a pack
  //      that is already full, so currentCharge >= totalCharge means
  //      "stop".
  const counterNeedsCharge = (slot: ChargeCandidate) => {
    if (!slot.needsCharging) return false;
    const currentCharge = parseInt(slot.powerBankInfo?.currentCharge) || 0;
    const totalCharge = parseInt(slot.powerBankInfo?.totalCharge) || 0;
    if (totalCharge > 0 && currentCharge >= totalCharge) return false;
    return true;
  };

  // The pack's own voltage says it is not full, whatever its counter claims.
  // Seen in the field: PLUGGED_IN at 15.67 V with the counter sitting on its
  // full anchor, charging at 1 A the moment it was armed by hand.
  const voltageNeedsCharge = (slot: ChargeCandidate) => {
    const mv = slot.packVoltageMv ?? 0;
    return mv > 0 && mv < FULL_REST_VOLTAGE_MV;
  };

  // Counter and voltage agree that the pack is full.
  const provenFull = (slot: ChargeCandidate) =>
    (slot.packVoltageMv ?? 0) >= FULL_REST_VOLTAGE_MV &&
    !counterNeedsCharge(slot);

  // Old pack firmware reads full on its counter (currentCharge >= its own,
  // wrong, totalCharge; powerLevel 100) while it still takes charge: seen in
  // the field, packs at 13725 against a full mark of 13593 charging at ~1 A.
  // The counter rule above released every such pack one scan after it went
  // CHARGING, and the charger moved on to packs that take nothing. A voltage
  // read while charging includes the charger's own and does not show the
  // pack full either. So a pack that reports CHARGING keeps the charger until
  // it stops reporting CHARGING (its charger reports full) or until
  // CHARGE_HOLD_MAX_MS after it was switched on, which still releases a pack
  // whose status is stuck. Without the charge scan state (armedForMs
  // unknown) the counter and voltage rules apply, as before.
  const chargingHold = (slot: ChargeCandidate) =>
    slot.armedForMs !== undefined &&
    slot.armedForMs >= 0 &&
    slot.armedForMs < CHARGE_HOLD_MAX_MS;

  // First, keep a powerbank that is charging AND still needs to be: by its
  // counter, by a voltage under FULL_REST_VOLTAGE_MV, or by the hold above.
  for (const slot of docked) {
    if (
      slot.powerBankInfo.status === PB_STATUS_CHARGING &&
      (counterNeedsCharge(slot) ||
        voltageNeedsCharge(slot) ||
        chargingHold(slot))
    ) {
      chargingSlotIndex = slot.slotIndex;
      break;
    }
  }

  // Priority 2. The pool is every PLUGGED_IN pack, plus a CHARGING pack that
  // priority 1 released on its counter while its voltage is still under
  // FULL_REST_VOLTAGE_MV (it stays armed for as long as it is picked here).
  //
  // Ranked by the percentage, not the raw counter: currentCharge is
  // a coulomb-counter value relative to each pack's OWN anchors, so
  // comparing it across packs is meaningless. Ranking on it let a
  // healthy pack at 10647 mAh (a few %) beat packs frozen at 11674
  // reading 0% every scan, which then never got a turn.
  //
  // The pick is the same on every scan within one turn of the clock and
  // moves on with it. A pack that answers its turn goes CHARGING and is kept
  // by priority 1; one that does not (a frozen counter, cells that take no
  // charge) is still PLUGGED_IN at the next turn, when another pack gets the
  // charger. Picking the same pack on every scan let one such pack hold a
  // board's charger for hours while the other five could have charged.
  //   - first choice: the packs whose voltage says they need charge, or with
  //     none of those the packs tied on the lowest level. Every turn when
  //     there are no others, else the even turns; taken in rotation.
  //   - the others, except those proven full: odd turns, in rotation, so a
  //     first choice that never responds cannot keep them out.
  if (chargingSlotIndex === -1) {
    // A pack full on its counter with no voltage reading has nothing to show
    // it needs charge but may still take some (seen in the field: such packs
    // took 1 A and up to 999 mAh when armed). On old pack firmware it goes
    // IDLE as soon as it is armed and PLUGGED_IN again once disarmed, and
    // each switch-on is a cycle written to its flash. It gets one switch-on
    // per turn: a pack that keeps taking charge reports CHARGING and is kept
    // by priority 1.
    const onceATurn = (slot: ChargeCandidate) =>
      slot.rearmBlocked === true &&
      (slot.packVoltageMv ?? 0) <= 0 &&
      !counterNeedsCharge(slot);
    const pool = docked.filter(
      (slot) =>
        !slot.holdOff &&
        !onceATurn(slot) &&
        (slot.powerBankInfo.status === PB_STATUS_PLUGGED_IN ||
        (slot.powerBankInfo.status === PB_STATUS_CHARGING &&
          voltageNeedsCharge(slot)))
    );
    const open = pool.filter((slot) => !provenFull(slot));
    const candidates = open.length > 0 ? open : pool;

    let first = candidates.filter(voltageNeedsCharge);
    if (first.length === 0) {
      const lowest = Math.min(...candidates.map((slot) => slot.powerLevel));
      first = candidates.filter((slot) => slot.powerLevel === lowest);
    }
    const others = candidates.filter((slot) => !first.includes(slot));

    if (others.length === 0) {
      if (first.length > 0) {
        chargingSlotIndex = first[turn % first.length].slotIndex;
      }
    } else {
      const group = turn % 2 === 1 ? others : first;
      chargingSlotIndex = group[Math.floor(turn / 2) % group.length].slotIndex;
    }
  }

  // Priority 3: the board's charger is idle. Give it to a pack whose voltage
  // says it is not full but whose status keeps it out of the two rules above
  // (CUTOFF, or IDLE on a counter that claims full). Such a pack never asks
  // for a turn by itself, so without this it sits docked and flat for ever.
  // CMD_SET_CHARGE drives the pack's charge pin directly, whatever its state
  // machine believes. It only ever takes a charger nothing else wants, and
  // several such packs take turns by the clock so one that never recovers
  // cannot keep the others waiting.
  if (chargingSlotIndex === -1) {
    const underVoltage = docked.filter(
      (slot) =>
        !slot.holdOff &&
        slot.powerBankInfo.status !== PB_STATUS_CHARGING &&
        slot.powerBankInfo.status !== PB_STATUS_PLUGGED_IN &&
        isUnderVoltage(slot.powerBankInfo.status, slot.packVoltageMv)
    );
    if (underVoltage.length > 0) {
      chargingSlotIndex = underVoltage[turn % underVoltage.length].slotIndex;
    }
  }

  return chargingSlotIndex;
}
