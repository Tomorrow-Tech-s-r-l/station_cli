// Unit tests for the per-board charge selection `slots` runs after reading a
// board, and the operator's charging switch (`slots --no-charge`).
// Run with `npm test` (builds to dist/ first, then node --test).
const test = require("node:test");
const assert = require("node:assert/strict");

const { selectChargingSlot } = require("../../dist/S1TTXX/utils/charge_schedule");
const {
  PB_STATUS_CHARGING,
  PB_STATUS_PLUGGED_IN,
} = require("../../dist/utils/constants");

/** A docked pack at `powerLevel` % reporting `status`. */
function pack(slotIndex, status, powerLevel, currentCharge = 12000) {
  return {
    slotIndex,
    isPowerbankPresent: true,
    powerBankInfo: { status, currentCharge, totalCharge: 14125, cutoffCharge: 10625 },
    powerLevel,
    needsCharging: powerLevel < 100,
  };
}

const empty = (slotIndex) => ({
  slotIndex,
  isPowerbankPresent: false,
  powerBankInfo: null,
  powerLevel: 0,
  needsCharging: false,
});

const board = () => [
  pack(0, PB_STATUS_PLUGGED_IN, 80),
  pack(1, PB_STATUS_PLUGGED_IN, 20),
  empty(2),
  pack(3, PB_STATUS_PLUGGED_IN, 55),
  empty(4),
  empty(5),
];

test("charging on (default): arms the emptiest plugged-in pack", () => {
  // The emptiest pack has the even turns of the clock (see the rotation
  // tests below); with no clock given the default is the current time.
  assert.equal(selectChargingSlot(board(), { chargingEnabled: true, nowMs: 0 }), 1);
  assert.ok([0, 1, 3].includes(selectChargingSlot(board())));
});

test("charging on: a pack already charging keeps the board's slot", () => {
  const slots = board();
  slots[3] = pack(3, PB_STATUS_CHARGING, 55);
  assert.equal(selectChargingSlot(slots, { chargingEnabled: true }), 3);
});

test("charging off: no slot is armed, even one already charging", () => {
  const slots = board();
  slots[3] = pack(3, PB_STATUS_CHARGING, 55);
  assert.equal(selectChargingSlot(slots, { chargingEnabled: false }), -1);
});

test("charging off on an empty board arms nothing", () => {
  const slots = [0, 1, 2, 3, 4, 5].map(empty);
  assert.equal(selectChargingSlot(slots, { chargingEnabled: false }), -1);
  assert.equal(selectChargingSlot(slots, { chargingEnabled: true }), -1);
});

// --- Priority 3: under-voltage packs get an idle charger -------------------
const { VOLTAGE_RECOVERY_TURN_MS } = require("../../dist/utils/constants");
const PB_STATUS_IDLE = 1;
const PB_STATUS_CUTOFF = 5;

/** A docked pack with a voltage reading. */
function vpack(slotIndex, status, powerLevel, packVoltageMv) {
  return { ...pack(slotIndex, status, powerLevel, 14125), packVoltageMv };
}

test("a full board of healthy idle packs arms nothing, as before", () => {
  const b = [0, 1, 2, 3, 4, 5].map((i) => vpack(i, PB_STATUS_IDLE, 100, 16600));
  assert.equal(selectChargingSlot(b), -1);
});

test("idle packs with no voltage reading arm nothing, as before", () => {
  const b = [0, 1, 2].map((i) => vpack(i, PB_STATUS_IDLE, 100, 0));
  assert.equal(selectChargingSlot(b), -1);
});

test("an idle '100%' pack at 11 V gets the idle charger", () => {
  const b = [
    vpack(0, PB_STATUS_IDLE, 100, 16600),
    vpack(1, PB_STATUS_IDLE, 100, 11071),
    vpack(2, PB_STATUS_IDLE, 100, 16500),
  ];
  assert.equal(selectChargingSlot(b), 1);
});

// --- Deep-discharge floor -------------------------------------------------
const { DEEP_DISCHARGE_FLOOR_MV } = require("../../dist/utils/constants");

test("a pack under the deep-discharge floor is never armed, by any rule", () => {
  const deep = DEEP_DISCHARGE_FLOOR_MV - 1;
  // Priority 3: the only pack that needs charge sits at 4 V.
  assert.equal(selectChargingSlot([vpack(1, PB_STATUS_IDLE, 100, 4071)]), -1);
  assert.equal(selectChargingSlot([vpack(1, PB_STATUS_CUTOFF, 59, deep)]), -1);
  // Priority 2: plugged in, lowest on the counter and on voltage.
  const b = [vpack(0, PB_STATUS_PLUGGED_IN, 0, 3600), vpack(2, PB_STATUS_PLUGGED_IN, 100, 16600)];
  for (let t = 0; t < 4; t++) {
    assert.equal(
      selectChargingSlot(b, { chargingEnabled: true, nowMs: t * VOLTAGE_RECOVERY_TURN_MS + 1 }),
      2
    );
  }
  // Priority 1: a charging pack that reads under the floor is released.
  assert.equal(selectChargingSlot([vpack(3, PB_STATUS_CHARGING, 40, 8508)]), -1);
});

