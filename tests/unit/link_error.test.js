// A request that gets no usable answer must say what was observed on the line.
const test = require("node:test");
const assert = require("node:assert/strict");
const { PassThrough } = require("node:stream");
const Module = require("node:module");

// Stand-in for the OS serial port: `onWrite` decides how the line reacts.
let onWrite = () => {};
class FakePort extends PassThrough {
  open(cb) { cb(null); }
  flush(cb) { cb?.(null); }
  close(cb) { cb?.(null); }
  write(frame, cb) {
    if (typeof cb !== "function") return super.write(frame);
    cb(null);
    onWrite(this, frame);
    return true;
  }
  receive(bytes) { super.write(Buffer.from(bytes)); }
}

const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === "serialport") return { SerialPort: FakePort };
  return load.call(this, request, ...rest);
};
const { SerialService } = require("../../dist/S1TTXX/services/serial");
const { TransportProtocol } = require("../../dist/S1TTXX/services/transport");
Module._load = load;

async function connected() {
  const service = new SerialService("/dev/fake");
  service.responseTimeout = 150;
  await service.connect();
  return service;
}
const slots = (boardAddress) => ({ boardAddress, command: 0x05 });

test("a silent line is NO_RESPONSE and names the port and the cable", async () => {
  onWrite = () => {};
  const service = await connected();
  await assert.rejects(service.sendMessage(slots(0)), (e) => {
    assert.equal(e.code, "NO_RESPONSE");
    assert.match(e.message, /\/dev\/fake is open but nothing was received/);
    assert.match(e.message, /cable to the station/);
    return true;
  });
});

test("bytes without a valid frame are INVALID_RESPONSE", async () => {
  onWrite = (port) => port.receive([0x00, 0xff, 0x13]);
  const service = await connected();
  await assert.rejects(service.sendMessage(slots(0)), { code: "INVALID_RESPONSE", message: /3 byte/ });
});

test("a board silent after another answered is BOARD_NO_RESPONSE", async () => {
  onWrite = (port) => port.receive(TransportProtocol.buildFrame(Buffer.from([0x00, 0x05, 0x00])));
  const service = await connected();
  await service.sendMessage(slots(0));
  onWrite = () => {};
  await assert.rejects(service.sendMessage(slots(1)), { code: "BOARD_NO_RESPONSE", message: /board 1/ });
});

test("an unplugged adapter fails at once, and so does the next request", async () => {
  onWrite = (port) => port.emit("close", Object.assign(new Error("gone"), { disconnected: true }));
  const service = await connected();
  service.responseTimeout = 60000;
  await assert.rejects(service.sendMessage(slots(0)), { code: "PORT_DISCONNECTED" });
  await assert.rejects(service.sendMessage(slots(0)), { code: "PORT_DISCONNECTED" });
});
