import { Command } from "commander";
import { SerialService } from "../services/serial";
import { SlotsCommand } from "./commands/slots";
import { UnlockCommand } from "./commands/unlock";
import { logThrown } from "../../utils/command_error";
import { SLOT_INDEX_MINIMUM } from "../../utils/constants";
import { cliInputValidatorIndex } from "../../utils/cli_input_validator";
import { getSlotIndexMaximum } from "../../utils/model";
import { selectPort } from "../../utils/port_selector";

interface CommandOptions {
  port?: string;
  index?: string;
}

/** Resolve the serial port: explicit --port wins, else auto-detect / env. */
async function resolvePort(portOpt?: string): Promise<string> {
  return portOpt && portOpt.length > 0 ? portOpt : await selectPort();
}

/** Run `action` on a connected gateway; a failure is one stderr line, exit 1. */
async function withGateway(
  portOpt: string | undefined,
  action: (service: SerialService) => Promise<void>
): Promise<void> {
  let service: SerialService | null = null;
  try {
    service = new SerialService(await resolvePort(portOpt));
    await service.connect();
    await action(service);
  } catch (error) {
    logThrown(error);
    process.exit(1);
  } finally {
    await service?.disconnect();
  }
}

/** Query the slot map on an S0TTXX gateway. */
export async function runS0TTXXSlots(portOpt?: string): Promise<void> {
  await withGateway(portOpt, (service) => new SlotsCommand(service).execute());
}

/** Unlock a slot on an S0TTXX gateway. */
export async function runS0TTXXUnlock(
  index: number,
  portOpt?: string
): Promise<void> {
  await withGateway(portOpt, (service) => new UnlockCommand(service).execute(index));
}

/**
 * Register S0TTXX commands. The gateway must be running the local serial
 * connector build (flash.sh --local); connect station_cli to the USART1
 * USB-serial cable.
 */
export function registerS0TTXXCommands(program: Command): void {
  program
    .command("s0ttxx-query")
    .alias("s0-query")
    .description("Get the slot map (sends cmd CQ → gateway forwards {0@CQ,0,0,<crc>})")
    .option("-p, --port <port>", 'Serial port, e.g. COM3 or /dev/ttyUSB0 (default: STATION_CLI_PORT, else auto-detect; see "station-cli ports")')
    .action(async (options: CommandOptions) => {
      await runS0TTXXSlots(options.port);
    });

  program
    .command("s0ttxx-unlock")
    .alias("s0-unlock")
    .description("Unlock a slot (sends cmd FB → gateway forwards {0@FB,0,<ts>,<slot>,<crc>})")
    .requiredOption(
      "-i, --index <index>",
      `Slot index (${SLOT_INDEX_MINIMUM}-${getSlotIndexMaximum()})`,
      cliInputValidatorIndex
    )
    .option("-p, --port <port>", 'Serial port, e.g. COM3 or /dev/ttyUSB0 (default: STATION_CLI_PORT, else auto-detect; see "station-cli ports")')
    .action(async (options: CommandOptions) => {
      await runS0TTXXUnlock(parseInt(options.index as string), options.port);
    });
}
