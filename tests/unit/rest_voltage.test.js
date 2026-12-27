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
  restKey,
  restStoreLocations,
  restStorePaths,
  rearmBlocked,
  armedForMs,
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
function scan(store, serial, read, nowMs, slotIndex = 0) {
  const key = restKey(slotIndex, serial);
  const info = {
    serial,
    status: read.status,
    currentCharge: read.current,
    totalCharge: read.total,
    cutoffCharge: 10625,
  };
  const resting = restingVoltage(read.mv, read.status, store[key], nowMs);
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
          rearmBlocked: rearmBlocked(store[key], nowMs),
          armedForMs: armedForMs(store[key], nowMs),
        },
      ],
      { chargingEnabled: true, nowMs }
    ) === 0;
  store[key] = nextRestRecord(resting, store[key], armed, nowMs);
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
  const store = { PB0001: { armed: true, restMv: 4190, restAtMs: 123, armedAtMs: 100 } };
  saveRestStore(store, file);
  assert.deepEqual(loadRestStore(file), store);
  // A record written before armedAtMs existed loads with it unknown (0).
  fs.writeFileSync(file, '{"1:PB0001": {"armed": false, "restMv": 0, "restAtMs": 5}}');
  assert.deepEqual(loadRestStore(file), {
    "1:PB0001": { armed: false, restMv: 0, restAtMs: 5, armedAtMs: 0 },
  });
  fs.writeFileSync(file, '{"PB0001": {"armed": "yes"}, "PB0002": 7');
  assert.deepEqual(loadRestStore(file), {});
  fs.writeFileSync(file, '{"PB0001": {"armed": "yes"}, "PB0002": null}');
  assert.deepEqual(loadRestStore(file), {});
  fs.rmSync(dir, { recursive: true, force: true });
});

test("packs sharing a serial keep separate records", () => {
  // Uninitialised packs all report the same unreadable serial.
  const serial = "\uFFFD".repeat(10);
  const store = {};
  const armedRead = { status: IDLE, mv: 16800, current: 14125, total: 14125 };
  const low = { status: IDLE, mv: 11200, current: 14125, total: 14125 };
  const full = { status: IDLE, mv: 16600, current: 14125, total: 14125 };
  // Slot 1 is low and gets armed; slot 6 is full and is not.
  assert.equal(scan(store, serial, low, 0, 1).armed, true);
  assert.equal(scan(store, serial, full, 0, 6).armed, false);
  assert.equal(Object.keys(store).length, 2);
  // Next scan: slot 1 reads the rail and is judged on its stored 11.2 V;
  // slot 6 is read live and stays full.
  assert.equal(scan(store, serial, armedRead, SCAN_MS, 1).mv, 11200);
  const six = scan(store, serial, { ...full, mv: 16580 }, SCAN_MS, 6);
  assert.deepEqual(six, { level: 100, mv: 16580, armed: false });
});

test("a different pack in the same slot does not inherit the record", () => {
  assert.notEqual(restKey(3, "PB0001"), restKey(3, "PB0002"));
  assert.notEqual(restKey(3, "PB0001"), restKey(4, "PB0001"));
});

test("state locations: XDG, then the kiosk's directory, then home", () => {
  // Built with path.join, as the code does: the separator is the platform's.
  const home = path.join("/", "home", "kiosk");
  const kiosk = path.join("/", "var", "lib", "k");
  assert.deepEqual(
    restStoreLocations({}, home, kiosk).map((l) => [l.dir, l.createParents]),
    [
      [path.join(kiosk, "station-cli"), false],
      [path.join(home, ".local", "share", ".station-cli"), true],
      [path.join(home, ".local", "state", "station-cli"), true],
    ]
  );
  assert.equal(
    restStoreLocations({ XDG_STATE_HOME: "/x" }, home, kiosk)[0].dir,
    path.join("/x", "station-cli")
  );
  assert.deepEqual(restStorePaths({ STATION_CLI_CHARGE_STATE_FILE: "/tmp/s.json" }, home), [
    { file: "/tmp/s.json", createParents: true },
  ]);
});

/** A home whose ~/.local cannot hold directories, as on a station. */
function stationLikeHome() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rest-home-"));
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  // A file where the directory should be: mkdir fails even for root.
  fs.writeFileSync(path.join(home, ".local"), "");
  return { root, home };
}

function captureStderr(fn) {
  const original = console.error;
  const lines = [];
  console.error = (...args) => lines.push(args.join(" "));
  try {
    return { result: fn(), lines };
  } finally {
    console.error = original;
  }
}

