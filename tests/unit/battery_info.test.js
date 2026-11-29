// Unit tests for the powerbank charge-parameter check.
// Run with `npm test` (builds to dist/ first, then node --test).
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  isBatteryInfoValid,
  isUnprovenFull,
  UNPROVEN_FULL_TOLERANCE_MAH,
  validateBatteryParams,
  defaultBatteryParams,
  DEFAULT_CUTOFF_CHARGE_MAH,
  DEFAULT_TOTAL_CHARGE_MAH,
  DEFAULT_CURRENT_CHARGE_MAH,
  DEFAULT_CHARGE_PERCENT,
  PACK_USABLE_CAPACITY_MAH,
  CHARGE_OVERSHOOT_TOLERANCE_MAH,
  MIN_CHARGE_SPAN_MAH,
  MIN_PLAUSIBLE_CHARGE_SPAN_MAH,
} = require("../../dist/S1TTXX/utils/battery_info");

const { calculatePowerLevel } = require("../../dist/S1TTXX/utils/power_level");

test("the factory defaults pass", () => {
  assert.equal(isBatteryInfoValid(defaultBatteryParams()), true);
  assert.deepEqual(defaultBatteryParams(), {
    totalCharge: 14125,
    currentCharge: 11675,
    cutoffCharge: 10625,
  });
});

test("the defaults describe a 4S 3500 mAh pack at 30%", () => {
  // total and current are derived, so this pins the derivation rather than
  // three magic numbers: the usable window is the pack's capacity, and the
  // default charge sits DEFAULT_CHARGE_PERCENT into it.
  assert.equal(PACK_USABLE_CAPACITY_MAH, 3500);
  assert.equal(DEFAULT_CHARGE_PERCENT, 30);
  assert.equal(
    DEFAULT_TOTAL_CHARGE_MAH - DEFAULT_CUTOFF_CHARGE_MAH,
    PACK_USABLE_CAPACITY_MAH
  );
  assert.equal(
    calculatePowerLevel(
      DEFAULT_CURRENT_CHARGE_MAH,
      DEFAULT_TOTAL_CHARGE_MAH,
      DEFAULT_CUTOFF_CHARGE_MAH
    ),
    DEFAULT_CHARGE_PERCENT
  );
});

test("cutoff >= total fails (the field case: pack pinned at 0%)", () => {
  const bad = { totalCharge: 10000, currentCharge: 9000, cutoffCharge: 10625 };
  assert.equal(isBatteryInfoValid(bad), false);
  // Confirms why it matters: the level can never read anything but 0.
  assert.equal(
    calculatePowerLevel(bad.currentCharge, bad.totalCharge, bad.cutoffCharge),
    0
  );
});

test("zeroed and truncated nameplates fail", () => {
  assert.equal(
    isBatteryInfoValid({ totalCharge: 0, currentCharge: 0, cutoffCharge: 0 }),
    false
  );
  assert.equal(
    isBatteryInfoValid({
      totalCharge: 137,
      currentCharge: 100,
      cutoffCharge: 50,
    }),
    false
  );
});

test("a pack that believes it is over-full fails", () => {
  assert.equal(
    isBatteryInfoValid({
      totalCharge: 13925,
      currentCharge: 60000,
      cutoffCharge: 10625,
    }),
    false
  );
});

test("a full pack sitting on total == current passes", () => {
  // The pack anchors its own capacity to the gauge when a charge cycle
  // completes (flashData.totalCap = LTC2943_Status.acr_mAh), so this is where
  // a healthy full pack parks — not an error state.
  const full = {
    totalCharge: DEFAULT_TOTAL_CHARGE_MAH,
    currentCharge: DEFAULT_TOTAL_CHARGE_MAH,
    cutoffCharge: DEFAULT_CUTOFF_CHARGE_MAH,
  };
  assert.equal(isBatteryInfoValid(full), true);
});

test("gauge wobble around the full anchor is tolerated, gross overshoot is not", () => {
  const at = (overshoot) =>
    isBatteryInfoValid({
      totalCharge: DEFAULT_TOTAL_CHARGE_MAH,
      currentCharge: DEFAULT_TOTAL_CHARGE_MAH + overshoot,
      cutoffCharge: DEFAULT_CUTOFF_CHARGE_MAH,
    });

  // The reported field case: current exactly one count above total.
  assert.equal(at(1), true);
  assert.equal(at(CHARGE_OVERSHOOT_TOLERANCE_MAH), true);
  assert.equal(at(CHARGE_OVERSHOOT_TOLERANCE_MAH + 1), false);
});

