// Unit tests for the voltage `slots` judges a pack on: a reading taken while
// the pack's charger is armed may be the charger rail, not the cells.
// Run with `npm test` (builds to dist/ first, then node --test).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  restingVoltage,
  nextRestRecord,
  loadRestStore,
  saveRestStore,
} = require("../../dist/S1TTXX/utils/rest_voltage");
const { selectChargingSlot } = require("../../dist/S1TTXX/utils/charge_schedule");
const {
  calculatePowerLevel,
  reportedPowerLevel,
} = require("../../dist/S1TTXX/utils/power_level");
const { VOLTAGE_RECOVERY_TURN_MS } = require("../../dist/utils/constants");

const IDLE = 1;
const PLUGGED_IN = 2;
const CHARGING = 3;
const SCAN_MS = 2 * 60 * 1000;

/**
 * One `slots` scan of a board holding a single pack, as cli.ts does it:
 * returns what is published and whether the pack is left armed.
 */
function scan(store, serial, read, nowMs) {
  const info = {
    serial,
    status: read.status,
    currentCharge: read.current,
    totalCharge: read.total,
    cutoffCharge: 10625,
  };
  const resting = restingVoltage(read.mv, read.status, store[serial], nowMs);
  const counterLevel = calculatePowerLevel(read.current, read.total, 10625);
  const armed =
    selectChargingSlot(
      [
        {
          slotIndex: 0,
          isPowerbankPresent: true,
          powerBankInfo: info,
          powerLevel: counterLevel,
          packVoltageMv: resting.mv,
          needsCharging: counterLevel < 100,
          holdOff: resting.holdOff,
        },
      ],
      { chargingEnabled: true, nowMs }
    ) === 0;
  store[serial] = nextRestRecord(resting, store[serial], armed, nowMs);
  return {
    level: reportedPowerLevel(counterLevel, info, resting.mv),
    mv: resting.mv,
    armed,
  };
}

test("the field's dead pack (4-8 V) is never armed and stays at 0", () => {
  // Field samples with the charger off. Under the deep-discharge floor the
  // pack is left for an operator, so it is never armed and never reads the
  // charger rail.
  const off = [
    { status: PLUGGED_IN, mv: 8508, current: 10625, total: 14125 },
    { status: PLUGGED_IN, mv: 8327, current: 10625, total: 14125 },
    { status: IDLE, mv: 4190, current: 14125, total: 14125 },
  ];
  const store = {};
  for (let i = 0; i < 30; i++) {
    const result = scan(store, "PB0001", off[i % 3], i * SCAN_MS);
    assert.deepEqual(result, { level: 0, mv: off[i % 3].mv, armed: false }, `scan ${i}`);
  }
});

test("a pack that reads the charger rail when armed stays at 0", () => {
  // Same behaviour as the field's dead packs, above the floor: ~11 V with
  // the charger off, the rail (~16.8 V) with it on.
  const off = [
    { status: PLUGGED_IN, mv: 11508, current: 10625, total: 14125 },
    { status: PLUGGED_IN, mv: 11327, current: 10625, total: 14125 },
    { status: IDLE, mv: 10190, current: 14125, total: 14125 },
  ];
  const on = [
    { status: IDLE, mv: 16945, current: 14125, total: 14125 },
    { status: IDLE, mv: 16853, current: 14125, total: 14125 },
    { status: IDLE, mv: 16595, current: 14125, total: 14125 },
  ];
  const store = {};
  let armed = false;
  let restScans = 0;
  for (let i = 0; i < 60; i++) {
    const read = (armed ? on : off)[i % 3];
    const result = scan(store, "PB0001", read, i * SCAN_MS);
    assert.equal(result.level, 0, `scan ${i}`);
    assert.ok(result.mv < 12000, `scan ${i}: judged on ${result.mv} mV`);
    if (!armed) restScans++;
    armed = result.armed;
  }
  // It is charged nearly all the time, and re-read with the charger off about
  // once per turn of the clock.
  assert.ok(restScans >= 4 && restScans <= 8, `rest scans: ${restScans}`);
});

test("a healthy full pack is not held back by being armed", () => {
  const store = {};
  const full = { status: PLUGGED_IN, mv: 16600, current: 14125, total: 14125 };
  const armedRead = { ...full, mv: 16810 };
  let armed = false;
  for (let i = 0; i < 30; i++) {
    const result = scan(store, "PB0002", armed ? armedRead : full, i * SCAN_MS);
    assert.equal(result.level, 100, `scan ${i}`);
    armed = result.armed;
  }
});

test("a pack that recovers is published once it reads full with the charger off", () => {
  const store = {};
  const t = (n) => n * SCAN_MS;
  const low = { status: IDLE, mv: 15200, current: 14125, total: 14125 };
  assert.equal(scan(store, "PB0003", low, t(0)).armed, true);
  // Armed: the reading is not trusted, the pack stays capped by 15.2 V.
  const high = { ...low, mv: 16700 };
  const during = scan(store, "PB0003", high, t(1));
  assert.equal(during.mv, 15200);
  assert.equal(during.level, 80);
  // One turn later it is left unarmed for a scan...
  const due = scan(store, "PB0003", high, VOLTAGE_RECOVERY_TURN_MS);
  assert.equal(due.armed, false);
  // ...and the reading after that is its own.
  const after = scan(store, "PB0003", { ...low, mv: 16450 }, VOLTAGE_RECOVERY_TURN_MS + SCAN_MS);
  assert.deepEqual(after, { level: 100, mv: 16450, armed: false });
});

test("readings are taken as they come when nothing says the pack was armed", () => {
  const now = 1_000_000;
  assert.deepEqual(restingVoltage(16800, IDLE, undefined, now), {
    mv: 16800,
    fresh: true,
    holdOff: false,
  });
  const unarmed = { armed: false, restMv: 4000, restAtMs: now - SCAN_MS };
  assert.equal(restingVoltage(16800, IDLE, unarmed, now).mv, 16800);
  // A pack that reports CHARGING is read as before, armed or not.
  const armed = { armed: true, restMv: 15000, restAtMs: now - SCAN_MS };
  assert.equal(restingVoltage(16100, CHARGING, armed, now).mv, 16100);
  // No voltage reported: nothing to replace.
  assert.deepEqual(restingVoltage(0, IDLE, armed, now), { mv: 0, fresh: true, holdOff: false });
  assert.equal(restingVoltage(undefined, IDLE, armed, now).mv, 0);
});

test("the store survives a round trip and a bad file reads as empty", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rest-store-"));
  const file = path.join(dir, "nested", "charge_scan.json");
  assert.deepEqual(loadRestStore(file), {});
  const store = { PB0001: { armed: true, restMv: 4190, restAtMs: 123 } };
  saveRestStore(store, file);
  assert.deepEqual(loadRestStore(file), store);
  fs.writeFileSync(file, '{"PB0001": {"armed": "yes"}, "PB0002": 7');
  assert.deepEqual(loadRestStore(file), {});
  fs.writeFileSync(file, '{"PB0001": {"armed": "yes"}, "PB0002": null}');
  assert.deepEqual(loadRestStore(file), {});
  fs.rmSync(dir, { recursive: true, force: true });
});