test("at the deep-discharge floor and with no voltage, packs are charged as before", () => {
  assert.equal(selectChargingSlot([vpack(1, PB_STATUS_IDLE, 100, DEEP_DISCHARGE_FLOOR_MV)]), 1);
  assert.equal(selectChargingSlot([vpack(4, PB_STATUS_CUTOFF, 59, 0)]), 4);
});

test("a cutoff pack with no voltage reading gets the idle charger", () => {
  const b = [vpack(0, PB_STATUS_IDLE, 100, 16600), vpack(4, PB_STATUS_CUTOFF, 59, 0)];
  assert.equal(selectChargingSlot(b), 4);
});

test("an idle pack that claims full at 15.7 V gets the idle charger", () => {
  const b = [vpack(0, PB_STATUS_IDLE, 100, 16600), vpack(5, PB_STATUS_IDLE, 100, 15682)];
  assert.equal(selectChargingSlot(b), 5);
});

test("a plugged-in or charging pack always goes first", () => {
  const b = [
    vpack(0, PB_STATUS_IDLE, 100, 11071),
    { ...pack(1, PB_STATUS_PLUGGED_IN, 40), packVoltageMv: 15000 },
  ];
  assert.equal(selectChargingSlot(b), 1);
  const c = [
    vpack(0, PB_STATUS_CUTOFF, 59, 0),
    { ...pack(1, PB_STATUS_CHARGING, 70), packVoltageMv: 16000 },
  ];
  assert.equal(selectChargingSlot(c), 1);
});

test("several under-voltage packs take turns by the clock", () => {
  const b = [
    vpack(0, PB_STATUS_IDLE, 100, 11071),
    vpack(2, PB_STATUS_CUTOFF, 59, 0),
    vpack(3, PB_STATUS_IDLE, 100, 16600),
  ];
  const at = (turn) =>
    selectChargingSlot(b, { chargingEnabled: true, nowMs: turn * VOLTAGE_RECOVERY_TURN_MS + 1 });
  assert.equal(at(0), 0);
  assert.equal(at(1), 2);
  assert.equal(at(2), 0);
  // Stable within one turn.
  assert.equal(
    selectChargingSlot(b, { chargingEnabled: true, nowMs: VOLTAGE_RECOVERY_TURN_MS - 1 }),
    0
  );
});

test("charging switched off arms no under-voltage pack either", () => {
  const b = [vpack(1, PB_STATUS_IDLE, 100, 11071)];
  assert.equal(selectChargingSlot(b, { chargingEnabled: false }), -1);
});

// --- Priority 2: no pack holds the charger for good ------------------------
const at = (b, turn) =>
  selectChargingSlot(b, { chargingEnabled: true, nowMs: turn * VOLTAGE_RECOVERY_TURN_MS + 1 });

test("plugged-in packs tied on level take turns by the clock", () => {
  // Old pack firmware: full packs stay PLUGGED_IN. Slot 2 has the lowest raw
  // counter, which used to win every scan.
  const b = [
    pack(0, PB_STATUS_PLUGGED_IN, 100, 14125),
    pack(2, PB_STATUS_PLUGGED_IN, 100, 11675),
    pack(5, PB_STATUS_PLUGGED_IN, 100, 14125),
  ];
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((t) => at(b, t)), [0, 2, 5, 0, 2, 5]);
  // Stable within one turn.
  assert.equal(
    selectChargingSlot(b, { chargingEnabled: true, nowMs: 2 * VOLTAGE_RECOVERY_TURN_MS - 1 }),
    2
  );
});

test("a frozen pack that reads lowest does not hold the charger", () => {
  // Slot 1 reads 0% on every scan and never leaves PLUGGED_IN.
  const b = [
    pack(0, PB_STATUS_PLUGGED_IN, 100, 14125),
    pack(1, PB_STATUS_PLUGGED_IN, 0, 10625),
    pack(3, PB_STATUS_PLUGGED_IN, 60, 12725),
  ];
  assert.deepEqual([0, 1, 2, 3].map((t) => at(b, t)), [1, 0, 1, 3]);
  // Once another pack answers its turn it is CHARGING and keeps the charger.
  b[2] = pack(3, PB_STATUS_CHARGING, 60, 12725);
  assert.deepEqual([0, 1, 2, 3].map((t) => at(b, t)), [3, 3, 3, 3]);
});

