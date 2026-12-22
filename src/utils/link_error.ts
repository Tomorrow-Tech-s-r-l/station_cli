/** Why the station could not be reached, limited to what the host can observe. */
export type LinkErrorCode =
  | "PORT_NOT_FOUND" // auto-detect saw no USB serial adapter
  | "PORT_OPEN_FAILED" // the OS refused to open the port (missing, busy, no permission)
  | "NO_RESPONSE" // port open, not one byte received since it was opened
  | "BOARD_NO_RESPONSE" // silent now, but this connection carried a valid answer before
  | "INVALID_RESPONSE" // bytes arrived, none of them a valid frame
  | "PORT_DISCONNECTED"; // the OS reported the serial port gone

export class LinkError extends Error {
  constructor(readonly code: LinkErrorCode, message: string) {
    super(message);
  }
}

export interface TimeoutEvidence {
  portPath: string;
  boardAddress: number;
  timeoutMs: number;
  /** Bytes received since this request was sent. */
  bytesSinceRequest: number;
  /** Bytes received since the port was opened. */
  bytesSinceOpen: number;
  /** A valid frame was received since the port was opened. */
  answeredBefore: boolean;
}

/**
 * Explain a timeout. An unplugged station cable, an unpowered station and the
 * wrong port all look the same from here (silence), so that message lists them
 * as things to check instead of claiming one. Keep each message under about
 * 200 characters: a caller may show only the end of stderr.
 */
export function describeTimeout(e: TimeoutEvidence): LinkError {
  const board = `board ${e.boardAddress}`;
  if (e.bytesSinceRequest > 0) {
    return new LinkError(
      "INVALID_RESPONSE",
      `Unreadable answer from ${board}: ${e.bytesSinceRequest} byte(s) received on ${e.portPath} ` +
        `in ${e.timeoutMs}ms, but no valid frame. Check for a loose or noisy cable, or the wrong serial port`
    );
  }
  if (e.answeredBefore) {
    return new LinkError(
      "BOARD_NO_RESPONSE",
      `No answer from ${board} in ${e.timeoutMs}ms, although the station answered earlier on ${e.portPath}. ` +
        `Check that ${board} is connected and powered, and that the station cable did not come loose`
    );
  }
  if (e.bytesSinceOpen > 0) {
    return new LinkError(
      "INVALID_RESPONSE",
      `No answer from ${board} in ${e.timeoutMs}ms; only unreadable data was received on ${e.portPath}. ` +
        `Check for a loose or noisy cable, or the wrong serial port`
    );
  }
  return new LinkError(
    "NO_RESPONSE",
    `No answer from ${board}: nothing was received on ${e.portPath} in ${e.timeoutMs}ms. ` +
      `Check the station cable, its power and the port; if other boards answer, check ${board}`
  );
}

export function portOpenFailed(portPath: string, cause: unknown): LinkError {
  const reason = cause instanceof Error ? cause.message : String(cause);
  return new LinkError("PORT_OPEN_FAILED", `Cannot open serial port ${portPath}: ${reason}`);
}

export function portDisconnected(portPath: string): LinkError {
  return new LinkError(
    "PORT_DISCONNECTED",
    `Serial port ${portPath} disconnected: the USB cable or adapter was unplugged from this computer`
  );
}
