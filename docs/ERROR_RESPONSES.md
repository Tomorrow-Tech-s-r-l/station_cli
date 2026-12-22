# Error responses

What station-cli answers when something goes wrong, for programs that run it.
The "Per command" tables are checked on each build by
`tests/unit/error_responses.test.js`, which runs the real CLI on a scripted
serial port; the few rows it does not cover are marked *not covered*.

## Reading a result

1. **Empty stdout** means there is no result, **whatever the exit code**: the
   process was stopped (SIGTERM and SIGINT end it with exit code 0) or an option
   was refused.
2. **Exit code.** Not 0: the command did not complete.
3. **Exit code 0 is not success.** A device that answered with an error is
   reported with `success: false` and exit code 0 by `status`, `unlock` and
   `slots`. Always read `success`.
4. **`errorCode`** says why: `null` on success, else a token from the list
   below. Accept tokens you do not know; new ones may be added.
5. **`error.message`** (a plain string `error` in the `fw-*` commands) is for
   people. Its text may change.

stdout is one JSON document. With `--log`, two lines of text (`Logging enabled`,
`Model`) come before it: parse from the first `{`. stderr is for people: link failures are one line
each, without a stack trace.

## Tokens

### The station could not be reached

`error.code` is -1. Exit code 1, except in `slots` and `fw-status`, which go on
with the next device and list the failure in their result.

| `errorCode` | What was observed | What to check |
|---|---|---|
| `PORT_NOT_FOUND` | no USB serial adapter on this computer | USB cable, adapter; `station-cli ports` |
| `PORT_OPEN_FAILED` | the OS refused to open the port | the message says why: missing, no permission, or in use (`Cannot lock port`) |
| `PORT_DISCONNECTED` | the adapter went away during the command | USB cable, adapter |
| `NO_RESPONSE` | port open, nothing received for 5 s | station cable, station power, right port; if other boards answer, that board |
| `BOARD_NO_RESPONSE` | this board is silent, another request of the same command was answered | that board's cable and power |
| `INVALID_RESPONSE` | something arrived, but not a usable answer | loose or noisy cable, wrong device on the port |

An unplugged station cable, an unpowered station and a wrong port are all just
silence, so they share `NO_RESPONSE`. A command that talks to one board only
cannot know whether the others answer: a single dead board is `NO_RESPONSE` in
`status` and `unlock`, and `BOARD_NO_RESPONSE` in `slots` when a board before it
answered.

### The board answered with an error

`error.code` is the status byte.

| `errorCode` | Status | Meaning |
|---|---|---|
| `TIMEOUT` | 1 | the powerbank did not answer the board: empty slot, dirty contacts, pack in its bootloader |
| `ERR_INVALID_CMD` | 2 | this firmware does not know the command |
| `ERR_INVALID_ARGS` | 3 | the firmware refused the parameters |
| `ERR_INTERNAL` | 4 | internal error of the board or the pack |
| `ERR_INVALID_RESPONSE` | 128 | the board got an unusable answer from the pack |
| `ERR_UNKNOWN_<n>` | n | a status this CLI does not know |

### Other

| `errorCode` | Meaning |
|---|---|
| `IN_BOOTLOADER` | `fw-status`: no valid application, only the bootloader answers |
| `FWU_FAILED` | a manual flash was refused or failed; `error.stage` says where |
| `NOT_SUPPORTED` | `pb-link-attempts`: the station firmware lacks the feature |
| `EXCEPTION` | anything else: refused values, bad configuration, firmware lock held, a bug. Read the message |

## Per command

The commands a kiosk application runs. "exit 0" and "exit 1" are the CLI's exit
code.

When the port cannot be opened, only `slots` repeats the reason on stderr
(`... Cannot lock port`). `status`, `unlock`, `initialize-powerbank` and `fw-*`
report it in the JSON on stdout: a program that looks for a busy port must read
`errorCode` there, not search stderr. (`fw-*` also print it among their hints on
stderr, unless `--no-hints` is given.)

### `slots`

| Situation | Exit | Result |
|---|---|---|
| no adapter / port in use | 1 | `success: false`, `errorCode` `PORT_NOT_FOUND` / `PORT_OPEN_FAILED`, **no `slots` field**; the reason is on stderr too |
| no board answers | 0 | one `errors` entry per board: `error: "connection_error"`, `errorCode: "NO_RESPONSE"` |
| one board silent | 0 | the other boards' slots, plus an entry `connection_error` / `BOARD_NO_RESPONSE` |
| adapter unplugged during the scan | 0 | entries with `PORT_DISCONNECTED` for every board not read |
| noise on the line | 0 | `connection_error` / `INVALID_RESPONSE` |
| a board answers with an error | 0 | `slots_command_failed` / the status token |
| a board's answer is incomplete | 0 | `invalid_response` / `INVALID_RESPONSE` |
| a pack cannot be read | 0 | the slot is listed; entry `status_command_failed` / the status token, with its `index` |