test("an under-voltage plugged-in pack wins and keeps the charger until 16.0 V", () => {
  // Counter on its full anchor at 15.67 V, next to packs that are really full
  // and one that reads lower on the counter but shows no voltage problem.
  const full = (i) => ({ ...pack(i, PB_STATUS_PLUGGED_IN, 100, 14125), packVoltageMv: 16600 });
  const b = [
    full(0),
    { ...pack(1, PB_STATUS_PLUGGED_IN, 100, 14125), packVoltageMv: 15670 },
    full(2),
  ];
  for (const t of [0, 1, 2, 3]) assert.equal(at(b, t), 1, `plugged in, turn ${t}`);

  // Armed: CHARGING with the counter still at full. It keeps the slot.
  b[1] = { ...pack(1, PB_STATUS_CHARGING, 100, 14125), packVoltageMv: 15970 };
  for (const t of [0, 1, 2, 3]) assert.equal(at(b, t), 1, `charging, turn ${t}`);

  // At 16.0 V it lets go, and the other two take turns as before.
  b[1] = { ...pack(1, PB_STATUS_CHARGING, 100, 14125), packVoltageMv: 16000 };
  assert.deepEqual([0, 1, 2, 3].map((t) => at(b, t)), [0, 2, 0, 2]);
});

test("an under-voltage pack goes before a lower counter, but not every turn", () => {
  // Slot 4 reads lower on the counter and reports no voltage: it may need
  // charge too, so the under-voltage pack shares the clock with it.
  const b = [
    { ...pack(1, PB_STATUS_PLUGGED_IN, 100, 14125), packVoltageMv: 15670 },
    pack(4, PB_STATUS_PLUGGED_IN, 40, 12025),
  ];
  assert.deepEqual([0, 1, 2, 3].map((t) => at(b, t)), [1, 4, 1, 4]);
});

// --- Once-a-turn switch-on for full packs with no voltage -------------------
test("a blocked full no-voltage pack is skipped; the charger goes to another pack", () => {
  const blocked = { ...pack(1, PB_STATUS_PLUGGED_IN, 100, 14125), packVoltageMv: 0, rearmBlocked: true };
  const other = { ...pack(4, PB_STATUS_PLUGGED_IN, 100, 14125), packVoltageMv: 0 };
  for (let t = 0; t < 4; t++) {
    assert.equal(
      selectChargingSlot([blocked, other], { chargingEnabled: true, nowMs: t * VOLTAGE_RECOVERY_TURN_MS + 1 }),
      4
    );
  }
  // Alone on its board, it leaves the charger idle until its turn comes round.
  assert.equal(selectChargingSlot([blocked]), -1);
});

test("the once-a-turn rule leaves packs that show a need for charge alone", () => {
  // Counter below full: it asks for charge itself.
  const counting = { ...pack(1, PB_STATUS_PLUGGED_IN, 70, 13075), packVoltageMv: 0, rearmBlocked: true };
  assert.equal(selectChargingSlot([counting]), 1);
  // A voltage under 16.0 V: the voltage rules decide.
  const low = { ...pack(2, PB_STATUS_PLUGGED_IN, 100, 14125), packVoltageMv: 15600, rearmBlocked: true };
  assert.equal(selectChargingSlot([low]), 2);
  // Charging: priority 1 keeps it whatever the record says.
  const charging = { ...pack(3, PB_STATUS_CHARGING, 90, 13775), packVoltageMv: 0, rearmBlocked: true };
  assert.equal(selectChargingSlot([charging]), 3);
});

// --- Priority 1: a charging pack keeps the charger ---------------------------
const { CHARGE_HOLD_MAX_MS } = require("../../dist/utils/constants");

test("a CHARGING pack whose counter reads full is kept while the hold lasts", () => {
  const charging = { ...pack(1, PB_STATUS_CHARGING, 100, 13725), packVoltageMv: 0 };
  charging.powerBankInfo.totalCharge = 13593;
  const waiting = { ...pack(4, PB_STATUS_PLUGGED_IN, 0, 10625), packVoltageMv: 0 };
  // Armed 5 minutes ago: kept.
  assert.equal(selectChargingSlot([{ ...charging, armedForMs: 5 * 60_000 }, waiting]), 1);
  // At the cap: released to the waiting pack.
  assert.equal(selectChargingSlot([{ ...charging, armedForMs: CHARGE_HOLD_MAX_MS }, waiting]), 4);
  // No state (armed time unknown): the counter rule decides, as in 0.5.8.
  assert.equal(selectChargingSlot([charging, waiting]), 4);
});

test("the hold never keeps a pack that is not CHARGING or is under the floor", () => {
  const plugged = { ...pack(1, PB_STATUS_PLUGGED_IN, 100, 14125), packVoltageMv: 0, armedForMs: 60_000 };
  const waiting = { ...pack(4, PB_STATUS_PLUGGED_IN, 0, 10625), packVoltageMv: 0 };
  // Not CHARGING: priority 2 decides (the lower level wins on turn 0).
  assert.equal(selectChargingSlot([plugged, waiting], { chargingEnabled: true, nowMs: 1 }), 4);
  // Under the deep-discharge floor: never armed.
  const deep = { ...pack(2, PB_STATUS_CHARGING, 40, 12025), packVoltageMv: 8000, armedForMs: 60_000 };
  assert.equal(selectChargingSlot([deep]), -1);
});