test("the default directory failing falls through to the kiosk's directory", () => {
  const { root, home } = stationLikeHome();
  const kiosk = path.join(root, "var-lib-kiosk");
  fs.mkdirSync(kiosk);
  const candidates = restStorePaths({}, home, kiosk);
  const store = {
    [restKey(1, "PB0001")]: { armed: true, restMv: 11200, restAtMs: 5, armedAtMs: 5 },
  };
  const { result, lines } = captureStderr(() => saveRestStore(store, candidates));
  assert.equal(result, path.join(kiosk, "station-cli", "charge_scan.json"));
  assert.deepEqual(lines, []);
  assert.deepEqual(loadRestStore(candidates), store);
  fs.rmSync(root, { recursive: true, force: true });
});

test("the kiosk's directory is not created when it does not exist", () => {
  const { root, home } = stationLikeHome();
  const kiosk = path.join(root, "missing");
  const { result, lines } = captureStderr(() =>
    saveRestStore({}, restStorePaths({}, home, kiosk))
  );
  assert.equal(result, null);
  assert.equal(fs.existsSync(kiosk), false);
  // A failed write is reported, not swallowed.
  assert.equal(lines.length, 1);
  assert.match(lines[0], /could not write the charge scan state/);
  assert.match(lines[0], /STATION_CLI_CHARGE_STATE_FILE/);
  fs.rmSync(root, { recursive: true, force: true });
});

test("a full pack with no voltage is switched on once per turn, not every other scan", () => {
  // Measured on a station (old pack firmware, 100% on the counter, no
  // voltage): armed -> IDLE at the next read; disarmed -> PLUGGED_IN again.
  // 0.5.6 armed it on every PLUGGED_IN read, i.e. every other scan, and each
  // switch-on wrote a charge cycle to the pack's flash.
  const SCAN = 140_000; // ~2 min 20 s between kiosk scans
  const T0 = Date.UTC(2026, 10, 29, 17, 1, 45); // real clock: 0 means "unknown"
  const store = {};
  let armed = false;
  let switchOns = 0;
  const scans = Math.round((2 * 60 * 60 * 1000) / SCAN); // two hours
  for (let i = 0; i < scans; i++) {
    const read = { status: armed ? IDLE : PLUGGED_IN, mv: 0, current: 14125, total: 14125 };
    const result = scan(store, "PB0025", read, T0 + i * SCAN);
    if (result.armed && !armed) switchOns++;
    assert.equal(result.level, 100, `scan ${i}`);
    armed = result.armed;
  }
  // One switch-on per 20-minute turn: 6 in two hours, instead of ~26.
  const turns = Math.ceil((scans * SCAN) / VOLTAGE_RECOVERY_TURN_MS);
  assert.ok(switchOns >= turns - 1 && switchOns <= turns, `switch-ons: ${switchOns}`);
});

test("a full no-voltage pack that keeps taking charge is not interrupted", () => {
  // Armed, it reports CHARGING (it took 1 A in the field): priority 1 keeps it,
  // and staying armed is not a new switch-on.
  const SCAN = 140_000;
  const store = {};
  const plugged = { status: PLUGGED_IN, mv: 0, current: 14125, total: 14125 };
  assert.equal(scan(store, "PB0011", plugged, 0).armed, true);
  for (let i = 1; i < 20; i++) {
    const charging = { status: CHARGING, mv: 0, current: 13000 + i * 20, total: 14125 };
    assert.equal(scan(store, "PB0011", charging, i * SCAN).armed, true, `scan ${i}`);
  }
  assert.equal(store[restKey(0, "PB0011")].armedAtMs, 0);
});

test("rearmBlocked: only a switch-on within the last turn blocks", () => {
  const T = VOLTAGE_RECOVERY_TURN_MS;
  assert.equal(rearmBlocked(undefined, 1000), false);
  assert.equal(rearmBlocked({ armed: false, restMv: 0, restAtMs: 0, armedAtMs: 0 }, 1000), false);
  assert.equal(rearmBlocked({ armed: false, restMv: 0, restAtMs: 0, armedAtMs: 1000 }, 1000 + T - 1), true);
  assert.equal(rearmBlocked({ armed: false, restMv: 0, restAtMs: 0, armedAtMs: 1000 }, 1000 + T), false);
  // Still armed: keeping it armed switches nothing on.
  assert.equal(rearmBlocked({ armed: true, restMv: 0, restAtMs: 0, armedAtMs: 1000 }, 2000), false);
  // A clock that went backwards does not block.
  assert.equal(rearmBlocked({ armed: false, restMv: 0, restAtMs: 0, armedAtMs: 5000 }, 1000), false);
});

/** A real clock time at the start of an even 20-minute turn. */
function alignedStart() {
  const T = 2 * VOLTAGE_RECOVERY_TURN_MS;
  return Math.floor(Date.UTC(2026, 10, 29, 21, 46) / T) * T + 1;
}

/**
 * One board with several packs, scanned like cli.ts does it. `reads[slot]`
 * gives each pack's reading for this scan; returns the armed slot (or -1).
 */
