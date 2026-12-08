import * as fs from "node:fs";
import * as path from "node:path";

import { Command } from "commander";

import { loadConfig } from "./config/loader";
import { logger } from "./utils/logger";
import {
  SIGNATURE_SUFFIX,
  TrustedKeys,
  assertSigned,
  embeddedKeyFile,
  loadTrustedKeys,
} from "./utils/release_signature";

/**
 * `station-cli verify-signature <file>`: checks a detached release signature
 * (`<file>.sig`) with exactly the keys and code the firmware path uses
 * (EN 18031-1 SUM-2).
 *
 * `--embedded-only` trusts nothing but the key packed into this executable.
 * The release job runs it on the freshly packaged binary with a file it has
 * just signed: if pkg did not pack `keys/release-signing.pub`, or the binary
 * cannot resolve it, the release fails instead of shipping a station-cli that
 * refuses every firmware image. Without the flag, the configured key
 * (`firmware.releaseSigningKey`, STATION_CLI_RELEASE_SIGNING_KEY) is trusted
 * too — a support or assessment aid on a station.
 *
 * Prints one JSON document; exits 0 only when the signature verifies.
 */
export function registerVerifySignatureCommand(program: Command): void {
  program
    .command("verify-signature")
    .description(
      "Verify <file> against its detached release signature (<file>.sig) with the pinned release-signing key"
    )
    .argument("<file>", "The signed file")
    .option("--sig <path>", "The detached signature (default: <file>.sig)")
    .option(
      "--embedded-only",
      "Trust only the key packed into this executable, not the configured one (release self-check)",
      false
    )
    .action(async (file: string, options: { sig?: string; embeddedOnly?: boolean }) => {
      const filePath = path.resolve(file);
      const sigPath = path.resolve(options.sig ?? `${file}${SIGNATURE_SUFFIX}`);
      let trusted: TrustedKeys;
      if (options.embeddedOnly) {
        trusted = loadTrustedKeys(null, embeddedKeyFile());
      } else {
        const loaded = await loadConfig();
        trusted = loadTrustedKeys(loaded.config.firmware.releaseSigningKey);
      }
      const result: Record<string, unknown> = {
        success: false,
        file: filePath,
        signature: sigPath,
        embeddedOnly: options.embeddedOnly === true,
        keySources: trusted.sources,
        keyProblems: trusted.problems,
      };
      try {
        assertSigned(fs.readFileSync(filePath), sigPath, trusted, filePath);
        result.success = true;
      } catch (e) {
        result.error = { message: e instanceof Error ? e.message : String(e) };
      }
      logger.log(JSON.stringify(result, null, 2));
      if (!result.success) process.exitCode = 1;
    });
}
