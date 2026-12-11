import * as fs from "node:fs";
import * as path from "node:path";

import { Command } from "commander";
import {
  MAXIMUM_POWER_LEVEL,
  MAXIMUM_SLOT_ADDRESS,
  STATUS_READ_ATTEMPTS,
  MINIMUM_BOARD_ADDRESS,
  SLOT_INDEX_MINIMUM,
  SLOT_LOCKED,
  CMD_GET_FW_VER,
  STATUS_ERR_INTERNAL,
  PB_STATUS_CHARGING,
  CHARGE_DISABLE_SETTLE_MS,
} from "../../utils/constants";
import { PbLinkStatsCommand } from "./commands/pb_link_stats";
import { StatsCommand } from "./commands/stats";
import {
  SlotState,
  SlotError,
  SlotErrorInfo,
  SlotsResponse,
  SlotsInfo,
} from "../protocol/types";
import { debug } from "../../utils/debug";
import { selectPort } from "../../utils/port_selector";
import { isNoRetryMode } from "../../utils/test_modes";
import { getStatusMessage, getStatusCode } from "../utils/status";
import {
  calculatePowerLevel,
  isLowVoltage,
  reportedPowerLevel,
} from "../utils/power_level";
import { selectChargingSlot } from "../utils/charge_schedule";
import {
  RestingVoltage,
  REST_RECORD_KEEP_MS,
  RestStore,
  loadRestStore,
  nextRestRecord,
  rearmBlocked,
  armedForMs,
  restKey,
  restingVoltage,
  saveRestStore,
} from "../utils/rest_voltage";
import {
  defaultBatteryParams,
  isBatteryInfoValid,
  isUnprovenFull,
  DEFAULT_TOTAL_CHARGE_MAH,
  DEFAULT_CURRENT_CHARGE_MAH,
  DEFAULT_CUTOFF_CHARGE_MAH,
} from "../utils/battery_info";
import { logger } from "../../utils/logger";
import { SerialService } from "../services/serial";
import { SlotsCommand } from "./commands/slots";
import { StatusCommand } from "./commands/status";
import { UnlockCommand } from "./commands/unlock";
import { ChargeCommand } from "./commands/charge";
import {
  InitializePowerbankCommand,
  InitializePowerbankOutcome,
  NothingWrittenError,
} from "./commands/initialize_powerbank";
import { SetBatteryInfoCommand } from "./commands/set_battery_info";
import {
  mapBoardToSlot,
  mapSlotToBoard,
  SLOT_IS_DISABLED_DEFAULT_VALUE,
  SLOT_IS_LOCKED_DEFAULT_VALUE,
} from "../utils/slot_mapping";
import { PbEnterBootCommand } from "./commands/pb_enter_boot";
import { PbFwuHelloCommand, PbFwuHelloInfo } from "./commands/pb_fwu_hello";
import { PbFwuExitCommand } from "./commands/pb_fwu_exit";
import { runPbFirmwareUpdate } from "./commands/pb_firmware_update";
import { runStationFirmwareUpdate } from "./commands/firmware_update";
import { FwuHelloCommand, FwuHelloInfo } from "./commands/fwu_hello";
import { FwuEnterCommand } from "./commands/fwu_enter";
import { FwuExitCommand } from "./commands/fwu_exit";
import { PbFirmwareCommand } from "./commands/pb_firmware";
import { registerFwuCommands, withFirmwareLock } from "./commands/fwu_commands";
import { resolveImageVersion } from "../fwu/image_version";
import { manualImageVerifier } from "../fwu/manual_image";
import {
  cliInputValidatorEnable,
  cliInputValidatorIndex,
} from "../../utils/cli_input_validator";
import { getMaximumBoardAddress, getSlotIndexMaximum } from "../../utils/model";

interface CommandOptions {
  port: string;
  board: string;
  slot: string;
  index: string;
  enable?: string;
  addresses?: string;
  id?: string;
  totalCharge?: string;
  currentCharge?: string;
  cutoffCharge?: string;
  cycles?: string;
  image?: string;
  appVersion?: string;
  verbose?: boolean;
  interChunkDelay?: string;
  allowUnsigned?: boolean;
}

/**
 * Execute an S1TTXX unlock for a given slot index.
 *
 * Make-before-break: before firing the eject solenoid, charging is disabled on
 * the target slot (CMD_SET_CHARGE=0) and the function waits
 * `CHARGE_DISABLE_SETTLE_MS` for the charge FET to open and current to decay,
 * so the pogo contacts separate unloaded and don't draw a DC arc. The command
 * is per-slot, so powerbanks in the other slots keep charging. If charging
 * can't be confirmed off (empty slot, no ACK, or the charge command throws) the
 * unlock still proceeds — never trap a customer's pack — and a warning is
 * written to stderr; stdout stays clean JSON.
 *
 * Prints a JSON result object to stdout with:
 *   - `success` (boolean) — whether the eject command was accepted
 *   - `executionTimeMs` (number) — wall-clock time, includes the settle delay
 *   - `timestamp` (string, ISO 8601)
 *   - `slotIndex` (number) — the requested 1-based slot
 *   - `boardAddress`, `slotInBoard` (number) — decoded board/slot position
 *   - `chargeDisabledBeforeUnlock` (boolean) — true if charge-off was confirmed
 *     before ejecting; false if the unlock proceeded without that guarantee
 *   - `error` ({ code, message } | null) — populated when `success` is false
 *
 * The `chargeDisabledBeforeUnlock` field is additive; consumers that don't read
 * it (e.g. older kiosk builds) are unaffected.
 */
export async function runS1TTXXUnlock(index: number): Promise<void> {
  const startTime = Date.now();
  try {
    const port = await selectPort();
    const service = new SerialService(port);
    await service.connect();

    // Make-before-break: disable charging on THIS slot and let the charge FET
    // open / current decay before firing the eject solenoid. Breaking the pogo
    // contacts under load draws a DC arc that erodes them over many cycles; the
    // pack firmware only cuts charge reactively (up to ~1 s after it has already
    // lost contact), far too late to help. CMD_SET_CHARGE is per-slot, so this
    // only ever stops the pack being ejected — the powerbanks in the other
    // slots keep charging undisturbed.
    let chargeDisabledBeforeUnlock = false;
    try {
      const chargeResponse = await new ChargeCommand(service).execute(
        index,
        false
      );
      chargeDisabledBeforeUnlock = chargeResponse.success;
      if (chargeResponse.success) {
        // Settle: wait for the charge FET to open and current to decay before
        // the contacts physically separate.
        await new Promise((resolve) =>
          setTimeout(resolve, CHARGE_DISABLE_SETTLE_MS)
        );
      } else {
        // Couldn't confirm charge-off (e.g. empty slot, or pack didn't ACK).
        // Proceed with the unlock anyway — never trap a customer's powerbank —
        // but flag it. Warning goes to stderr so the stdout JSON stays parseable.
        logger.error(
          `Warning: could not disable charging on slot ${index} before unlock ` +
            `(status ${chargeResponse.status}: ${getStatusMessage(
              chargeResponse.status
            )}). Proceeding with unlock; contacts may break under load.`
        );
      }
    } catch (chargeError) {
      logger.error(
        `Warning: charge-disable command failed before unlock on slot ${index}: ` +
          `${
            chargeError instanceof Error ? chargeError.message : "unknown error"
          }. Proceeding with unlock.`
      );
    }

    const command = new UnlockCommand(service);
    const response = await command.execute(index);

    const endTime = Date.now();
    const executionTime = endTime - startTime;

    const result = {
      success: response.success,
      executionTimeMs: executionTime,
      timestamp: new Date().toISOString(),
      slotIndex: index,
      boardAddress: Math.floor((index - 1) / 6),
      slotInBoard: (index - 1) % 6,
      chargeDisabledBeforeUnlock,
      // Additive stable token (null on success); older consumers ignore it and
      // can still read `error.code`/`error.message`.
      errorCode: response.success ? null : getStatusCode(response.status),
      error: response.success
        ? null
        : {
            code: response.status,
            message: getStatusMessage(response.status),
          },
    };

    logger.log(JSON.stringify(result, null, 2));

    await service.disconnect();
  } catch (error) {
    const endTime = Date.now();
    const executionTime = endTime - startTime;

    const result = {
      success: false,
      executionTimeMs: executionTime,
      timestamp: new Date().toISOString(),
      slotIndex: index,
      boardAddress: Math.floor((index - 1) / 6),
      slotInBoard: (index - 1) % 6,
      // Additive stable token for a thrown failure (e.g. no serial port, connect
      // failure) — distinct from a device-reported protocol status.
      errorCode: "EXCEPTION",
      error: {
        code: -1,
        message: error instanceof Error ? error.message : "Unknown error",
      },
    };

    logger.log(JSON.stringify(result, null, 2));
    process.exit(1);
  }
}

