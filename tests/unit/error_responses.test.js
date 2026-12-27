// docs/ERROR_RESPONSES.md, checked: the real CLI on a scripted serial port, for
// the commands a kiosk application runs. Change the two together.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");

const ROOT = path.join(__dirname, "..", "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "error-responses-"));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

let runs = 0;
function run(args, fault = {}, extraEnv = {}) {
  const env = {
    ...process.env,
    HOME: TMP,
    FAKE_SERIAL: JSON.stringify(fault),
    STATION_CLI_SYSTEM_CONFIG: path.join(TMP, "none.json"),
    STATION_CLI_CHARGE_STATE_FILE: path.join(TMP, `charge-${++runs}.json`),
    STATION_CLI_FWU_LOCK_FILE: path.join(TMP, "fwu.lock"),
    ...extraEnv,
  };
  delete env.STATION_CLI_PORT;
  const argv = ["-r", path.join(ROOT, "tests/helpers/fake_serial.js"), path.join(ROOT, "dist/cli.js"), ...args];
  return new Promise((resolve) => {
    execFile(process.execPath, argv, { env }, (error, stdout, stderr) => {
      let json = null;
      try {
        json = JSON.parse(stdout);
      } catch {}
      resolve({ exit: error ? error.code : 0, stdout, stderr, json });
    });
  });
}

const STATUS = ["status", "-i", "2"];
const UNLOCK = ["unlock", "-i", "2"];
const INIT = ["initialize-powerbank", "-i", "2", "--id", "PACK000001"];
const FW_STATUS = ["S1TT6", "fw-status", "--no-hints"];
const LOCKED = "Error Resource temporarily unavailable Cannot lock port";

const PORT_FAULTS = [
  [{ ports: [] }, "PORT_NOT_FOUND"],
  [{ openError: LOCKED }, "PORT_OPEN_FAILED"],
];
const LINK_FAULTS = [
  [{ silent: [0] }, "NO_RESPONSE"],
  [{ garbage: true }, "INVALID_RESPONSE"],
  [{ unplugAt: 1 }, "PORT_DISCONNECTED"],
];
const DEVICE_STATUSES = [
  [1, "TIMEOUT"],
  [2, "ERR_INVALID_CMD"],
  [3, "ERR_INVALID_ARGS"],
  [4, "ERR_INTERNAL"],
  [128, "ERR_INVALID_RESPONSE"],
  [9, "ERR_UNKNOWN_9"],
];
const CMD = { STATUS: 0x01, SLOTS: 0x05, UNLOCK: 0x06, SET_IDENTITY: 0x08, SET_BATTERY: 0x09, PB_FW_VER: 0x0a };

test("error responses", { concurrency: 8 }, async (t) => {
  const cases = [];
  const check = (name, fn) => cases.push(t.test(name, fn));

  for (const args of [["slots"], STATUS, UNLOCK, INIT, FW_STATUS]) {
    const name = args.find((a) => !a.startsWith("S1TT"));
    check(`${name}: a healthy station has no error`, async () => {
      const r = await run(args);
      assert.equal(r.exit, 0, r.stderr);
      assert.equal(r.json.success, true);
      assert.equal(r.json.errorCode ?? null, null);
    });
    for (const [fault, code] of PORT_FAULTS) {
      check(`${name}: ${code}`, async () => {
        const r = await run(args, fault);
        assert.equal(r.exit, 1);
        assert.equal(r.json.success, false);
        assert.equal(r.json.errorCode, code);
        assert.equal("slots" in r.json, false);
      });
    }
  }

  check("a busy port: slots says so on stderr, the others only in the JSON", async () => {
    assert.ok((await run(["slots"], { openError: LOCKED })).stderr.includes("Cannot lock port"));
    for (const args of [STATUS, UNLOCK, INIT]) {
      const r = await run(args, { openError: LOCKED });
      assert.equal(r.stderr, "");
      assert.ok(r.json.error.message.includes("Cannot lock port"));
    }
  });

  for (const args of [STATUS, UNLOCK, INIT]) {
    for (const [fault, code] of LINK_FAULTS) {
      check(`${args[0]}: ${code}`, async () => {
        const r = await run(args, fault);
        assert.equal(r.exit, 1);
        assert.equal(r.json.success, false);
        assert.equal(r.json.errorCode, code);
        assert.equal(r.json.error.code, -1);
        assert.doesNotMatch(r.stderr, /^\s+at /m, "no stack trace");
        const last = r.stderr.trim().split("\n").at(-1);
        assert.ok(last.length <= 240, `the last stderr line is ${last.length} characters`);
      });
    }
  }

  for (const [status, code] of DEVICE_STATUSES) {
    check(`status ${status} is ${code} in status, unlock, slots and initialize-powerbank`, async () => {
      const [st, un, sl, init] = await Promise.all([
        run(STATUS, { status: { [CMD.STATUS]: status } }),
        run(UNLOCK, { status: { [CMD.UNLOCK]: status } }),
        run(["slots"], { status: { [CMD.STATUS]: status } }),
        run(INIT, { status: { [CMD.SET_BATTERY]: status } }),
      ]);
      for (const r of [st, un]) {
        assert.equal(r.exit, 0);
        assert.equal(r.json.success, false);
        assert.equal(r.json.errorCode, code);
        assert.equal(r.json.error.code, status);
      }
      assert.equal(sl.exit, 0);
      assert.equal(sl.json.success, false);
      assert.equal(sl.json.slots.length, 30);
      assert.deepEqual(
        sl.json.errors.map((e) => [e.index, e.error, e.errorCode]),
        [[2, "status_command_failed", code]]
      );
      assert.equal(init.exit, 1);
      assert.equal(init.json.errorCode, code);
      assert.equal(init.json.failedStage, "battery-info");
      assert.equal(init.json.batteryInfoWritten, false);
    });
  }

  const boardErrors = (r) => r.json.errors.map((e) => [e.boardAddress, e.error, e.errorCode]);
  const everyBoard = (error, code) => [0, 1, 2, 3, 4].map((b) => [b, error, code]);

  for (const [name, fault, expected] of [
    ["no board answers", { silent: [0, 1, 2, 3, 4] }, everyBoard("connection_error", "NO_RESPONSE")],
    ["one board silent", { silent: [1] }, [[1, "connection_error", "BOARD_NO_RESPONSE"]]],
    ["noise", { garbage: true }, everyBoard("connection_error", "INVALID_RESPONSE")],
    ["adapter unplugged", { unplugAt: 1 }, everyBoard("connection_error", "PORT_DISCONNECTED")],
    ["boards answer with an error", { status: { [CMD.SLOTS]: 4 } }, everyBoard("slots_command_failed", "ERR_INTERNAL")],
    ["incomplete answers", { truncate: [CMD.SLOTS] }, everyBoard("invalid_response", "INVALID_RESPONSE")],
  ]) {
    check(`slots: ${name}`, async () => {
      const r = await run(["slots"], fault);
      assert.equal(r.exit, 0);
      assert.equal(r.json.success, false);
      assert.deepEqual(boardErrors(r), expected);
      assert.ok(r.json.errors.every((e) => e.index === -1 && e.slotIndex === -1));
    });
  }

  check("slots: the adapter unplugged in the middle of a scan is never called something else", async () => {
    const r = await run(["slots"], { unplugAt: 2 });
    assert.deepEqual([...new Set(r.json.errors.map((e) => e.errorCode))], ["PORT_DISCONNECTED"]);
  });

  check("status: an incomplete answer is INVALID_RESPONSE", async () => {
    for (const command of [CMD.SLOTS, CMD.STATUS]) {
      const r = await run(STATUS, { truncate: [command] });
      assert.equal(r.exit, 1);
      assert.equal(r.json.errorCode, "INVALID_RESPONSE");
    }
  });

  check("status: the board refuses the occupancy query", async () => {
    const r = await run(STATUS, { status: { [CMD.SLOTS]: 4 } });
    assert.equal(r.exit, 0);
    assert.equal(r.json.success, false);
    assert.equal(r.json.error, "slots_command_failed");
    assert.equal(r.json.errorCode, "ERR_INTERNAL");
  });

  check("status: an empty slot is not an error", async () => {
    const r = await run(["status", "-i", "1"]);
    assert.equal(r.json.success, true);
    assert.equal(r.json.slot.state, "empty");
  });

  check("initialize-powerbank: says how far it got", async () => {
    const refused = await run([...INIT, "--total-charge", "0"]);
    assert.equal(refused.exit, 1);
    assert.equal(refused.json.errorCode, "EXCEPTION");
    assert.equal(refused.json.failedStage, "validation");

    const half = await run(INIT, { status: { [CMD.SET_IDENTITY]: 1 } });
    assert.equal(half.exit, 1);
    assert.equal(half.json.failedStage, "powerbank-info");
    assert.equal(half.json.batteryInfoWritten, true);

    const unverified = await run(INIT, { truncate: [CMD.STATUS] });
    assert.equal(unverified.exit, 0);
    assert.equal(unverified.json.verified, false);
    assert.ok(unverified.json.verificationError);
  });

  check("fw-status: a device that cannot be read has its own code", async () => {
    const devices = (r) => [...r.json.inventory.interfaces, ...r.json.inventory.powerbanks];
    for (const [fault, code] of LINK_FAULTS) {
      const r = await run(FW_STATUS, fault);
      assert.equal(r.exit, 0);
      assert.deepEqual(devices(r).map((d) => [d.reachable, d.errorCode]), [[false, code]]);
    }
    const r = await run(FW_STATUS, { status: { [CMD.PB_FW_VER]: 1 } });
    assert.deepEqual(devices(r).filter((d) => d.errorCode).map((d) => [d.slotIndex, d.errorCode]), [[2, "TIMEOUT"]]);
  });

  check("fw-*: a bad configuration is listed in errors", async () => {
    const config = path.join(TMP, "bad.json");
    fs.writeFileSync(config, JSON.stringify({ firmware: { channel: "x" } }));
    for (const command of ["fw-status", "fw-plan", "fw-apply"]) {
      const r = await run([command, "--config", config, "--no-hints"]);
      assert.equal(r.exit, 1);
      assert.equal(r.json.errorCode, "EXCEPTION");
      assert.match(r.json.errors.join(), /firmware\.channel/);
    }
  });

  check("fw-*: a firmware lock held by another update is described in lock", async () => {
    const lockFile = path.join(TMP, "held.lock");
    const holder = { pid: process.pid, command: "fw-apply", startedAt: new Date().toISOString(), host: "test", bootId: null };
    fs.writeFileSync(lockFile, JSON.stringify(holder));
    for (const command of ["fw-status", "fw-plan", "fw-apply"]) {
      const r = await run([command, "--no-hints"], {}, { STATION_CLI_FWU_LOCK_FILE: lockFile });
      assert.equal(r.exit, 1);
      assert.equal(r.json.errorCode, "EXCEPTION");
      assert.equal(r.json.lock.pid, process.pid);
    }
  });

  check("a stopped command prints no result: exit 0 on SIGTERM, by signal on SIGKILL", async (t) => {
    if (process.platform === "win32") return t.skip("no signals on Windows");
    const argv = ["-r", path.join(ROOT, "tests/helpers/fake_serial.js"), path.join(ROOT, "dist/cli.js"), "slots"];
    const env = { ...process.env, HOME: TMP, FAKE_SERIAL: '{"silent":[0,1,2,3,4]}', STATION_CLI_CHARGE_STATE_FILE: path.join(TMP, "killed.json") };
    const stopWith = (signal) =>
      new Promise((resolve) => {
        const child = execFile(process.execPath, argv, { env }, (error, stdout) => resolve([error?.signal ?? 0, stdout]));
        // The first board has timed out by now; the other four have not.
        child.stderr.once("data", () => child.kill(signal));
      });
    assert.deepEqual(await stopWith("SIGTERM"), [0, ""]);
    assert.deepEqual(await stopWith("SIGKILL"), ["SIGKILL", ""]);
  });

  check("a bad option value is one line on stderr, without JSON or a stack trace", async () => {
    for (const args of [
      ["unlock", "-i", "31"],
      ["S1TT6", "status", "-i", "7"],
      ["initialize-powerbank", "-i", "2", "--id", "SHORT"],
    ]) {
      const r = await run(args);
      assert.equal(r.exit, 1);
      assert.equal(r.stdout, "");
      assert.match(r.stderr, /^error: .*(between minimum|exactly 10 characters).*\n$/);
    }
  });

  await Promise.all(cases);
});

test("every token is documented", () => {
  const doc = fs.readFileSync(path.join(ROOT, "docs/ERROR_RESPONSES.md"), "utf8");
  const source = ["src/utils/link_error.ts", "src/S1TTXX/utils/status.ts", "src/S1TTXX/fwu/inventory.ts", "src/S1TTXX/cli/cli.ts"]
    .map((f) => fs.readFileSync(path.join(ROOT, f), "utf8"))
    .join("\n");
  const tokens = new Set([...source.matchAll(/(?:\| |errorCode[:=?] ?.*|return )"([A-Z][A-Z_]{4,})"/g)].map((m) => m[1]));
  assert.ok(tokens.size >= 12, [...tokens].join(" "));
  for (const token of tokens) assert.ok(doc.includes(`\`${token}\``), `${token} is missing from docs/ERROR_RESPONSES.md`);
});
