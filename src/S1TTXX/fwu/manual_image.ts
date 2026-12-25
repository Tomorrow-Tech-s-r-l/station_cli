import * as fs from "node:fs";

import { loadConfig } from "../../config/loader";
import { JsonlLog } from "../../utils/jsonl_log";
import { SIGNATURE_SUFFIX, assertSigned, loadTrustedKeys } from "../../utils/release_signature";

/**
 * The authenticity check for the manual `firmware-update` / `pb-firmware-update`
 * commands (`--image <file>`), run by the flash session on the exact bytes it
 * streams.
 *
 * By default the image must carry its release signature next to it
 * (`<image>.sig`, as downloaded from the release) and verify against the
 * release-signing key — the same rule as the automatic path. `--allow-unsigned`
 * is the explicit, dev-only override for bench/SWD work on a build that was
 * never published: it is printed on stderr and recorded in the JSONL log every
 * time. A `.sig` that IS present is still verified.
 */
export async function manualImageVerifier(opts: {
  command: string;
  allowUnsigned: boolean;
}): Promise<(image: Buffer, imagePath: string) => void> {
  const loaded = await loadConfig();
  const config = loaded.config;
  const log = new JsonlLog(config.logging.jsonlFile, { cat: "firmware", svc: opts.command, trace: null });
  const trusted = loadTrustedKeys(config.firmware.releaseSigningKey);

  return (image, imagePath) => {
    const sigPath = `${imagePath}${SIGNATURE_SUFFIX}`;
    if (opts.allowUnsigned && !fs.existsSync(sigPath)) {
      const msg =
        `WARNING: ${opts.command} --allow-unsigned: flashing ${imagePath} WITHOUT signature ` +
        `verification (dev-only override; never use on a station in the field)`;
      process.stderr.write(`${msg}\n`);
      log.warn("unsigned firmware image allowed by --allow-unsigned", { image: imagePath });
      return;
    }
    try {
      assertSigned(image, sigPath, trusted, imagePath);
    } catch (e) {
      log.error("firmware image refused: signature verification failed", {
        image: imagePath,
        error: e instanceof Error ? e.message : String(e),
      });
      throw e;
    }
  };
}
