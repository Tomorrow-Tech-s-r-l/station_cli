/**
 * The failure half of every command's JSON result, in one place:
 *
 *   errorCode  stable token to branch on (null on success)
 *   error      { code, message }: device status (-1 when the host failed) and
 *              text for people, which may change between releases
 *
 * The tokens are listed in README.md, "Error codes".
 */
import { LinkError } from "./link_error";
import { logger } from "./logger";

export interface CommandFailure {
  errorCode: string;
  error: { code: number; message: string };
}

export type CommandOutcome = CommandFailure | { errorCode: null; error: null };

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Token for something that was thrown: the link failure, else EXCEPTION. */
export function thrownErrorCode(error: unknown): string {
  return error instanceof LinkError ? error.code : "EXCEPTION";
}

/** Fields for a command that threw. */
export function thrownFailure(error: unknown): CommandFailure {
  return {
    errorCode: thrownErrorCode(error),
    error: { code: -1, message: errorMessage(error) },
  };
}

/** For the commands that print text instead of JSON: one line on stderr. */
export function logThrown(error: unknown): void {
  logger.error(`Error [${thrownErrorCode(error)}]: ${errorMessage(error)}`);
}
