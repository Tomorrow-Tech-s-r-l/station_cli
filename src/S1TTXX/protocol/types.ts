// Buffer is a Node.js built-in, no import needed

// Basic message structure
export interface SerialMessage {
  boardAddress: number;
  command: number;
  data?: Buffer;
}

// Command response structure
export interface CommandResponse {
  success: boolean;
  status: number;
  data: Buffer;
}

// Status command response payload
export interface StatusResponsePayload {
  serial: string;
  manufTs: string;
  totalCharge: string;
  currentCharge: string;
  cutoffCharge: string;
  cycles: number;
  pbStatus: number;
}

// Firmware version response payload
export interface FirmwareResponsePayload {
  version: string;
}

// Command builders
export interface CommandBuilder {
  buildCommand(message: SerialMessage): Buffer;
}

// Command validators
export interface CommandValidator {
  validate(message: SerialMessage): boolean;
  getErrorMessage(): string;
}

// Command handlers
export interface CommandHandler {
  execute(message: SerialMessage): Promise<CommandResponse>;
  validate(message: SerialMessage): boolean;
  getErrorMessage(): string;
}

export interface PowerbankInfo {
  serial: string;
  timestamp: number;
  totalCharge: number;
  currentCharge: number;
  cutoffCharge: number;
  cycles: number;
  status: number;
  // Pack voltage in mV (LTC2943 vtr). 0 = unknown or firmware too old.
  // Used to detect deeply-discharged packs (status==CUTOFF, vtr near 0V
  // typically means a tripped BMS that needs a recovery charge cycle).
  // Sent by S1TTXX >= v3.0.3 as the INFO_EXT tail, from P1TT2C packs that
  // answer STATUS_EXT (0x08); see status.ts.
  packVoltageMv: number;
}

export interface PowerBankServer {
  id: string;
  powerLevel: number;
  // Raw powerbank firmware status byte. See PB_STATUS_* in utils/constants.
  status?: number;
  // Pack voltage in mV from the LTC2943. 0 = unknown / old firmware.
  packVoltageMv?: number;
  // True when the pack has a low-voltage issue: firmware reports
  // PB_STATUS_CUTOFF (5), or the LTC2943 pack voltage is below the cutoff
  // threshold. Surfaced so the kiosk can warn the operator. powerLevel is
  // reported as 0 for such a pack, and `slots` gives it a board's charger
  // when no other pack needs it.
  lowVoltage?: boolean;
  // True when the pack claims full with no charge counted and no voltage to
  // check it against (see isUnprovenFull). powerLevel is then reported as 0.
  chargeUnproven?: boolean;
  // Raw gauge bookkeeping from the pack's STATUS (mAh, coulomb-counter
  // scale; see utils/battery_info.ts). Diagnostic only.
  currentCharge?: number;
  totalCharge?: number;
  cutoffCharge?: number;
  // Charge cycles as the pack counts them (P1TT2C < 3.1.2
  // counts every charge enable, each one a flash page erase).
  cycles?: number;
}

export interface SlotsInfo {
  powerBank: PowerBankServer | null;
  isPowerbankPresent: boolean;
  isCharging: boolean;
  isLocked: boolean;
  index: number;
  state: string;
  disabled: boolean;
  boardAddress: number;
  slotIndex: number;
}

/**
 * Slot state
 */
export enum SlotState {
  available = "available",
  empty = "empty",
  unlock = "unlock",
  unknown = "unknown",
}

export enum SlotError {
  NONE = "none",
  STATUS_COMMAND_FAILED = "status_command_failed",
  SLOTS_COMMAND_FAILED = "slots_command_failed",
  INVALID_RESPONSE = "invalid_response",
  CONNECTION_ERROR = "connection_error",
}

export interface SlotErrorInfo {
  index: number;
  boardAddress: number;
  slotIndex: number;
  error: SlotError;
  // Stable token for the cause, when a request failed (docs/ERROR_RESPONSES.md).
  errorCode?: string;
  message?: string;
}

export interface SlotsResponse {
  // True when the sweep completed with nothing to report: every board
  // answered and every docked pack's status was read. False means `errors`
  // is non-empty — `slots` is still populated and usable, so a consumer that
  // wants the snapshot should read it and consult `errors` for what is
  // missing, rather than discarding the whole response.
  //
  // Present so `slots` matches every other command, which all carry a
  // top-level `success`; its absence cost each consumer a special case.
  success: boolean;
  slots: SlotsInfo[];
  errors: SlotErrorInfo[];
  executionTimeMs: number;
  timestamp: string;
  // Whether this scan was allowed to arm chargers. False after
  // `slots --no-charge`: every docked pack was sent CMD_SET_CHARGE=0 and every
  // slot reports isCharging=false. Additive — older CLIs omit it, which a
  // consumer reads as true.
  chargingEnabled: boolean;
}
