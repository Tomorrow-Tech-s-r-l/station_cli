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
  assert.equal(selectChargingSlot(board()), 1);
  assert.equal(selectChargingSlot(board(), { chargingEnabled: true }), 1);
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

test("an idle '100%' pack at 4 V gets the idle charger", () => {
  const b = [
    vpack(0, PB_STATUS_IDLE, 100, 16600),
    vpack(1, PB_STATUS_IDLE, 100, 4071),
    vpack(2, PB_STATUS_IDLE, 100, 16500),
  ];
  assert.equal(selectChargingSlot(b), 1);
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
    vpack(0, PB_STATUS_IDLE, 100, 4071),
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
    vpack(0, PB_STATUS_IDLE, 100, 4071),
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
  const b = [vpack(1, PB_STATUS_IDLE, 100, 4071)];
  assert.equal(selectChargingSlot(b, { chargingEnabled: false }), -1);
});