`success` is `false` whenever `errors` is not empty; `slots` is still usable.
There is no top-level `errorCode` when the scan ran: each entry of `errors` has
its own. Board-level entries have `index: -1` and `slotIndex: -1`.

### `status -i <n>`

| Situation | Exit | `errorCode` |
|---|---|---|
| empty slot | 0 | `null`, `success: true`, `slot.state: "empty"` |
| station not reached | 1 | `PORT_NOT_FOUND`, `PORT_OPEN_FAILED`, `PORT_DISCONNECTED`, `NO_RESPONSE`, `INVALID_RESPONSE` |
| the board or the pack answers with an error | 0 | the status token |
| incomplete answer | 1 | `INVALID_RESPONSE` |

When the board refuses the occupancy query, `error` is the string
`"slots_command_failed"` and the text is in `message`.

### `unlock -i <n>`

| Situation | Exit | `errorCode` |
|---|---|---|
| accepted | 0 | `null`. The board accepted the command; it does not report whether the pack came out |
| station not reached | 1 | as for `status` |
| the board refuses | 0 | the status token |

Charging is switched off first. If that fails, a warning goes to stderr and the
unlock is still sent, so a silent station takes about 10 s to report.
`chargeDisabledBeforeUnlock: false` on an empty slot is normal.

### `initialize-powerbank -i <n> --id <10 characters>`

| Situation | Exit | `errorCode` | `failedStage` |
|---|---|---|---|
| station not reached | 1 | as for `status` | `null`: whether anything was written is unknown |
| values refused by the CLI | 1 | `EXCEPTION` | `"validation"`: nothing was written |
| battery data refused | 1 | the status token | `"battery-info"`: nothing was written |
| identity refused | 1 | the status token | `"powerbank-info"`: `batteryInfoWritten` is `true` |
| written, but not read back | 0 | `null` | `verified: false`, reason in `verificationError` |

### `fw-status`, `fw-plan`, `fw-apply`

| Situation | Exit | Result |
|---|---|---|
| no adapter / port in use | 1 | `errorCode` `PORT_NOT_FOUND` / `PORT_OPEN_FAILED` |
| bad configuration | 1 | `EXCEPTION`; one line per problem in `errors` |
| another update holds the firmware lock | 1 | `EXCEPTION`; its `pid`, `command` and `startedAt` in `lock` |
| `fw-status`: a device cannot be read | 0 | `success: true`; the device in `inventory` has `reachable: false` and an `errorCode` |
| `fw-apply`: an update failed (*not covered*) | 1 | the full report with `success: false`; the reason is per device in `results` |

An occupied slot without an `errorCode` was read. An empty slot has
`reachable: false` and no `errorCode`.

### Any command

| Situation | Exit | Output |
|---|---|---|
| bad option value (slot out of range for the model, malformed serial) | 1 | no JSON; one line on stderr starting with `error:` |
| stopped with SIGTERM or SIGINT | 0 | nothing on stdout |
| killed with SIGKILL | by signal (137 in a shell) | nothing on stdout |

`stats` and `pb-link-stats` print text instead of JSON, and their errors go to
stderr as `Error [NO_RESPONSE]: ...`.

## Reproducing them

**On a station**

| Do this | Run | Expect |
|---|---|---|
| unplug the USB adapter | `station-cli status -i 1` | `PORT_NOT_FOUND` |
| name a port that does not exist | `station-cli status -i 1 --port /dev/nope` | `PORT_OPEN_FAILED` |
| run two commands at the same time | `station-cli slots & station-cli status -i 1` | `PORT_OPEN_FAILED` in one of them |
| pull the adapter during a scan | `station-cli slots` | `PORT_DISCONNECTED` |
| unplug the station cable or its power | `station-cli status -i 1` | `NO_RESPONSE` |
| disconnect one board, not the first | `station-cli slots` | `BOARD_NO_RESPONSE` for that board |

Stop the application that drives the station first: it uses the same port.
Only the code: `station-cli status -i 1 2>/dev/null | jq -r .errorCode`; for
`slots`: `jq -r '.errors[] | "\(.boardAddress) \(.errorCode)"'`.

**Without a station**, from a checkout (`npm ci && npm run build`), with the
scripted port the tests use. `tests/helpers/fake_serial.js` lists the faults:

```bash
FAKE_SERIAL='{"silent":[0]}'         node -r ./tests/helpers/fake_serial.js dist/cli.js status -i 2
FAKE_SERIAL='{"silent":[1]}'         node -r ./tests/helpers/fake_serial.js dist/cli.js slots
FAKE_SERIAL='{"ports":[]}'           node -r ./tests/helpers/fake_serial.js dist/cli.js unlock -i 2
FAKE_SERIAL='{"unplugAt":1}'         node -r ./tests/helpers/fake_serial.js dist/cli.js unlock -i 2
FAKE_SERIAL='{"status":{"1":1}}'     node -r ./tests/helpers/fake_serial.js dist/cli.js status -i 2
```