test("a reported usable window narrower than the plausibility floor fails", () => {
  // Stricter than the firmware's 100 mAh write floor: no healthy 3500 mAh
  // pack reports full and empty anchors within 1000 mAh of each other.
  assert.equal(
    isBatteryInfoValid({
      totalCharge: 14125,
      currentCharge: 14000,
      cutoffCharge: 14125 - (MIN_PLAUSIBLE_CHARGE_SPAN_MAH - 1),
    }),
    false
  );
  assert.equal(
    isBatteryInfoValid({
      totalCharge: 14125,
      currentCharge: 14000,
      cutoffCharge: 14125 - MIN_PLAUSIBLE_CHARGE_SPAN_MAH,
    }),
    true
  );
});

test("anchors 181 mAh apart (seen in the field) are not accepted", () => {
  // Passed the old 100 mAh check while swinging 0% <-> 100% on a few mAh.
  assert.equal(
    isBatteryInfoValid({ totalCharge: 11856, currentCharge: 11700, cutoffCharge: 11675 }),
    false
  );
  // The write floor itself is unchanged: we may still SEND a 100 mAh span.
  assert.equal(MIN_CHARGE_SPAN_MAH, 100);
});

test("validateBatteryParams passes the factory defaults", () => {
  assert.equal(validateBatteryParams(defaultBatteryParams()), null);
});

test("validateBatteryParams refuses the triple that strands a pack at 0%", () => {
  // Written with success:true by the CLI to a fw 3.0.2 pack on the bench:
  // cutoff above total, which empties the usable window permanently.
  const refusal = validateBatteryParams({
    totalCharge: 10000,
    currentCharge: 9000,
    cutoffCharge: 10625,
  });
  assert.match(String(refusal), /cutoff charge 10625 .* total charge 10000/);
});

test("validateBatteryParams refuses an over-full write", () => {
  // No tolerance here, unlike the read-side check: there is never a reason to
  // ask a pack to believe it holds more than its own capacity.
  assert.match(
    String(
      validateBatteryParams({
        totalCharge: 14125,
        currentCharge: 14126,
        cutoffCharge: 10625,
      })
    ),
    /current charge 14126 .* total charge 14125/
  );
});

test("validateBatteryParams refuses a zeroed or out-of-range field", () => {
  assert.match(
    String(
      validateBatteryParams({
        totalCharge: 0,
        currentCharge: 0,
        cutoffCharge: 0,
      })
    ),
    /total charge 0 mAh is below/
  );
  assert.match(
    String(
      validateBatteryParams({
        totalCharge: 70000,
        currentCharge: 11675,
        cutoffCharge: 10625,
      })
    ),
    /between 0 and 65535/
  );
  assert.match(
    String(validateBatteryParams({ totalCharge: 14125, cutoffCharge: 10625 })),
    /current charge must be a whole number/
  );
  assert.match(
    String(
      validateBatteryParams({
        totalCharge: 14125.5,
        currentCharge: 11675,
        cutoffCharge: 10625,
      })
    ),
    /total charge must be a whole number/
  );
});

test("validateBatteryParams refuses a window narrower than the firmware minimum", () => {
  assert.match(
    String(
      validateBatteryParams({
        totalCharge: 14125,
        currentCharge: 14100,
        cutoffCharge: 14125 - (MIN_CHARGE_SPAN_MAH - 1),
      })
    ),
    /usable window/
  );
});

test("a deeply discharged pack below its cutoff still passes", () => {
  assert.equal(
    isBatteryInfoValid({
      totalCharge: DEFAULT_TOTAL_CHARGE_MAH,
      currentCharge: DEFAULT_CUTOFF_CHARGE_MAH - 500,
      cutoffCharge: DEFAULT_CUTOFF_CHARGE_MAH,
    }),
    true
  );
});

test("missing or unparseable fields fail instead of throwing", () => {
  assert.equal(isBatteryInfoValid(undefined), false);
  assert.equal(isBatteryInfoValid(null), false);
  assert.equal(isBatteryInfoValid({}), false);
});

// --- isUnprovenFull -------------------------------------------------------
// Values below are packs read in the field on 2026-11-28.

test("a pack that went full on the repair value with no voltage is unproven", () => {
  for (const total of [11673, 11674, 11675, 11676]) {
    assert.equal(
      isUnprovenFull(
        { totalCharge: total, currentCharge: total, cutoffCharge: 10625 },
        0
      ),
      true,
      `total=${total}`
    );
  }
});

test("it stays unproven after an undock that delivered nothing or little", () => {
  assert.equal(
    isUnprovenFull(
      { totalCharge: 11674, currentCharge: 11500, cutoffCharge: 10625 },
      undefined
    ),
    true
  );
});

