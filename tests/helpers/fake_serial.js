/**
 * Preload (`node -r`) that gives the real CLI a scripted serial port, so its
 * error responses can be tested end to end without hardware.
 *
 * FAKE_SERIAL is a JSON object; everything is optional:
 *   ports       paths SerialPort.list() reports (default: one USB adapter)
 *   openError   message the OS refuses to open the port with
 *   unplugAt    the adapter disappears when this request number (1-based) is sent
 *   silent      boards that never answer
 *   garbage     every answer is noise
 *   status      { "<opcode>": status byte } answered instead of the real reply
 *   truncate    opcodes answered OK but without their payload
 *
 * The station has five boards (S1TT30), with one pack in slot 2.
 * The 5 s reply timeout runs out in 400 ms (the frame parser alone waits 50 ms).
 */
const Module = require("node:module");
const { PassThrough } = require("node:stream");
const { FakeStation } = require("./fake_station");
const { TransportProtocol } = require("../../dist/S1TTXX/services/transport");

const script = JSON.parse(process.env.FAKE_SERIAL || "{}");
const ADAPTER = "/dev/tty.usbserial-FAKE";
// Commands the shared fake station does not model: acknowledged as they are.
const ACKNOWLEDGED = new Set([0x02, 0x06, 0x08, 0x09]);

const board = (slots = []) => ({ version: "3.2.3", slots });
const station = new FakeStation({
  boards: {
    0: board([null, { id: "PACK000001", version: "3.1.3", level: 50 }]),
    1: board(), 2: board(), 3: board(), 4: board(),
  },
});
let requests = 0;

async function answer(request) {
  const [boardAddress, command] = request;
  const header = (status) => Buffer.from([boardAddress, command, status]);
  if (script.silent?.includes(boardAddress)) return null;
  if (script.garbage) return Buffer.from([0x00, 0xff, 0x13, 0x37]);
  const status = script.status?.[command];
  if (status !== undefined) return TransportProtocol.buildFrame(header(status));
  if (script.truncate?.includes(command) || ACKNOWLEDGED.has(command)) {
    return TransportProtocol.buildFrame(header(0));
  }
  const message = { boardAddress, command, data: request.subarray(2) };
  return TransportProtocol.buildFrame(await station.sendMessage(message));
}

class FakeSerialPort extends PassThrough {
  static async list() {
    return (script.ports ?? [ADAPTER]).map((path) => ({ path, vendorId: "0403" }));
  }
  open(cb) {
    cb(script.openError ? new Error(script.openError) : null);
  }
  flush(cb) {
    cb?.(null);
  }
  close(cb) {
    cb?.(null);
  }
  write(chunk, cb) {
    if (typeof cb !== "function") return super.write(chunk);
    cb(null);
    if (++requests === script.unplugAt) {
      this.emit("close", Object.assign(new Error("Port disconnected"), { disconnected: true }));
      return true;
    }
    answer(TransportProtocol.parseFrame(chunk)).then((frame) => frame && super.write(frame));
    return true;
  }
}

const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === "serialport") return { SerialPort: FakeSerialPort };
  return load.call(this, request, ...rest);
};

const realSetTimeout = global.setTimeout;
global.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms === 5000 ? 400 : ms, ...args);
