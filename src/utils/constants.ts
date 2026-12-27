// Protocol Constants
export const FRAME_START_BYTE = 0xea;
export const BAUD_RATE = 115200;
export const CRC_ALGORITHM = "MODBUS";
export const INTER_COMMAND_DELAY_MS = 50;
// Make-before-break settle window: after disabling charging on a slot, wait
// this long before firing the eject solenoid so the powerbank's charge FET
// opens and the charge current decays. Breaking the pogo contacts while
// current is still flowing draws a DC arc that erodes them (see the unlock
// flow in S1TTXX/cli/cli.ts). The pack disables CHARGE_EN immediately on
// receipt of CMD_SET_CHARGE=0, so a few hundred ms covers command round-trip
// plus FET turn-off and current decay.
export const CHARGE_DISABLE_SETTLE_MS = 300;
export const FRAME_START_CHAR = "{";
export const FRAME_END_CHAR = "}";

// Command Codes
export const CMD_STATUS_CODE = 0x01;
export const CMD_SET_CHARGE_CODE = 0x02;
export const CMD_RESET_CODE = 0x03;
export const CMD_SET_PDO_CODE = 0x04;
export const CMD_SLOTS_CODE = 0x05;
export const CMD_UNLOCK_CODE = 0x06;
export const CMD_SET_INFO_PWB = 0x08;
export const CMD_SET_INFO_BATTERY = 0x09;
export const CMD_PB_FW_VER_CODE = 0x0a;

// Powerbank firmware-update opcodes. The powerbank firmware's
// App/Inc/fwu_iface.h is the single source of truth for these values.
// They are slot-routed: the station uses the slot byte to pick the pogo
// line and forwards the rest opaquely. PB_ENTER_BOOT is served by the
// powerbank app and triggers a reset into the bootloader; PB_FWU_* are
// served by the powerbank bootloader.
export const CMD_PB_ENTER_BOOT_CODE = 0x10;
export const CMD_PB_FWU_HELLO_CODE  = 0x11;
export const CMD_PB_FWU_BEGIN_CODE  = 0x12;
export const CMD_PB_FWU_DATA_CODE   = 0x13;
export const CMD_PB_FWU_END_CODE    = 0x14;
export const CMD_PB_FWU_ABORT_CODE  = 0x15;
export const CMD_PB_FWU_EXIT_CODE   = 0x16;

export const CMD_GET_FW_VER = 0x50;
export const CMD_PB_LINK_STATS = 0x51;
export const CMD_STATS = 0x52;
// DEV-ONLY (S1TTXX trace builds): read the station's log of the last
// powerbank exchange on the pogo link, one 40-byte page per request.
export const CMD_PB_WIRE_TRACE = 0x53;
// Testing knob (host opcode 0x54; probed, absent on older station firmware): read / lower the station's own pogo-link
// attempts per powerbank transaction. [0x54][n]: n=0 reads, n=1..3 sets.
// Reply payload: [attempts][default_attempts]. RAM only on the station.
export const CMD_PB_LINK_ATTEMPTS = 0x54;

// Station-side firmware-update opcodes (CMD_FWU_*, no PB_ prefix — these
// target the station board itself, no slot routing). FWU_ENTER is served
// by the running Zephyr application: it writes the rendezvous magic and
// calls sys_reboot() so the next boot lands in the bootloader. The other
// six are served by the in-application bootloader, which speaks the same
// addressed RS-485 framing as the app (SOF 0xEA, board address, payload,
// CRC16-Modbus).
//
// Note: the current firmware (MCUboot serial-recovery) only implements
// FWU_ENTER on the station side — the rest of the upload is handled by
// the standard mcumgr SMP protocol after the reboot. The HELLO/BEGIN/DATA/
// END/ABORT/EXIT codes are reserved for the custom-bootloader pivot path
// (mirrors the powerbank FWU family, no slot byte).
export const CMD_FWU_ENTER_CODE = 0x60;
export const CMD_FWU_HELLO_CODE = 0x61;
export const CMD_FWU_BEGIN_CODE = 0x62;
export const CMD_FWU_DATA_CODE  = 0x63;
export const CMD_FWU_END_CODE   = 0x64;
export const CMD_FWU_ABORT_CODE = 0x65;
export const CMD_FWU_EXIT_CODE  = 0x66;