test("a voltage reading takes the pack out of the rule", () => {
  // Full and healthy at 16.59 V, sitting on the same anchor.
  assert.equal(
    isUnprovenFull(
      { totalCharge: 11672, currentCharge: 11672, cutoffCharge: 10625 },
      16590
    ),
    false
  );
});

test("a pack that counted real charge is not unproven", () => {
  // Old-firmware packs, no voltage, that were rented for hours.
  for (const total of [11808, 11987, 12166, 12494, 14125]) {
    assert.equal(
      isUnprovenFull(
        { totalCharge: total, currentCharge: total, cutoffCharge: 10625 },
        0
      ),
      false,
      `total=${total}`
    );
  }
  assert.equal(
    isUnprovenFull(
      {
        totalCharge: DEFAULT_CURRENT_CHARGE_MAH + UNPROVEN_FULL_TOLERANCE_MAH + 1,
        currentCharge: 11686,
        cutoffCharge: 10625,
      },
      0
    ),
    false
  );
});

test("a freshly repaired pack still waiting for its charge turn is not unproven", () => {
  assert.equal(isUnprovenFull(defaultBatteryParams(), 0), false);
});

test("a different empty anchor is a different history, not this fault", () => {
  assert.equal(
    isUnprovenFull(
      { totalCharge: 11675, currentCharge: 11675, cutoffCharge: 8691 },
      0
    ),
    false
  );
});

test("missing parameters are not unproven", () => {
  assert.equal(isUnprovenFull(null, 0), false);
  assert.equal(isUnprovenFull({}, undefined), false);
});

// --- reportedPowerLevel ---------------------------------------------------
const { reportedPowerLevel } = require("../../dist/S1TTXX/utils/power_level");
const full = { totalCharge: 14125, currentCharge: 14125, cutoffCharge: 10625, status: 1 };

test("a healthy full pack is published unchanged", () => {
  for (const mv of [16000, 16397, 16600, 16860]) {
    assert.equal(reportedPowerLevel(100, full, mv), 100, `mv=${mv}`);
  }
});

test("a pack with no voltage reading is published unchanged", () => {
  assert.equal(reportedPowerLevel(100, full, 0), 100);
  assert.equal(reportedPowerLevel(44, { ...full, currentCharge: 12198 }, undefined), 44);
});

test("a '100%' pack at 4 V is published as 0", () => {
  assert.equal(reportedPowerLevel(100, full, 4071), 0);
  assert.equal(reportedPowerLevel(100, full, 3566), 0);
});

test("a cutoff pack is published as 0", () => {
  assert.equal(
    reportedPowerLevel(59, { totalCharge: 14125, currentCharge: 12724, cutoffCharge: 10625, status: 5 }, 0),
    0
  );
});

test("a full claim below the full rest voltage is capped by the voltage", () => {
  assert.equal(reportedPowerLevel(100, full, 15682), 92);
  assert.equal(reportedPowerLevel(100, full, 14000), 50);
  assert.equal(reportedPowerLevel(100, full, 12000), 0);
});

test("the voltage cap never raises a level", () => {
  assert.equal(reportedPowerLevel(45, { ...full, status: 3 }, 15107), 45);
  assert.equal(reportedPowerLevel(35, { ...full, status: 3 }, 14715), 35);
});

test("an unproven full is published as 0", () => {
  assert.equal(
    reportedPowerLevel(100, { totalCharge: 11674, currentCharge: 11674, cutoffCharge: 10625, status: 2 }, 0),
    0
  );
});

test("a charging pack with no voltage is published at most at the assumed level", () => {
  // Left CUTOFF a few minutes ago: counter resumed at 61%, cells nearly empty.
  const recovering = { totalCharge: 14125, currentCharge: 12764, cutoffCharge: 10625, status: 3 };
  assert.equal(reportedPowerLevel(61, recovering, 0), 30);
  assert.equal(reportedPowerLevel(99, { ...recovering, currentCharge: 14100 }, undefined), 30);
  // Below the assumed level it is published as counted: the cap never raises.
  assert.equal(reportedPowerLevel(12, { ...recovering, currentCharge: 11050 }, 0), 12);
});

test("the charging cap leaves packs that are not charging, or show a voltage, alone", () => {
  const counted = { totalCharge: 14125, currentCharge: 13231, cutoffCharge: 10625 };
  // Same counter, charger finished or not started: published as counted.
  for (const status of [1, 2, 4]) {
    assert.equal(reportedPowerLevel(74, { ...counted, status }, 0), 74, `status=${status}`);
  }
  // Charging with a voltage: the voltage rules decide, not the cap.
  assert.equal(reportedPowerLevel(74, { ...counted, status: 3 }, 16211), 74);
  assert.equal(reportedPowerLevel(64, { ...counted, status: 3 }, 15921), 64);
});
