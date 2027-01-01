import { SerialService } from "../../services/serial";
import { SerialMessage, CommandResponse } from "../../protocol/types";
import { debug } from "../../../utils/debug";
import { LinkError } from "../../../utils/link_error";
import {
  CMD_STATUS_CODE,
  CMD_SET_CHARGE_CODE,
  CMD_RESET_CODE,
  CMD_SET_PDO_CODE,
  CMD_SLOTS_CODE,
  CMD_UNLOCK_CODE,
  CMD_SET_INFO_PWB,
  CMD_SET_INFO_BATTERY,
  CMD_PB_FW_VER_CODE,
  CMD_GET_FW_VER,
  CMD_PB_ENTER_BOOT_CODE,
  CMD_PB_FWU_HELLO_CODE,
  CMD_PB_FWU_BEGIN_CODE,
  CMD_PB_FWU_DATA_CODE,
  CMD_PB_FWU_END_CODE,
  CMD_PB_FWU_ABORT_CODE,
  CMD_PB_FWU_EXIT_CODE,
  CMD_FWU_ENTER_CODE,
  CMD_FWU_HELLO_CODE,
  CMD_FWU_BEGIN_CODE,
  CMD_FWU_DATA_CODE,
  CMD_FWU_END_CODE,
  CMD_FWU_ABORT_CODE,
  CMD_FWU_EXIT_CODE,
  STATUS_TIMEOUT,
} from "../../../utils/constants";
import { isNoRetryMode, isRawMode, rawTrace } from "../../../utils/test_modes";
import { printStationTrace } from "../../services/wire_trace";

// Opcodes the station forwards to a powerbank over the pogo link: after
// each of them --raw also prints the station's own log of that exchange.
const POWERBANK_ROUTED = new Set([
  CMD_STATUS_CODE, CMD_SET_CHARGE_CODE, CMD_RESET_CODE, CMD_SET_PDO_CODE,
  CMD_SET_INFO_PWB, CMD_SET_INFO_BATTERY, CMD_PB_FW_VER_CODE,
  CMD_PB_ENTER_BOOT_CODE, CMD_PB_FWU_HELLO_CODE, CMD_PB_FWU_BEGIN_CODE,
  CMD_PB_FWU_DATA_CODE, CMD_PB_FWU_END_CODE, CMD_PB_FWU_ABORT_CODE,
  CMD_PB_FWU_EXIT_CODE,
]);

// Retry on transient powerbank-link timeouts (HOST_CMD_STATUS_ERR_TIMEOUT).
// The interface board returns this status when it didn't get a reply from the
// powerbank within its own 500ms window. The delays grow per attempt so the
// link/contact has time to settle when the failure is correlated rather than
// a single independent glitch (e.g. brief pogo-pin contact loss).
const PB_TIMEOUT_RETRY_DELAYS_MS: readonly number[] = [150, 400];
const PB_TIMEOUT_RETRIES = PB_TIMEOUT_RETRY_DELAYS_MS.length;

// Helper function to get command name from command code
function getCommandName(commandCode: number): string {
  const commandNames: { [key: number]: string } = {
    [CMD_STATUS_CODE]: "STATUS",
    [CMD_SET_CHARGE_CODE]: "SET_CHARGE",
    [CMD_RESET_CODE]: "RESET",
    [CMD_SET_PDO_CODE]: "SET_PDO",
    [CMD_SLOTS_CODE]: "SLOTS",
    [CMD_UNLOCK_CODE]: "UNLOCK",
    [CMD_SET_INFO_PWB]: "SET_INFO_PWB",
    [CMD_SET_INFO_BATTERY]: "SET_INFO_BATTERY",
    [CMD_PB_FW_VER_CODE]: "PB_FW_VER",
    [CMD_GET_FW_VER]: "GET_FW_VER",
    [CMD_PB_ENTER_BOOT_CODE]: "PB_ENTER_BOOT",
    [CMD_PB_FWU_HELLO_CODE]:  "PB_FWU_HELLO",
    [CMD_PB_FWU_BEGIN_CODE]:  "PB_FWU_BEGIN",
    [CMD_PB_FWU_DATA_CODE]:   "PB_FWU_DATA",
    [CMD_PB_FWU_END_CODE]:    "PB_FWU_END",
    [CMD_PB_FWU_ABORT_CODE]:  "PB_FWU_ABORT",
    [CMD_PB_FWU_EXIT_CODE]:   "PB_FWU_EXIT",
    [CMD_FWU_ENTER_CODE]: "FWU_ENTER",
    [CMD_FWU_HELLO_CODE]: "FWU_HELLO",
    [CMD_FWU_BEGIN_CODE]: "FWU_BEGIN",
    [CMD_FWU_DATA_CODE]:  "FWU_DATA",
    [CMD_FWU_END_CODE]:   "FWU_END",
    [CMD_FWU_ABORT_CODE]: "FWU_ABORT",
    [CMD_FWU_EXIT_CODE]:  "FWU_EXIT",
  };
  return commandNames[commandCode] || `UNKNOWN(0x${commandCode.toString(16)})`;
}

export abstract class BaseCommand {
  constructor(protected serialService: SerialService) {}

  protected async executeCommand(
    message: SerialMessage
  ): Promise<CommandResponse> {
    try {
      // Extract slot index from message data if present
      const slotIndex =
        message.data && message.data.length > 0 ? message.data[0] : undefined;

      // Log the start of the slot request
      const commandName = getCommandName(message.command);
      debug.slotRequest(commandName, message.boardAddress, slotIndex);

      // --no-retry (testing): a single attempt, so a link timeout surfaces
      // as-is instead of being absorbed here.
      const retries = isNoRetryMode() ? 0 : PB_TIMEOUT_RETRIES;
      rawTrace(
        "REQUEST",
        `${commandName} board=${message.boardAddress}` +
          (slotIndex !== undefined ? ` slot=${slotIndex}` : "")
      );

      let result: CommandResponse | undefined;
      for (let attempt = 0; attempt <= retries; attempt++) {
        const response = await this.serialService.sendMessage(message);
        if (isRawMode() && POWERBANK_ROUTED.has(message.command)) {
          await printStationTrace(this.serialService, message.boardAddress);
        }
        result = {
          success: response[2] === 0,
          status: response[2],
          data: response.subarray(3),
        };
        if (result.status !== STATUS_TIMEOUT) {
          break;
        }
        if (attempt < retries) {
          const delayMs = PB_TIMEOUT_RETRY_DELAYS_MS[attempt];
          rawTrace("RETRY", `${commandName} link timeout, CLI retry ${attempt + 1}/${retries} in ${delayMs}ms`);
          debug.log(
            `Powerbank link timeout on ${commandName} (board=${message.boardAddress}, slot=${slotIndex}), retrying ${attempt + 1}/${PB_TIMEOUT_RETRIES} after ${delayMs}ms`
          );
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      }

      // Log the end of the slot request
      debug.slotRequestEnd();

      return result!;
    } catch (error) {
      // A link failure explains itself; the stack is only useful for a bug.
      console.error(
        "Command execution failed:",
        error instanceof LinkError ? `Error: ${error.message}` : error
      );
      debug.slotRequestEnd();
      throw error;
    }
  }

  abstract execute(
    boardAddress: number,
    ...args: any[]
  ): Promise<CommandResponse>;
}
