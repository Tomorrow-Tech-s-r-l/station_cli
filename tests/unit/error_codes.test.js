// Every station command reports a failure to reach the station the same way.
// A port that does not exist needs no hardware and fails on every platform.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const CLI = path.join(__dirname, "..", "..", "dist", "cli.js");
const NO_SUCH_PORT = path.join(__dirname, "no-such-port");

function run(args) {
  const r = spawnSync(process.execPath, [CLI, ...args, "--port", NO_SUCH_PORT], { encoding: "utf8" });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

const JSON_COMMANDS = [
  ["slots"],
  ["unlock", "-i", "1"],
  ["status", "-i", "1"],
  ["charge", "-i", "1", "-e", "true"],
  ["initialize-powerbank", "-i", "1", "--id", "ABCDEFGHIJ"],
  ["firmware", "-b", "0"],
  ["pb-firmware", "-i", "1"],
  ["pb-link-attempts", "-b", "0"],
  ["pb-enter-boot", "-i", "1"],
  ["pb-fwu-hello", "-i", "1"],
  ["pb-fwu-exit", "-i", "1"],
  ["fwu-enter", "-b", "0"],
  ["fwu-hello", "-b", "0"],
  ["fwu-exit", "-b", "0"],
  ["fw-status"],
];

for (const args of JSON_COMMANDS) {
  test(`${args[0]} reports PORT_OPEN_FAILED as JSON and exits 1`, () => {
    const r = run(args);
    assert.equal(r.code, 1, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.success, false);
    assert.equal(out.errorCode, "PORT_OPEN_FAILED");
    assert.match(out.error.message ?? out.error, /Cannot open serial port .*no-such-port/);
  });
}

for (const args of [["stats", "-b", "0"], ["pb-link-stats", "-b", "0"], ["S0TT6", "slots"], ["S0TT6", "unlock", "-i", "1"]]) {
  test(`${args.join(" ")} prints the code on stderr and exits 1`, () => {
    const r = run(args);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /^Error \[PORT_OPEN_FAILED\]: Cannot open serial port/);
  });
}