// Status Codes
export const STATUS_OK = 0x00;
export const STATUS_TIMEOUT = 0x01;
export const STATUS_ERR_INVALID_CMD = 0x02;
export const STATUS_ERR_INVALID_ARGS = 0x03;
export const STATUS_ERR_INTERNAL = 0x04;
export const STATUS_ERR_INVALID_RESPONSE = 0x80;

// Slot Status
export const SLOT_LOCKED = 0;
export const SLOT_INDEX_MINIMUM = 1;

export const SLOT_INDEX_MAXIMUM_S1TT6 = 6;
export const SLOT_INDEX_MAXIMUM_S1TT30 = 30;
// S0TTXX NETCHECK cellular gateway variants (product codes S6A/S12A/S18A).
export const SLOT_INDEX_MAXIMUM_S0TT6 = 6;
export const SLOT_INDEX_MAXIMUM_S0TT12 = 12;
export const SLOT_INDEX_MAXIMUM_S0TT18 = 18;

// Powerbank Status
export const PB_STATUS_IDLE = 1;
export const PB_STATUS_PLUGGED_IN = 2;
export const PB_STATUS_CHARGING = 3;
export const PB_STATUS_DISCHARGING = 4;
export const PB_STATUS_CUTOFF = 5;

// Pack voltage (mV) at/under which the kiosk flags a "low voltage issue" on
// the battery. Matches BATTERY_V_CUTOFF in
// firmware/P1TT2C-firmware/App/Inc/config.h. A pack flagged low-voltage is
// published at 0% and gets its board's charger when no other pack needs it,
// unless it reads under DEEP_DISCHARGE_FLOOR_MV; `charge -i N -e true`
// charges it at once.
export const LOW_VOLTAGE_THRESHOLD_MV = 12000;

// Pack voltage (mV) under which `slots` never arms a pack's charger by
// itself: 2.5 V per cell on the 4S pack. Cells taken this low may be damaged
// (the pack supplier puts the risk at 1.5-2.0 V per cell) and the pack
// charger has no low-current precharge stage that is known to work, so such
// a pack is left for an operator: it stays published at 0% and flagged
// lowVoltage, and `charge -i N -e true` still charges it by hand. Packs that
// report no voltage (0) are not covered: nothing tells how low they are.
// Provisional: to be confirmed on the bench and with the pack supplier.
export const DEEP_DISCHARGE_FLOOR_MV = 10000;

// Lowest pack voltage a docked, rested pack can have and still be full. Full
// packs across the fleet rest between 16.4 V and 16.9 V; a pack below this
// that claims to be full is not, whatever its coulomb counter says.
export const FULL_REST_VOLTAGE_MV = 16000;

// How long one pack is offered a board's charger before the next one is
// (see selectChargingSlot, priorities 2 and 3). A pack that goes CHARGING on
// its turn keeps the charger past it.
export const VOLTAGE_RECOVERY_TURN_MS = 20 * 60 * 1000;

// Longest a pack that reports CHARGING, and gives nothing else to judge it
// by, keeps its board's charger (see selectChargingSlot, priority 1). Old
// pack firmware reads full on its counter while it still takes charge, so
// the counter cannot release it; this cap does, should its status stick at
// CHARGING. A full charge of the 3500 mAh pack at ~1 A takes 3.5 to 4 h.
export const CHARGE_HOLD_MAX_MS = 4 * 60 * 60 * 1000;

// Limits
export const MINIMUM_BOARD_ADDRESS = 0;
// The S0TTXX gateway bridges a single OEM main board; commands relay to
// address '0' ({0@..}), so there is one board address regardless of variant.
export const MAXIMUM_BOARD_ADDRESS_S0TT = 0;

export const MAXIMUM_BOARD_ADDRESS_S1TT6 = 0;
export const MAXIMUM_BOARD_ADDRESS_S1TT30 = 4;

export const MAXIMUM_SLOT_ADDRESS = 5;
export const MINIMUM_POWER_LEVEL = 0;
// How many times a per-slot status read is attempted before the slot is
// treated as unreadable. An unreadable slot is sent CMD_SET_CHARGE(false),
// so one flaky poll must not be enough to turn a charging pack's charger
// off — keep this greater than 1.
export const STATUS_READ_ATTEMPTS = 2;

export const MAXIMUM_POWER_LEVEL = 100;
export const MAXIMUM_POWERBANK_TO_CHARGE_PER_BOARD = 1;