/**
 * Read a docked pack's status and return the parsed info, or null when the
 * read failed or came back as something other than a status payload.
 */
async function readPowerbankInfo(
  statusCommand: StatusCommand,
  boardAddress: number,
  slotIndex: number
): Promise<any | null> {
  try {
    const response = await statusCommand.execute(boardAddress, slotIndex);
    if (!response.success || response.data.length === 0) {
      return null;
    }
    return JSON.parse(response.data.toString());
  } catch {
    return null;
  }
}

/** Decode the outcome InitializePowerbankCommand packs into its response. */
function parseInitializeOutcome(
  data: Buffer
): InitializePowerbankOutcome | null {
  try {
    return JSON.parse(data.toString()) as InitializePowerbankOutcome;
  } catch {
    return null;
  }
}

/**
 * Execute S1TTXX for all slots.
 */
export async function runS1TTXXSlots(
  options: { chargingEnabled?: boolean } = {}
): Promise<void> {
  const chargingEnabled = options.chargingEnabled ?? true;
  // --no-retry (testing): read each slot once, so a failed read is reported
  // instead of being retried away.
  const statusReadAttempts = isNoRetryMode() ? 1 : STATUS_READ_ATTEMPTS;
  const startTime = Date.now();
  try {
    const slots: SlotsInfo[] = [];
    const errors: SlotErrorInfo[] = [];

    const port = await selectPort();
    const service = new SerialService(port);
    await service.connect();

    const command = new SlotsCommand(service);
    const statusCommand = new StatusCommand(service);
    const chargeCommand = new ChargeCommand(service);
    const setBatteryInfoCommand = new SetBatteryInfoCommand(service);

    // What the last scan armed, and each pack's last voltage with its charger
    // off: a reading taken on an armed pack may be the charger rail, not the
    // cells (see rest_voltage.ts).
    const restStore = loadRestStore();
    const nextRestStore: RestStore = {};
    const seenKeys = new Set<string>();

    for (let i = 0; i <= getMaximumBoardAddress(); i++) {
      try {
        const response = await command.execute(i);

        if (response.success) {
          try {
            const slotsInfo = JSON.parse(response.data.toString());
            debug.success("Slots status: ", slotsInfo);

            // Phase 1: Collect slot information for this board
            const boardSlots: Array<{
              slotIndex: number;
              isPowerbankPresent: boolean;
              powerBankInfo: any;
              powerLevel: number;
              packVoltageMv: number;
              needsCharging: boolean;
              holdOff: boolean;
              rearmBlocked: boolean;
              armedForMs: number | undefined;
              resting: RestingVoltage | null;
            }> = [];

            for (let j = 0; j <= MAXIMUM_SLOT_ADDRESS; j++) {
              const isPowerbankPresent = slotsInfo.lockedSlots[j] == SLOT_LOCKED;
              let powerBankInfo = null;
              let powerLevel = 0;
              let packVoltageMv = 0;
              let needsCharging = false;
              let resting: RestingVoltage | null = null;

              if (isPowerbankPresent) {
                // Retry the read before giving up on the slot. A slot whose
                // status read fails leaves powerBankInfo null, which excludes
                // it from both selection passes below while Phase 3 still
                // sends it CMD_SET_CHARGE(false); without the retry a single
                // flaky poll is enough to turn a *charging* pack's charger
                // off. Failures are still reported via errors[], so "read
                // failed" stays distinguishable from "idle"; only the last
                // attempt's failure is recorded.
                for (
                  let attempt = 1;
                  attempt <= statusReadAttempts && powerBankInfo === null;
                  attempt++
                ) {
                const isLastAttempt = attempt === statusReadAttempts;
                // Get status of powerbank
                try {
                  const statusResponse = await statusCommand.execute(i, j);
                  if (statusResponse.success) {
                    powerBankInfo = JSON.parse(statusResponse.data.toString());

                    if (!isBatteryInfoValid(powerBankInfo)) {
                      // Look twice before rewriting anything. A real fault is
                      // stored in the pack's flash and reads the same every
                      // time; a single garbled status frame also parses as an
                      // impossible nameplate, and acting on one is expensive —
                      // the reset writes DEFAULT_CHARGE_PERCENT, so a full pack
                      // starts reporting 30% and has to recharge to re-learn
                      // its counter. Packs sit here for hours being polled, so
                      // even a rare misread gets plenty of chances to fire.
                      const confirmInfo = await readPowerbankInfo(
                        statusCommand,
                        i,
                        j
                      );

                      if (confirmInfo !== null && isBatteryInfoValid(confirmInfo)) {
                        debug.log(
                          `Slot ${mapBoardToSlot(i, j)}: battery parameters ` +
                            `read as invalid once and sound on re-read ` +
                            `(total=${confirmInfo?.totalCharge}, ` +
                            `current=${confirmInfo?.currentCharge}, ` +
                            `cutoff=${confirmInfo?.cutoffCharge}); not resetting.`
                        );
                        powerBankInfo = confirmInfo;
                      } else {
                        // Impossible parameters: the pack reads 0% forever and
                        // terminates charging against a nameplate that makes no
                        // sense, so it reports itself full and is skipped below.
                        // Reset it to the factory values and re-read, so it can
                        // charge again on this very run.
                        const bad = confirmInfo ?? powerBankInfo;
                        logger.error(
                          `Slot ${mapBoardToSlot(i, j)}: invalid battery ` +
                            `parameters (total=${bad?.totalCharge}, ` +
                            `current=${bad?.currentCharge}, ` +
                            `cutoff=${bad?.cutoffCharge}) — resetting.`
                        );
                        const resetResponse =
                          await setBatteryInfoCommand.execute(
                            i,
                            j,
                            defaultBatteryParams()
                          );
                        if (resetResponse.success) {
                          const rereadInfo = await readPowerbankInfo(
                            statusCommand,
                            i,
                            j
                          );
                          if (rereadInfo !== null) {
                            powerBankInfo = rereadInfo;
                          }
                        }
                      }
                    }

                    const currentCharge =
                      parseInt(powerBankInfo?.currentCharge) || 0;
                    const totalCharge =
                      parseInt(powerBankInfo?.totalCharge) || 0;
                    const cutoffCharge =
                      parseInt(powerBankInfo?.cutoffCharge) || 0;
                    resting = restingVoltage(
                      powerBankInfo?.packVoltageMv,
                      powerBankInfo?.status,
                      restStore[restKey(mapBoardToSlot(i, j), powerBankInfo?.serial)],
                      startTime
                    );
                    packVoltageMv = resting.mv;

                    powerLevel = calculatePowerLevel(
                      currentCharge,
                      totalCharge,
                      cutoffCharge
                    );

                    needsCharging = powerLevel < MAXIMUM_POWER_LEVEL;
                  } else if (isLastAttempt) {
                    errors.push({
                      index: mapBoardToSlot(i, j),
                      boardAddress: i,
                      slotIndex: j,
                      error: SlotError.STATUS_COMMAND_FAILED,
                      message: getStatusMessage(statusResponse.status),
                    });
                  }
                } catch (error) {
                  if (isLastAttempt) {
                    errors.push({
                      index: mapBoardToSlot(i, j),
                      boardAddress: i,
                      slotIndex: j,
                      error: SlotError.CONNECTION_ERROR,
                      message:
                        error instanceof Error ? error.message : "Unknown error",
                    });
                  }
                }
                }
              }

              boardSlots.push({
                slotIndex: j,
                isPowerbankPresent,
                powerBankInfo,
                powerLevel,
                packVoltageMv,
                needsCharging,
                holdOff: resting?.holdOff ?? false,
                rearmBlocked:
                  powerBankInfo !== null &&
                  rearmBlocked(
                    restStore[restKey(mapBoardToSlot(i, j), powerBankInfo?.serial)],
                    startTime
                  ),
                armedForMs: armedForMs(
                  powerBankInfo !== null
                    ? restStore[restKey(mapBoardToSlot(i, j), powerBankInfo?.serial)]
                    : undefined,
                  startTime
                ),
                resting,
              });
            }

            // Phase 2: Determine which slot (if any) should charge — one per
            // board, none at all when charging is switched off (--no-charge).
            const chargingSlotIndex = selectChargingSlot(boardSlots, {
              chargingEnabled,
            });

            // Phase 3: Apply charging commands and build response
            for (const slot of boardSlots) {
              const shouldCharge = slot.slotIndex === chargingSlotIndex;

              // Send charge command for available slots
              if (slot.isPowerbankPresent) {
                await chargeCommand.execute(
                  mapBoardToSlot(i, slot.slotIndex),
                  shouldCharge
                );
              }

              const serial = slot.powerBankInfo?.serial;
              if (serial && slot.resting) {
                const key = restKey(mapBoardToSlot(i, slot.slotIndex), serial);
                seenKeys.add(key);
                nextRestStore[key] = nextRestRecord(
                  slot.resting,
                  restStore[key],
                  shouldCharge,
                  startTime
                );
              }

              slots.push({
                powerBank: slot.powerBankInfo
                  ? {
                      id: slot.powerBankInfo?.serial,
                      // Published level: never one the pack's voltage or
                      // charge history contradicts, so it is not rented on
                      // a guess. Charge arbitration above still ranks on
                      // slot.powerLevel: ranked at 0 such a pack would take
                      // the board's only charge turn from packs that can
                      // use it.
                      powerLevel: reportedPowerLevel(
                        slot.powerLevel,
                        slot.powerBankInfo,
                        slot.packVoltageMv
                      ),
                      chargeUnproven: isUnprovenFull(
                        slot.powerBankInfo,
                        slot.packVoltageMv
                      ),
                      status: slot.powerBankInfo?.status,
                      packVoltageMv: slot.packVoltageMv,
                      lowVoltage: isLowVoltage(
                        slot.powerBankInfo?.status,
                        slot.packVoltageMv
                      ),
                      // Raw gauge bookkeeping, so a fleet fault (frozen
                      // counter, collapsed or inverted anchors, flash wear via
                      // cycles) is visible without SSH. Additive: consumers
                      // that do not know these keys ignore them.
                      currentCharge: parseInt(slot.powerBankInfo?.currentCharge) || 0,
                      totalCharge: parseInt(slot.powerBankInfo?.totalCharge) || 0,
                      cutoffCharge: parseInt(slot.powerBankInfo?.cutoffCharge) || 0,
                      cycles: parseInt(slot.powerBankInfo?.cycles) || 0,
                    }
                  : null,
                isPowerbankPresent: slot.isPowerbankPresent,
                isCharging: shouldCharge,
                isLocked: SLOT_IS_LOCKED_DEFAULT_VALUE,
                index: mapBoardToSlot(i, slot.slotIndex),
                state:
                  slot.powerBankInfo !== null
                    ? SlotState.available
                    : SlotState.empty,
                disabled: SLOT_IS_DISABLED_DEFAULT_VALUE,
                boardAddress: i,
                slotIndex: slot.slotIndex,
              });
            }
          } catch (error) {
            errors.push({
              index: -1,
              boardAddress: i,
              slotIndex: -1,
              error: SlotError.INVALID_RESPONSE,
              message:
                "Failed to parse slots info response: " +
                (error instanceof Error ? error.message : "Unknown error"),
            });
          }
        } else {
          errors.push({
            index: -1,
            boardAddress: i,
            slotIndex: -1,
            error: SlotError.SLOTS_COMMAND_FAILED,
            message: getStatusMessage(response.status),
          });
        }
      } catch (error) {
        // Handle timeout or connection errors for this board
        // Log the error and continue to the next board
        const errorMessage =
          error instanceof Error ? error.message : "Unknown error";
        errors.push({
          index: -1,
          boardAddress: i,
          slotIndex: -1,
          error: SlotError.CONNECTION_ERROR,
          message: `Board ${i} not responding: ${errorMessage}`,
        });
        logger.error(`Error communicating with board ${i}: ${errorMessage}`);
        // Continue to next board
        continue;
      }
    }

    // Packs this scan could not read (a board that did not answer) keep their
    // record for a day; a pack that has left the station is then forgotten.
    for (const [key, record] of Object.entries(restStore)) {
      if (
        !seenKeys.has(key) &&
        startTime - record.restAtMs < REST_RECORD_KEEP_MS
      ) {
        nextRestStore[key] = record;
      }
    }
    saveRestStore(nextRestStore);

    const endTime = Date.now();
    const executionTime = endTime - startTime;

    const response: SlotsResponse = {
      success: errors.length === 0,
      slots,
      errors,
      executionTimeMs: executionTime,
      timestamp: new Date().toISOString(),
      chargingEnabled,
    };

    logger.log(JSON.stringify(response, null, 2));

    await service.disconnect();
  } catch (error) {
    logger.error("Error:", error);
    process.exit(1);
  }
}

