import { BaseCommand } from "./base";
import {
  SerialMessage,
  CommandResponse,
  PowerbankInfo,
} from "../../protocol/types";
import {
  CMD_STATUS_CODE,
  MAXIMUM_SLOT_ADDRESS,
} from "../../../utils/constants";
// Buffer is a Node.js built-in, no import needed

/**
 * Serial to status byte: the shortest reply any board firmware sends. A shorter
 * one is returned undecoded, and callers report it as INVALID_RESPONSE.
 */
const STATUS_REPLY_MIN_BYTES = 23;

export class StatusCommand extends BaseCommand {
  async execute(
    boardAddress: number,
    slotAddress: number
  ): Promise<CommandResponse> {
    if (slotAddress < 0 || slotAddress > MAXIMUM_SLOT_ADDRESS) {
      throw new Error(
        `Slot index must be between 0 and ${MAXIMUM_SLOT_ADDRESS}`
      );
    }

    const message: SerialMessage = {
      boardAddress,
      command: CMD_STATUS_CODE,
      data: Buffer.from([slotAddress]),
    };

    const response = await this.executeCommand(message);
    if (response.success && response.data.length >= STATUS_REPLY_MIN_BYTES) {
      // Parse powerbank info from response data.
      // Layout (offsets in bytes):
      //   0..9   serial
      //   10..13 timestamp
      //   14..15 totalCharge
      //   16..17 currentCharge
      //   18..19 cutoffCharge
      //   20..21 cycles
      //   22     status
      //   23..24 packVoltageMv (INFO_EXT tail; absent on boards ≤ v3.0.1, 0 after the 0x01 fallback)
      const info: PowerbankInfo = {
        serial: response.data
          .subarray(0, 10)
          .toString("utf8")
          .trim()
          .replace(/\0/g, ""),
        timestamp: response.data.readUInt32LE(10),
        totalCharge: response.data.readUInt16LE(14),
        currentCharge: response.data.readUInt16LE(16),
        cutoffCharge: response.data.readUInt16LE(18),
        cycles: response.data.readUInt16LE(20),
        status: response.data.readUInt8(22),
        packVoltageMv:
          response.data.length >= 25 ? response.data.readUInt16LE(23) : 0,
      };
      return { ...response, data: Buffer.from(JSON.stringify(info)) };
    }
    return response;
  }
}