function scanBoard(store, packs, nowMs) {
  const candidates = packs.map(({ slot, serial, read }) => {
    const key = restKey(slot, serial);
    const resting = restingVoltage(read.mv, read.status, store[key], nowMs);
    const counterLevel = calculatePowerLevel(read.current, read.total, 10625);
    return {
      key,
      resting,
      candidate: {
        slotIndex: slot,
        isPowerbankPresent: true,
        powerBankInfo: {
          serial,
          status: read.status,
          currentCharge: read.current,
          totalCharge: read.total,
          cutoffCharge: 10625,
        },
        powerLevel: counterLevel,
        packVoltageMv: resting.mv,
        needsCharging: counterLevel < 100,
        holdOff: resting.holdOff,
        rearmBlocked: rearmBlocked(store[key], nowMs),
        armedForMs: armedForMs(store[key], nowMs),
      },
    };
  });
  const armedSlot = selectChargingSlot(
    candidates.map((c) => c.candidate),
    { chargingEnabled: true, nowMs }
  );
  for (const c of candidates) {
    store[c.key] = nextRestRecord(c.resting, store[c.key], c.candidate.slotIndex === armedSlot, nowMs);
  }
  return armedSlot;
}

test("an old pack that takes charge keeps the charger until it stops charging", () => {
  // Field, 0.5.8: slot 13 armed, CHARGING on the next scan with its counter
  // above its own (wrong) full mark, then released after one scan to an
  // unproven dead pack (slot 17) that takes nothing.
  const SCAN = 150_000;
  const T0 = alignedStart(); // on a turn where the first listed pack is chosen
  const FULL = 13593;
  const store = {};
  const dead = { status: PLUGGED_IN, mv: 0, current: 11675, total: 11675 };
  let counter = 13678;
  const armed = [];
  // ~2 h of charge at ~1 A, then the pack's own charger reports full.
  for (let i = 0; i < 50; i++) {
    const wasArmed = armed[i - 1] === 13;
    const charging = wasArmed && i < 48;
    if (charging) counter += 40;
    // Measured on old pack firmware: an armed pack its charger reports full
    // reads IDLE.
    const status = charging ? CHARGING : wasArmed ? IDLE : PLUGGED_IN;
    const pack13 = { status, mv: 0, current: counter, total: FULL };
    armed.push(
      scanBoard(store, [
        { slot: 13, serial: "PB0013", read: pack13 },
        { slot: 17, serial: "PB0017", read: dead },
      ], T0 + i * SCAN)
    );
  }
  // Armed at scan 0 and kept for every scan it reported CHARGING.
  for (let i = 0; i <= 47; i++) assert.equal(armed[i], 13, `scan ${i}`);
  // Charger reports full at scan 48: the pack is released.
  assert.notEqual(armed[48], 13);
});

test("a pack stuck at CHARGING is released after the hold cap", () => {
  const { CHARGE_HOLD_MAX_MS } = require("../../dist/utils/constants");
  const SCAN = 150_000;
  const T0 = alignedStart(); // on a turn where the first listed pack is chosen
  const store = {};
  const stuck = { status: CHARGING, mv: 0, current: 14125, total: 14125 };
  const other = { status: PLUGGED_IN, mv: 0, current: 14125, total: 14125 };
  // Switched on at T0 from PLUGGED_IN.
  assert.equal(
    scanBoard(store, [
      { slot: 2, serial: "PB0002", read: { ...stuck, status: PLUGGED_IN } },
      { slot: 5, serial: "PB0005", read: other },
    ], T0),
    2
  );
  const scans = Math.ceil(CHARGE_HOLD_MAX_MS / SCAN);
  let released = -1;
  for (let i = 1; i <= scans + 2; i++) {
    const a = scanBoard(store, [
      { slot: 2, serial: "PB0002", read: stuck },
      { slot: 5, serial: "PB0005", read: other },
    ], T0 + i * SCAN);
    if (a !== 2) { released = i; break; }
  }
  assert.ok(released >= scans && released <= scans + 1, `released at scan ${released} of ${scans}`);
});

test("a charging pack that reports a voltage is not released at 16.0 V while charging", () => {
  // Field: slot 18 charged from 15.73 V to 16.15 V; a reading taken while
  // charging includes the charger's voltage.
  const SCAN = 150_000;
  const T0 = alignedStart(); // on a turn where the first listed pack is chosen
  const store = {};
  const reads = [15730, 15900, 16050, 16150, 16300, 16450];
  const armed = reads.map((mv, i) =>
    scanBoard(store, [
      { slot: 18, serial: "PB0018", read: { status: i === 0 ? PLUGGED_IN : CHARGING, mv, current: 14125, total: 14125 } },
      { slot: 19, serial: "PB0019", read: { status: PLUGGED_IN, mv: 0, current: 14125, total: 14125 } },
    ], T0 + i * SCAN)
  );
  assert.deepEqual(armed, [18, 18, 18, 18, 18, 18]);
});