/**
 * Register all S1TTXX commands to the Commander program
 * @param program - Commander program instance
 */
export function registerS1TTXXCommands(program: Command): void {
  // Headless firmware-update engine: fw-status / fw-plan / fw-apply.
  // Kept in its own module so this file stays a flat list of one-shot
  // device commands; the engine that composes them lives in ../../fwu.
  registerFwuCommands(program);

  // Status command used to get the status of a powerbank in a specific board and slot
  program
    .command("status")
    .description("Get the status of a powerbank in a specific index")
    .requiredOption(
      "-i, --index <index>",
      `Slot index (${SLOT_INDEX_MINIMUM}-${getSlotIndexMaximum()})`,
      cliInputValidatorIndex
    )
    .action(async (options: CommandOptions) => {
      const startTime = Date.now();
      try {
        const port = await selectPort();
        const service = new SerialService(port);
        await service.connect();

        const command = new StatusCommand(service);
        const slotsCommand = new SlotsCommand(service);
        const slotMapping = mapSlotToBoard(parseInt(options.index));
        // Check occupancy using SlotsCommand
        let isAvailable: boolean;

        const slotsResp = await slotsCommand.execute(slotMapping.boardAddress);

        if (!slotsResp.success) {
          let error = {
            index: parseInt(options.index),
            boardAddress: slotMapping.boardAddress,
            slotIndex: slotMapping.slotInBoard,
            error: SlotError.SLOTS_COMMAND_FAILED,
            message: getStatusMessage(slotsResp.status),
          };
          logger.log(JSON.stringify(error, null, 2));
          await service.disconnect();
        } else {
          // Check if slot is available.
          // Occupancy comes from the lock bitmap, the same source `slots`
          // uses (see runS1TTXXSlots). It used to be read from the fill
          // bitmap here, which made the two commands disagree about the same
          // slot: a station that sets the fill bit on an empty slot produced
          // `state: "empty"` with `isPowerbankPresent: true` in one object.
          const slotsInfo = JSON.parse(slotsResp.data.toString());
          isAvailable =
            slotsInfo.lockedSlots[slotMapping.slotInBoard] == SLOT_LOCKED;
          const isPowerbankPresent = isAvailable;

          // If slot is empty, return early with a clear response
          if (!isAvailable) {
            const endTime = Date.now();
            const executionTime = endTime - startTime;
            const result = {
              success: true,
              executionTimeMs: executionTime,
              timestamp: new Date().toISOString(),
              slot: {
                powerBank: null,
                isPowerbankPresent,
                isCharging: false,
                isLocked: SLOT_IS_LOCKED_DEFAULT_VALUE,
                index: parseInt(options.index),
                state: SlotState.empty,
                disabled: SLOT_IS_DISABLED_DEFAULT_VALUE,
                boardAddress: slotMapping.boardAddress,
                slotIndex: slotMapping.slotInBoard,
              },
            };
            logger.log(JSON.stringify(result, null, 2));
            await service.disconnect();
          } else {
            const response = await command.execute(
              slotMapping.boardAddress,
              slotMapping.slotInBoard
            );

            if (response.success) {
              const powerBankInfo = JSON.parse(response.data.toString());
              const powerLevel = calculatePowerLevel(
                powerBankInfo?.currentCharge,
                powerBankInfo?.totalCharge,
                powerBankInfo?.cutoffCharge
              );
              // Same rules as `slots`, so the two commands never disagree
              // about one pack: a pack `slots` left armed is judged on its
              // last voltage with the charger off. Read-only here.
              const packVoltageMv = restingVoltage(
                powerBankInfo?.packVoltageMv,
                powerBankInfo?.status,
                loadRestStore()[
                  restKey(parseInt(options.index), powerBankInfo?.serial)
                ],
                startTime
              ).mv;
              const chargeUnproven = isUnprovenFull(
                powerBankInfo,
                packVoltageMv
              );

              const endTime = Date.now();
              const executionTime = endTime - startTime;

              const result = {
                success: response.success,
                executionTimeMs: executionTime,
                timestamp: new Date().toISOString(),
                slot: {
                  powerBank: {
                    id: powerBankInfo?.serial,
                    powerLevel: reportedPowerLevel(
                      powerLevel,
                      powerBankInfo,
                      packVoltageMv
                    ),
                    chargeUnproven,
                    status: powerBankInfo?.status,
                    packVoltageMv: packVoltageMv,
                    lowVoltage: isLowVoltage(
                      powerBankInfo?.status,
                      packVoltageMv
                    ),
                    // Raw telemetry CMD_STATUS already returned. It used to
                    // be read only to compute powerLevel and then dropped,
                    // which left every consumer recording zeros for it.
                    timestamp: powerBankInfo?.timestamp,
                    totalCharge: powerBankInfo?.totalCharge,
                    currentCharge: powerBankInfo?.currentCharge,
                    cutoffCharge: powerBankInfo?.cutoffCharge,
                    cycles: powerBankInfo?.cycles,
                  },
                  isPowerbankPresent,
                  isCharging: powerBankInfo?.status === PB_STATUS_CHARGING,
                  isLocked: SLOT_IS_LOCKED_DEFAULT_VALUE,
                  index: parseInt(options.index),
                  state: SlotState.available,
                  disabled: SLOT_IS_DISABLED_DEFAULT_VALUE,
                  boardAddress: slotMapping.boardAddress,
                  slotIndex: slotMapping.slotInBoard,
                },
              };

              logger.log(JSON.stringify(result, null, 2));
            } else {
              const endTime = Date.now();
              const executionTime = endTime - startTime;

              const result = {
                success: false,
                executionTimeMs: executionTime,
                timestamp: new Date().toISOString(),
                slotIndex: parseInt(options.index),
                boardAddress: slotMapping.boardAddress,
                slotInBoard: slotMapping.slotInBoard,
                isEmpty: !isAvailable,
                error: {
                  code: response.status,
                  message: getStatusMessage(response.status),
                },
              };

              logger.log(JSON.stringify(result, null, 2));
              if (response.status === STATUS_ERR_INTERNAL) {
                logger.error("\nPossible solutions:");
                logger.error("1. Try resetting the device");
                logger.error("2. Check if the powerbank is properly inserted");
                logger.error("3. Try a different slot");
              }
            }

            await service.disconnect();
          }
        }
      } catch (error) {
        const endTime = Date.now();
        const executionTime = endTime - startTime;

        const slotMapping = mapSlotToBoard(parseInt(options.index));
        const result = {
          success: false,
          executionTimeMs: executionTime,
          timestamp: new Date().toISOString(),
          slotIndex: parseInt(options.index),
          boardAddress: slotMapping.boardAddress,
          slotInBoard: slotMapping.slotInBoard,
          error: {
            code: -1,
            message: error instanceof Error ? error.message : "Unknown error",
          },
        };

        logger.log(JSON.stringify(result, null, 2));
        process.exit(1);
      }
    });

  // Enable/Disable charging
  program
    .command("charge")
    .description("Enable or disable charging for a specific slot")
    .requiredOption(
      "-i, --index <index>",
      `Slot index (${SLOT_INDEX_MINIMUM}-${getSlotIndexMaximum()})`,
      cliInputValidatorIndex
    )
    .requiredOption(
      "-e, --enable <enable>",
      "Enable charging (true/false)",
      cliInputValidatorEnable
    )
    .action(async (options: CommandOptions) => {
      const startTime = Date.now();
      try {
        const port = await selectPort();
        const service = new SerialService(port);
        await service.connect();

        const command = new ChargeCommand(service);
        const response = await command.execute(
          parseInt(options.index),
          options.enable === "true" ? true : false
        );

        const endTime = Date.now();
        const executionTime = endTime - startTime;

        const result = {
          success: response.success,
          executionTimeMs: executionTime,
          timestamp: new Date().toISOString(),
          slotIndex: parseInt(options.index),
          boardAddress: Math.floor((parseInt(options.index) - 1) / 6),
          slotInBoard: (parseInt(options.index) - 1) % 6,
          chargingEnabled: options.enable === "true" ? true : false,
          error: response.success
            ? null
            : {
                code: response.status,
                message: getStatusMessage(response.status),
              },
        };

        logger.log(JSON.stringify(result, null, 2));

        await service.disconnect();
      } catch (error) {
        const endTime = Date.now();
        const executionTime = endTime - startTime;

        const result = {
          success: false,
          executionTimeMs: executionTime,
          timestamp: new Date().toISOString(),
          slotIndex: parseInt(options.index),
          boardAddress: Math.floor((parseInt(options.index) - 1) / 6),
          slotInBoard: (parseInt(options.index) - 1) % 6,
          chargingEnabled: !!options.enable,
          error: {
            code: -1,
            message: error instanceof Error ? error.message : "Unknown error",
          },
        };

        logger.log(JSON.stringify(result, null, 2));
        process.exit(1);
      }
    });

  // Initialize powerbank
  program
    .command("initialize-powerbank")
    .description("Initialize a powerbank with ID and battery information")
    .requiredOption(
      "-i, --index <index>",
      `Slot index (${SLOT_INDEX_MINIMUM}-${getSlotIndexMaximum()})`,
      cliInputValidatorIndex
    )
    .requiredOption(
      "--id <serialNumber>",
      "Powerbank serial number (exactly 10 characters)",
      (value: string) => {
        if (value.length !== 10) {
          throw new Error("Serial number must be exactly 10 characters");
        }
        return value;
      }
    )
    .option(
      "--total-charge <mAh>",
      `Total battery capacity in mAh (default: ${DEFAULT_TOTAL_CHARGE_MAH})`,
      (value: string) => {
        const charge = parseInt(value);
        if (isNaN(charge) || charge < 0 || charge > 65535) {
          throw new Error("Total charge must be between 0 and 65535 mAh");
        }
        return value;
      }
    )
    .option(
      "--current-charge <mAh>",
      `Current battery charge in mAh (default: ${DEFAULT_CURRENT_CHARGE_MAH})`,
      (value: string) => {
        const charge = parseInt(value);
        if (isNaN(charge) || charge < 0 || charge > 65535) {
          throw new Error("Current charge must be between 0 and 65535 mAh");
        }
        return value;
      }
    )
    .option(
      "--cutoff-charge <mAh>",
      `Cutoff battery charge in mAh (default: ${DEFAULT_CUTOFF_CHARGE_MAH})`,
      (value: string) => {
        const charge = parseInt(value);
        if (isNaN(charge) || charge < 0 || charge > 65535) {
          throw new Error("Cutoff charge must be between 0 and 65535 mAh");
        }
        return value;
      }
    )
    .option(
      "--cycles <count>",
      "Battery cycle count (default: 0)",
      (value: string) => {
        const cycles = parseInt(value);
        if (isNaN(cycles) || cycles < 0 || cycles > 65535) {
          throw new Error("Cycles must be between 0 and 65535");
        }
        return value;
      }
    )
    .action(async (options: CommandOptions) => {
      const startTime = Date.now();
      try {
        if (!options.id) {
          logger.error("Serial number (--id) is required");
          process.exit(1);
        }

        const serialNumber = options.id;
        const timestamp = Math.floor(Date.now() / 1000);
        // Forward only what the operator actually passed and let the command
        // resolve the defaults. Resolving them here too is what made
        // `--total-charge 0` lie: "0" is a truthy string, so this layer sent a
        // numeric 0 and reported it, while the layer below treated that 0 as
        // "not supplied" and wrote the default instead.
        const optionalInt = (value: string | undefined): number | undefined =>
          value === undefined ? undefined : parseInt(value);

        const port = await selectPort();
        const service = new SerialService(port);
        await service.connect();

        const slotMapping = mapSlotToBoard(parseInt(options.index));
        const command = new InitializePowerbankCommand(service);
        const response = await command.execute(
          slotMapping.boardAddress,
          slotMapping.slotInBoard,
          {
            serialNumber,
            timestamp,
            cycles: optionalInt(options.cycles),
            totalCharge: optionalInt(options.totalCharge),
            currentCharge: optionalInt(options.currentCharge),
            cutoffCharge: optionalInt(options.cutoffCharge),
          }
        );

        const endTime = Date.now();
        const executionTime = endTime - startTime;

        const outcome = parseInitializeOutcome(response.data);
        const requested = outcome?.written ?? null;

        if (response.success) {
          // `powerbank` reports what the pack holds, read back after the
          // write, not what was asked for: CMD_SET_INFO_* acknowledges that a
          // command was accepted, never that the value landed intact. When the
          // read-back itself fails, `verified` is false and the requested
          // values are shown instead — flagged rather than passed off as
          // confirmation. `requested` is kept alongside so the two can be
          // compared; a small drift in currentCharge is the gauge, not a fault.
          const verified = outcome?.verified ?? null;
          const result = {
            success: true,
            executionTimeMs: executionTime,
            timestamp: new Date().toISOString(),
            slotIndex: parseInt(options.index),
            boardAddress: slotMapping.boardAddress,
            slotInBoard: slotMapping.slotInBoard,
            verified: verified !== null,
            verificationError: outcome?.verificationError ?? null,
            powerbank: {
              serialNumber:
                verified?.serial ?? requested?.serialNumber ?? serialNumber,
              manufacturingTimestamp:
                verified?.timestamp ??
                requested?.manufacturingTimestamp ??
                timestamp,
              cycles: verified?.cycles ?? requested?.cycles ?? 0,
              totalCharge: verified?.totalCharge ?? requested?.totalCharge,
              currentCharge: verified?.currentCharge ?? requested?.currentCharge,
              cutoffCharge: verified?.cutoffCharge ?? requested?.cutoffCharge,
            },
            requested,
          };
          logger.log(JSON.stringify(result, null, 2));
        } else {
          // Say which of the two writes landed. They commit separately, so
          // "failed" on its own leaves the operator unable to tell a pack that
          // was left untouched from one that was half-written.
          const result = {
            success: false,
            executionTimeMs: executionTime,
            timestamp: new Date().toISOString(),
            slotIndex: parseInt(options.index),
            boardAddress: slotMapping.boardAddress,
            slotInBoard: slotMapping.slotInBoard,
            failedStage: outcome?.stage ?? null,
            batteryInfoWritten: outcome?.batteryInfoWritten ?? null,
            powerbankInfoWritten: outcome?.powerbankInfoWritten ?? null,
            requested,
            error: {
              code: response.status,
              message: getStatusMessage(response.status),
            },
          };
          logger.log(JSON.stringify(result, null, 2));
          process.exit(1);
        }

        await service.disconnect();
      } catch (error) {
        const endTime = Date.now();
        const executionTime = endTime - startTime;

        const slotMapping = mapSlotToBoard(parseInt(options.index));
        // A refused request never reached the pack, so it can be reported as
        // untouched. Anything else failed mid-flight, where the pack's state is
        // genuinely unknown (null) — which is not the same as unchanged.
        const refusedBeforeWriting = error instanceof NothingWrittenError;
        const result = {
          success: false,
          executionTimeMs: executionTime,
          timestamp: new Date().toISOString(),
          slotIndex: parseInt(options.index),
          boardAddress: slotMapping.boardAddress,
          slotInBoard: slotMapping.slotInBoard,
          failedStage: refusedBeforeWriting ? "validation" : null,
          batteryInfoWritten: refusedBeforeWriting ? false : null,
          powerbankInfoWritten: refusedBeforeWriting ? false : null,
          error: {
            code: -1,
            message: error instanceof Error ? error.message : "Unknown error",
          },
        };

        logger.log(JSON.stringify(result, null, 2));
        process.exit(1);
      }
    });

  // Get firmware version
  program
    .command("firmware")
    .description("Get firmware version")
    .requiredOption("-b, --board <address>", `Board address (${MINIMUM_BOARD_ADDRESS}-${getMaximumBoardAddress()})`)
    .action(async (options: CommandOptions) => {
      const startTime = Date.now();
      const boardAddress = parseInt(options.board);
      try {
        const port = await selectPort();
        const service = new SerialService(port);
        await service.connect();

        const response = await service.sendMessage({
          boardAddress,
          command: CMD_GET_FW_VER,
        });

        // Response layout: [boardAddress][cmd_type][status][payload...].
        // Firmware writes the FW_VERSION string verbatim (no length prefix,
        // no NUL terminator); the remaining frame bytes are the UTF-8 chars.
        const status = response[2];
        const success = status === 0 && response.length > 3;
        const version = success
          ? response.subarray(3).toString("utf8").replace(/\0+$/, "")
          : null;

        const out = {
          success,
          executionTimeMs: Date.now() - startTime,
          timestamp: new Date().toISOString(),
          boardAddress,
          name: "S1TTXX-firmware",
          version,
          status,
        };
        logger.log(JSON.stringify(out, null, 2));

        await service.disconnect();
        if (!success) {
          process.exit(1);
        }
      } catch (error) {
        const result = {
          success: false,
          executionTimeMs: Date.now() - startTime,
          timestamp: new Date().toISOString(),
          boardAddress,
          name: "S1TTXX-firmware",
          error: {
            code: -1,
            message: error instanceof Error ? error.message : "Unknown error",
          },
        };
        logger.log(JSON.stringify(result, null, 2));
        process.exit(1);
      }
    });

  // Powerbank application firmware version (per slot).
  //
  // Sends CMD_PB_FW_VER (0x0a) to the station, which forwards it over the
  // pogo line to the powerbank's running application. The app responds with
  // the compile-time FW_VERSION string (read from package.json by CMake at
  // build time). Non-disruptive — does NOT enter the bootloader.
  program
    .command("pb-firmware")
    .description(
      "Get the running application firmware version of the powerbank in a slot"
    )
    .requiredOption(
      "-i, --index <index>",
      `Slot index (${SLOT_INDEX_MINIMUM}-${getSlotIndexMaximum()})`,
      cliInputValidatorIndex
    )
    .action(async (options: CommandOptions) => {
      const startTime = Date.now();
      const index = parseInt(options.index);
      const slotMapping = mapSlotToBoard(index);
      try {
        const port = await selectPort();
        const service = new SerialService(port);
        await service.connect();

        const r = await new PbFirmwareCommand(service).execute(
          slotMapping.boardAddress,
          slotMapping.slotInBoard
        );

        const out = {
          success: r.success,
          executionTimeMs: Date.now() - startTime,
          timestamp: new Date().toISOString(),
          boardAddress: slotMapping.boardAddress,
          name: r.info?.name ?? null,
          version: r.info?.version ?? null,
          status: r.status,
        };
        logger.log(JSON.stringify(out, null, 2));

        await service.disconnect();
        if (!r.success) {
          process.exit(1);
        }
      } catch (error) {
        const result = {
          success: false,
          executionTimeMs: Date.now() - startTime,
          timestamp: new Date().toISOString(),
          slotIndex: index,
          boardAddress: slotMapping.boardAddress,
          slotInBoard: slotMapping.slotInBoard,
          error: {
            code: -1,
            message: error instanceof Error ? error.message : "Unknown error",
          },
        };
        logger.log(JSON.stringify(result, null, 2));
        process.exit(1);
      }
    });

  // Per-slot powerbank link telemetry: attempts, retries, final timeouts.
  // Use --reset to clear the counters after reading (handy between test runs).
  program
    .command("pb-link-stats")
    .description("Get per-slot powerbank link retry telemetry")
    .requiredOption("-b, --board <address>", `Board address (${MINIMUM_BOARD_ADDRESS}-${getMaximumBoardAddress()})`)
    .option("--reset", "Clear counters after reading", false)
    .action(async (options: CommandOptions & { reset?: boolean }) => {
      try {
        const port = await selectPort();
        const service = new SerialService(port);
        await service.connect();

        const command = new PbLinkStatsCommand(service);
        const response = await command.execute(
          parseInt(options.board),
          options.reset === true
        );

        if (!response.success) {
          logger.error("Command failed with status:", response.status);
        } else if (!response.slots) {
          logger.error("Malformed response (no per-slot stats)");
        } else {
          logger.log("Per-slot powerbank link stats:");
          for (let i = 0; i < response.slots.length; i++) {
            const s = response.slots[i];
            const attempted = s.attempts;
            const succeededFirstTry = Math.max(
              0,
              s.attempts - s.retries - s.finalFailures
            );
            const recoveredByRetry = Math.max(
              0,
              s.retries - s.finalFailures
            );
            const ratePct =
              attempted > 0
                ? ((s.finalFailures / attempted) * 100).toFixed(2)
                : "0.00";
            logger.log(
              `  slot ${i}: attempts=${attempted}  retries=${s.retries}  ` +
                `final_failures=${s.finalFailures}  ` +
                `(first-try=${succeededFirstTry}, recovered=${recoveredByRetry}, residual=${ratePct}%)`
            );
          }
          if (options.reset) {
            logger.log("(counters cleared)");
          }
        }

        await service.disconnect();
      } catch (error) {
        logger.error("Error:", error);
        process.exit(1);
      }
    });

  // Testing: read or lower the station's own powerbank-link attempts
  // (HOST_CMD_PB_LINK_ATTEMPTS, host opcode 0x54; probed at run time, a
  // firmware without it answers INVALID_CMD). RAM only on the
  // station: a power cycle restores the default.
  program
    .command("pb-link-attempts")
    .description(
      "Read or set how many times the station tries each powerbank exchange (1 = no retry; needs station firmware with host opcode 0x54; RAM only, reboot restores)"
    )
    .requiredOption("-b, --board <address>", `Board address (${MINIMUM_BOARD_ADDRESS}-${getMaximumBoardAddress()})`)
    .option("--set <n>", "Attempts per powerbank exchange, 1-3 (1 = station retries off)")
    .option("--reset", "Restore the firmware default", false)
    .action(async (options: CommandOptions & { set?: string; reset?: boolean }) => {
      const startTime = Date.now();
      const boardAddress = parseInt(options.board);
      let set = 0;
      if (options.set !== undefined) {
        set = Number(options.set);
        if (!Number.isInteger(set) || set < 1 || set > 3) {
          logger.error("--set must be 1, 2 or 3");
          process.exit(1);
        }
      }
      try {
        const service = new SerialService(await selectPort());
        await service.connect();
        let result = await service.linkAttempts(boardAddress, set);
        if (result !== null && options.reset && result[0] !== result[1]) {
          result = await service.linkAttempts(boardAddress, result[1]);
        }
        await service.disconnect();
        const out = {
          success: result !== null,
          executionTimeMs: Date.now() - startTime,
          timestamp: new Date().toISOString(),
          boardAddress,
          attempts: result ? result[0] : null,
          defaultAttempts: result ? result[1] : null,
          ...(result === null
            ? {
                error: {
                  code: -1,
                  message:
                    "Not supported by this station firmware (it lacks host opcode 0x54, pb-link-attempts)",
                },
              }
            : {}),
        };
        logger.log(JSON.stringify(out, null, 2));
        if (result === null) process.exit(1);
      } catch (error) {
        logger.log(
          JSON.stringify(
            {
              success: false,
              executionTimeMs: Date.now() - startTime,
              timestamp: new Date().toISOString(),
              boardAddress,
              error: { code: -1, message: error instanceof Error ? error.message : "Unknown error" },
            },
            null,
            2
          )
        );
        process.exit(1);
      }
    });

  // Lifetime per-slot solenoid trigger counters. Persisted to flash hourly.
  // Use --reset to read+clear+flush in one shot.
  program
    .command("stats")
    .description("Get per-slot solenoid usage counters")
    .requiredOption("-b, --board <address>", `Board address (${MINIMUM_BOARD_ADDRESS}-${getMaximumBoardAddress()})`)
    .option("--reset", "Clear counters after reading and flush to flash", false)
    .action(async (options: CommandOptions & { reset?: boolean }) => {
      try {
        const port = await selectPort();
        const service = new SerialService(port);
        await service.connect();

        const command = new StatsCommand(service);
        const response = await command.execute(
          parseInt(options.board),
          options.reset === true
        );

        if (!response.success) {
          logger.error("Command failed with status:", response.status);
        } else if (!response.slots) {
          logger.error("Malformed response (no per-slot stats)");
        } else {
          logger.log("Per-slot usage counters:");
          for (let i = 0; i < response.slots.length; i++) {
            const s = response.slots[i];
            logger.log(`  slot ${i}: unlocks=${s.unlockCount}`);
          }
          if (options.reset) {
            logger.log("(counters cleared and flushed to flash)");
          }
        }

        await service.disconnect();
      } catch (error) {
        logger.error("Error:", error);
        process.exit(1);
      }
    });

  // ---- Firmware-update (FWU) commands ---------------------------------
  //
  // Three thin one-shot commands that exercise the powerbank bootloader
  // protocol. They route by slot index just like `status`/`charge`.
  //
  //   enter-boot -i <index>   App -> ack + soft reset into the bootloader
  //   fwu-hello  -i <index>   BL  -> returns BL version + slot info
  //   fwu-exit   -i <index>   BL  -> ack + soft reset back into the app
  //
  // The bootloader is unresponsive for ~30 ms while it resets across an
  // ENTER_BOOT or FWU_EXIT, so a script that chains the three should
  // sleep ~200 ms between them.

  program
    .command("pb-enter-boot")
    .description(
      "Tell the powerbank app to reset into the bootloader (CMD_PB_ENTER_BOOT 0x10)"
    )
    .requiredOption(
      "-i, --index <index>",
      `Slot index (${SLOT_INDEX_MINIMUM}-${getSlotIndexMaximum()})`,
      cliInputValidatorIndex
    )
    .action(async (options: CommandOptions) => {
      const startTime = Date.now();
      const index = parseInt(options.index);
      const slotMapping = mapSlotToBoard(index);
      try {
        const port = await selectPort();
        const service = new SerialService(port);
        await service.connect();

        const command = new PbEnterBootCommand(service);
        const response = await command.execute(
          slotMapping.boardAddress,
          slotMapping.slotInBoard
        );

        const result = {
          success: response.success,
          executionTimeMs: Date.now() - startTime,
          timestamp: new Date().toISOString(),
          slotIndex: index,
          boardAddress: slotMapping.boardAddress,
          slotInBoard: slotMapping.slotInBoard,
          error: response.success
            ? null
            : {
                code: response.status,
                message: getStatusMessage(response.status),
              },
        };
        logger.log(JSON.stringify(result, null, 2));

        await service.disconnect();
      } catch (error) {
        const result = {
          success: false,
          executionTimeMs: Date.now() - startTime,
          timestamp: new Date().toISOString(),
          slotIndex: index,
          boardAddress: slotMapping.boardAddress,
          slotInBoard: slotMapping.slotInBoard,
          error: {
            code: -1,
            message: error instanceof Error ? error.message : "Unknown error",
          },
        };
        logger.log(JSON.stringify(result, null, 2));
        process.exit(1);
      }
    });

  program
    .command("pb-fwu-hello")
    .description(
      "Query the powerbank bootloader for version + slot info (CMD_PB_FWU_HELLO 0x11)"
    )
    .requiredOption(
      "-i, --index <index>",
      `Slot index (${SLOT_INDEX_MINIMUM}-${getSlotIndexMaximum()})`,
      cliInputValidatorIndex
    )
    .action(async (options: CommandOptions) => {
      const startTime = Date.now();
      const index = parseInt(options.index);
      const slotMapping = mapSlotToBoard(index);
      try {
        const port = await selectPort();
        const service = new SerialService(port);
        await service.connect();

        const command = new PbFwuHelloCommand(service);
        const response = await command.execute(
          slotMapping.boardAddress,
          slotMapping.slotInBoard
        );

        let bootloader: PbFwuHelloInfo | null = null;
        if (response.success) {
          try {
            bootloader = JSON.parse(response.data.toString()) as PbFwuHelloInfo;
          } catch {
            // Bootloader payload was shorter than 15 bytes — surface as a
            // protocol error rather than a parse crash.
          }
        }

        const result = {
          success: response.success && bootloader !== null,
          executionTimeMs: Date.now() - startTime,
          timestamp: new Date().toISOString(),
          slotIndex: index,
          boardAddress: slotMapping.boardAddress,
          slotInBoard: slotMapping.slotInBoard,
          bootloader,
          error:
            response.success && bootloader !== null
              ? null
              : {
                  code: response.status,
                  message: !response.success
                    ? getStatusMessage(response.status)
                    : "Malformed PB_FWU_HELLO response payload",
                },
        };
        logger.log(JSON.stringify(result, null, 2));

        await service.disconnect();
      } catch (error) {
        const result = {
          success: false,
          executionTimeMs: Date.now() - startTime,
          timestamp: new Date().toISOString(),
          slotIndex: index,
          boardAddress: slotMapping.boardAddress,
          slotInBoard: slotMapping.slotInBoard,
          error: {
            code: -1,
            message: error instanceof Error ? error.message : "Unknown error",
          },
        };
        logger.log(JSON.stringify(result, null, 2));
        process.exit(1);
      }
    });

  // ---- pb-firmware-update orchestrator ------------------------------
  //
  // End-to-end flow: read the .bin, IEEE-802.3 CRC32 it,
  // PB_ENTER_BOOT → PB_FWU_HELLO → PB_FWU_BEGIN → loop PB_FWU_DATA →
  // PB_FWU_END → PB_FWU_EXIT. Honors RES_OFFSET_MISMATCH and falls back
  // to PB_FWU_ABORT on mid-stream failure so the slot is cleanly
  // invalidated.
  program
    .command("pb-firmware-update")
    .description(
      "Flash a new application image onto a powerbank via the pogo line"
    )
    .requiredOption(
      "-i, --index <index>",
      `Slot index (${SLOT_INDEX_MINIMUM}-${getSlotIndexMaximum()})`,
      cliInputValidatorIndex
    )
    .requiredOption(
      "--image <path>",
      "Path to the .bin image to flash (typically build/P1TT2C-firmware.bin)"
    )
    .option(
      "--app-version <hex>",
      "App version stamped into the header as (major<<16)|(minor<<8)|patch. Default: the image's own version, from the metadata.json next to it or its release asset name. (Not to be confused with the top-level CLI --version flag.)"
    )
    .option("--verbose", "Print per-chunk progress", false)
    .option(
      "--inter-chunk-delay <ms>",
      "Extra wait between consecutive PB_FWU_DATA chunks. The station inserts ~50 ms after every command on its own — this knob is for situations where that's not enough breathing room for the BL's half-duplex direction-switch to settle. Default 0.",
      "0"
    )
    .option(
      "--allow-unsigned",
      "DEV ONLY: flash an image that has no <image>.sig next to it (a bench/SWD build never published). Printed and logged every time. Without it the image must carry its release signature and verify against the release-signing key.",
      false
    )
    .action(
      async (
        options: CommandOptions & {
          image?: string;
          appVersion?: string;
          verbose?: boolean;
          interChunkDelay?: string;
          allowUnsigned?: boolean;
        }
      ) => {
        const startTime = Date.now();
        const index = parseInt(options.index);
        const slotMapping = mapSlotToBoard(index);
        try {
          if (!options.image) {
            throw new Error("--image is required");
          }
          const imageVersion = resolveImageVersion(options.image, options.appVersion);
          const version = imageVersion.word;
          const interChunkDelayMs = parseInt(options.interChunkDelay ?? "0", 10);
          // Refuse an unauthenticated image before the port is even opened;
          // the session checks the streamed bytes again.
          const verifyImage = await manualImageVerifier({
            command: "pb-firmware-update",
            allowUnsigned: options.allowUnsigned === true,
          });
          verifyImage(fs.readFileSync(path.resolve(options.image)), path.resolve(options.image));

          const port = await selectPort();
          const service = new SerialService(port);
          await service.connect();

          // Held for the flash so the kiosk app stands down instead of
          // killing this process when it finds the serial port busy.
          const r = await withFirmwareLock(`pb-firmware-update -i ${index}`, () =>
            runPbFirmwareUpdate(service, {
              boardAddress: slotMapping.boardAddress,
              slotInBoard: slotMapping.slotInBoard,
              imagePath: options.image as string,
              version,
              verbose: options.verbose === true,
              interChunkDelayMs,
              verifyImage,
            })
          );

          const out = {
            success: r.success,
            executionTimeMs: Date.now() - startTime,
            timestamp: new Date().toISOString(),
            slotIndex: index,
            boardAddress: slotMapping.boardAddress,
            slotInBoard: slotMapping.slotInBoard,
            image: {
              path: r.imagePath,
              sizeBytes: r.imageSize,
              crc32: r.imageCrc32,
              version,
              versionSource: imageVersion.source,
            },
            chunks: r.chunks,
            retries: r.retries,
            durationMs: r.durationMs,
            bootloader: r.blInfo,
            error: r.error,
          };
          logger.log(JSON.stringify(out, null, 2));

          await service.disconnect();
          if (!r.success) {
            process.exit(1);
          }
        } catch (error) {
          const result = {
            success: false,
            executionTimeMs: Date.now() - startTime,
            timestamp: new Date().toISOString(),
            slotIndex: index,
            boardAddress: slotMapping.boardAddress,
            slotInBoard: slotMapping.slotInBoard,
            error: {
              code: -1,
              message: error instanceof Error ? error.message : "Unknown error",
            },
          };
          logger.log(JSON.stringify(result, null, 2));
          process.exit(1);
        }
      }
    );

  // ---- Station-side firmware-update (S1TTXX board itself) -----------
  //
  // Mirrors the powerbank `pb-firmware-update` orchestrator above but
  // targets the station board itself over its USART1 RS-485 link. The
  // wire format is the same addressed framing the rest of the
  // host-protocol uses (SOF 0xEA, board address, payload, CRC16-Modbus).
  // Opcodes 0x60..0x66 live in bootloader/Inc/fwu_iface.h on the firmware
  // side.
  //
  // Three thin one-shot commands first (handy for poking at a board
  // manually), then the full orchestrator.

  program
    .command("fwu-enter")
    .description(
      "Tell the station's running app to reset into its bootloader (CMD_FWU_ENTER 0x60)"
    )
    .requiredOption(
      "-b, --board <address>",
      `Board address (${MINIMUM_BOARD_ADDRESS}-${getMaximumBoardAddress()})`
    )
    .action(async (options: CommandOptions) => {
      const startTime = Date.now();
      const boardAddress = parseInt(options.board);
      try {
        const port = await selectPort();
        const service = new SerialService(port);
        await service.connect();

        const response = await new FwuEnterCommand(service).execute(boardAddress);

        const result = {
          success: response.success,
          executionTimeMs: Date.now() - startTime,
          timestamp: new Date().toISOString(),
          boardAddress,
          error: response.success
            ? null
            : { code: response.status, message: getStatusMessage(response.status) },
        };
        logger.log(JSON.stringify(result, null, 2));
        await service.disconnect();
      } catch (error) {
        const result = {
          success: false,
          executionTimeMs: Date.now() - startTime,
          timestamp: new Date().toISOString(),
          boardAddress,
          error: {
            code: -1,
            message: error instanceof Error ? error.message : "Unknown error",
          },
        };
        logger.log(JSON.stringify(result, null, 2));
        process.exit(1);
      }
    });

  program
    .command("fwu-hello")
    .description(
      "Query the station's bootloader for version + slot info (CMD_FWU_HELLO 0x61)"
    )
    .requiredOption(
      "-b, --board <address>",
      `Board address (${MINIMUM_BOARD_ADDRESS}-${getMaximumBoardAddress()})`
    )
    .action(async (options: CommandOptions) => {
      const startTime = Date.now();
      const boardAddress = parseInt(options.board);
      try {
        const port = await selectPort();
        const service = new SerialService(port);
        await service.connect();

        const response = await new FwuHelloCommand(service).execute(boardAddress);

        let bootloader: FwuHelloInfo | null = null;
        if (response.success) {
          try {
            bootloader = JSON.parse(response.data.toString()) as FwuHelloInfo;
          } catch {
            /* malformed payload — surfaced via the error block below */
          }
        }

        const result = {
          success: response.success && bootloader !== null,
          executionTimeMs: Date.now() - startTime,
          timestamp: new Date().toISOString(),
          boardAddress,
          bootloader,
          error:
            response.success && bootloader !== null
              ? null
              : {
                  code: response.status,
                  message: !response.success
                    ? getStatusMessage(response.status)
                    : "Malformed FWU_HELLO response payload",
                },
        };
        logger.log(JSON.stringify(result, null, 2));
        await service.disconnect();
      } catch (error) {
        const result = {
          success: false,
          executionTimeMs: Date.now() - startTime,
          timestamp: new Date().toISOString(),
          boardAddress,
          error: {
            code: -1,
            message: error instanceof Error ? error.message : "Unknown error",
          },
        };
        logger.log(JSON.stringify(result, null, 2));
        process.exit(1);
      }
    });

  program
    .command("fwu-exit")
    .description(
      "Tell the station's bootloader to reset back into the app (CMD_FWU_EXIT 0x66)"
    )
    .requiredOption(
      "-b, --board <address>",
      `Board address (${MINIMUM_BOARD_ADDRESS}-${getMaximumBoardAddress()})`
    )
    .action(async (options: CommandOptions) => {
      const startTime = Date.now();
      const boardAddress = parseInt(options.board);
      try {
        const port = await selectPort();
        const service = new SerialService(port);
        await service.connect();

        const response = await new FwuExitCommand(service).execute(boardAddress);

        const result = {
          success: response.success,
          executionTimeMs: Date.now() - startTime,
          timestamp: new Date().toISOString(),
          boardAddress,
          error: response.success
            ? null
            : { code: response.status, message: getStatusMessage(response.status) },
        };
        logger.log(JSON.stringify(result, null, 2));
        await service.disconnect();
      } catch (error) {
        const result = {
          success: false,
          executionTimeMs: Date.now() - startTime,
          timestamp: new Date().toISOString(),
          boardAddress,
          error: {
            code: -1,
            message: error instanceof Error ? error.message : "Unknown error",
          },
        };
        logger.log(JSON.stringify(result, null, 2));
        process.exit(1);
      }
    });

  // ---- firmware-update orchestrator ---------------------------------
  //
  // End-to-end flow against the S1TTXX board itself:
  //   FWU_ENTER → FWU_HELLO → FWU_BEGIN → loop FWU_DATA → FWU_END →
  //   FWU_EXIT. Honors RES_OFFSET_MISMATCH and falls back to FWU_ABORT
  //   on mid-stream failure so the slot is cleanly invalidated.
  program
    .command("firmware-update")
    .description("Flash a new application image onto the station via USART1 (RS-485)")
    .requiredOption(
      "-b, --board <address>",
      `Board address (${MINIMUM_BOARD_ADDRESS}-${getMaximumBoardAddress()})`
    )
    .requiredOption(
      "--image <path>",
      "Path to the .bin image to flash (typically build/zephyr/zephyr.bin)"
    )
    .option(
      "--app-version <hex>",
      "App version stamped into the header as (major<<16)|(minor<<8)|patch. Default: the image's own version, from the metadata.json next to it or its release asset name."
    )
    .option("--verbose", "Print per-chunk progress", false)
    .option(
      "--inter-chunk-delay <ms>",
      "Extra wait between consecutive FWU_DATA chunks. The transport already inserts 50 ms after each frame; bump this for slow links. Default 0.",
      "0"
    )
    .option(
      "--allow-unsigned",
      "DEV ONLY: flash an image that has no <image>.sig next to it (a bench/SWD build never published). Printed and logged every time. Without it the image must carry its release signature and verify against the release-signing key.",
      false
    )
    .action(async (options: CommandOptions) => {
      const startTime = Date.now();
      const boardAddress = parseInt(options.board);
      try {
        if (!options.image) {
          throw new Error("--image is required");
        }
        const imageVersion = resolveImageVersion(options.image, options.appVersion);
        const version = imageVersion.word;
        const interChunkDelayMs = parseInt(options.interChunkDelay ?? "0", 10);
        // Refuse an unauthenticated image before the port is even opened;
        // the session checks the streamed bytes again.
        const verifyImage = await manualImageVerifier({
          command: "firmware-update",
          allowUnsigned: options.allowUnsigned === true,
        });
        verifyImage(fs.readFileSync(path.resolve(options.image)), path.resolve(options.image));

        const port = await selectPort();
        const service = new SerialService(port);
        await service.connect();

        // Held for the flash so the kiosk app stands down instead of
        // killing this process when it finds the serial port busy.
        const r = await withFirmwareLock(`firmware-update -b ${boardAddress}`, () =>
          runStationFirmwareUpdate(service, {
            boardAddress,
            imagePath: options.image as string,
            version,
            verbose: options.verbose === true,
            interChunkDelayMs,
            verifyImage,
          })
        );

        const out = {
          success: r.success,
          executionTimeMs: Date.now() - startTime,
          timestamp: new Date().toISOString(),
          boardAddress,
          image: {
            path: r.imagePath,
            sizeBytes: r.imageSize,
            crc32: r.imageCrc32,
            version,
            versionSource: imageVersion.source,
          },
          chunks: r.chunks,
          retries: r.retries,
          durationMs: r.durationMs,
          bootloader: r.blInfo,
          error: r.error,
        };
        logger.log(JSON.stringify(out, null, 2));

        await service.disconnect();
        if (!r.success) {
          process.exit(1);
        }
      } catch (error) {
        const result = {
          success: false,
          executionTimeMs: Date.now() - startTime,
          timestamp: new Date().toISOString(),
          boardAddress,
          error: {
            code: -1,
            message: error instanceof Error ? error.message : "Unknown error",
          },
        };
        logger.log(JSON.stringify(result, null, 2));
        process.exit(1);
      }
    });

  program
    .command("pb-fwu-exit")
    .description(
      "Tell the powerbank bootloader to reset back into the app (CMD_PB_FWU_EXIT 0x16)"
    )
    .requiredOption(
      "-i, --index <index>",
      `Slot index (${SLOT_INDEX_MINIMUM}-${getSlotIndexMaximum()})`,
      cliInputValidatorIndex
    )
    .action(async (options: CommandOptions) => {
      const startTime = Date.now();
      const index = parseInt(options.index);
      const slotMapping = mapSlotToBoard(index);
      try {
        const port = await selectPort();
        const service = new SerialService(port);
        await service.connect();

        const command = new PbFwuExitCommand(service);
        const response = await command.execute(
          slotMapping.boardAddress,
          slotMapping.slotInBoard
        );

        const result = {
          success: response.success,
          executionTimeMs: Date.now() - startTime,
          timestamp: new Date().toISOString(),
          slotIndex: index,
          boardAddress: slotMapping.boardAddress,
          slotInBoard: slotMapping.slotInBoard,
          error: response.success
            ? null
            : {
                code: response.status,
                message: getStatusMessage(response.status),
              },
        };
        logger.log(JSON.stringify(result, null, 2));

        await service.disconnect();
      } catch (error) {
        const result = {
          success: false,
          executionTimeMs: Date.now() - startTime,
          timestamp: new Date().toISOString(),
          slotIndex: index,
          boardAddress: slotMapping.boardAddress,
          slotInBoard: slotMapping.slotInBoard,
          error: {
            code: -1,
            message: error instanceof Error ? error.message : "Unknown error",
          },
        };
        logger.log(JSON.stringify(result, null, 2));
        process.exit(1);
      }
    });
}
