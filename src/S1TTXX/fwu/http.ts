import * as https from "node:https";
import * as fs from "node:fs";
import { URL } from "node:url";

import { Secret } from "../../config/secret";

/**
 * Minimal HTTPS helpers for the firmware catalog.
 *
 * Deliberately built on `node:https` rather than global `fetch`: the CLI ships
 * as a `pkg` binary targeting node18, and keeping to the classic core module
 * avoids depending on how the snapshot bundles undici. No new npm dependency
 * either, which matters for a binary that runs unattended on stations.
 */

const USER_AGENT = "amperry-station-cli";
const MAX_REDIRECTS = 5;

export interface HttpOptions {
  /**
   * GitHub credential. Sent only to GitHub's own API hosts, and revealed only
   * at the moment the header is built. A plain string is accepted for tests.
   */
  token?: Secret | string | null;
  /** Value for the Accept header. */
  accept?: string;
  /** Socket idle timeout: fires when no bytes arrive for this long. */
  timeoutMs?: number;
  /**
   * Wall-clock ceiling on the whole request, redirects included. The idle
   * timeout alone cannot stop a link that trickles a byte every few seconds
   * forever; this can.
   */
  deadlineMs?: number;
  /**
   * Extra attempts after a throttled or failed-server answer (429, 5xx, or a
   * 403 that carries rate-limit headers). Default 2; 0 disables.
   */
  retries?: number;
  /** Waits between attempts. Injected in tests so they do not sleep. */
  sleep?: (ms: number) => Promise<void>;
}

/** Extra attempts made by default after a retryable answer. */
const DEFAULT_RETRIES = 2;
/** Waits used when the server names none: before the 2nd and the 3rd attempt. */
const RETRY_DELAYS_MS = [2_000, 6_000];
/**
 * Longest wait a server may ask for and still be retried. A longer one (a
 * GitHub hourly quota that resets in 40 minutes) is not waited out inside a
 * run that may be holding the firmware lock: the request fails at once and
 * the next scheduled run tries again.
 */
const MAX_RETRY_WAIT_MS = 30_000;

function tokenValue(token: HttpOptions["token"]): string | null {
  if (!token) return null;
  return typeof token === "string" ? token : token.reveal();
}

type ResponseHeaders = Record<string, string | string[] | undefined>;

/**
 * `url` as it may appear in a message, a report or a log: without what lets
 * its reader download with it. That is the query string (GitHub redirects a
 * download to a signed URL) and the ticket in a station cloud release mirror's
 * address (`…/v1/releases/<ticket>/…`), which works for two hours.
 */
export function urlForDisplay(url: string): string {
  return url.replace(/\?.*$/s, "?<redacted>").replace(/(\/v1\/releases\/)[^/?#\s]+/g, "$1<redacted>");
}

export class HttpError extends Error {
  /** True when the answer is a throttle (429, or a 403 with rate-limit headers). */
  readonly rateLimited: boolean;
  /** How long the server asked the client to wait, when it said; else null. */
  readonly retryAfterMs: number | null;

  constructor(
    message: string,
    readonly statusCode: number,
    readonly url: string,
    headers: ResponseHeaders = {}
  ) {
    super(message);
    this.name = "HttpError";
    this.rateLimited = isRateLimited(statusCode, headers);
    this.retryAfterMs = this.rateLimited || statusCode >= 500 ? retryAfterMs(headers, Date.now()) : null;
  }
}

function header(headers: ResponseHeaders, name: string): string | null {
  const v = headers[name];
  const first = Array.isArray(v) ? v[0] : v;
  return typeof first === "string" && first.trim() ? first.trim() : null;
}

/**
 * True for a throttle answer: 429 always; 403 only when the response says it
 * is one (`Retry-After`, or a spent `X-RateLimit-Remaining`). A plain 403 is
 * a refusal — wrong or missing credential, private repository — and asking
 * again cannot change it.
 */
export function isRateLimited(statusCode: number, headers: ResponseHeaders): boolean {
  if (statusCode === 429) return true;
  if (statusCode !== 403) return false;
  return header(headers, "retry-after") !== null || header(headers, "x-ratelimit-remaining") === "0";
}

/**
 * The wait a response asks for, in milliseconds: `Retry-After` (seconds or an
 * HTTP date), else the `X-RateLimit-Reset` epoch of a spent quota. Null when
 * it names none.
 */
export function retryAfterMs(headers: ResponseHeaders, nowMs: number): number | null {
  const ra = header(headers, "retry-after");
  if (ra !== null) {
    if (/^\d+$/.test(ra)) return Number(ra) * 1000;
    const at = Date.parse(ra);
    if (!Number.isNaN(at)) return Math.max(0, at - nowMs);
  }
  const reset = header(headers, "x-ratelimit-reset");
  if (reset !== null && /^\d+$/.test(reset) && header(headers, "x-ratelimit-remaining") === "0") {
    return Math.max(0, Number(reset) * 1000 - nowMs);
  }
  return null;
}

/** True when asking again may give a different answer. */
function isRetryable(e: unknown): e is HttpError {
  return e instanceof HttpError && (e.rateLimited || e.statusCode === 429 || e.statusCode >= 500);
}

/**
 * True for hosts we are willing to send the GitHub token to.
 *
 * Release-asset downloads redirect to an object store (`objects.githubusercontent.com`,
 * or an S3 bucket) with the credentials already baked into the signed URL.
 * Forwarding `Authorization` there is both unnecessary and harmful — S3 rejects
 * a request carrying two competing auth mechanisms with 400 — so the token is
 * scoped to GitHub's own API hosts and dropped on every other hop.
 */
export function isGitHubApiHost(hostname: string): boolean {
  return hostname === "api.github.com" || hostname === "github.com";
}

interface RawResponse {
  statusCode: number;
  headers: ResponseHeaders;
  body: Buffer;
}

function request(
  url: string,
  opts: HttpOptions,
  redirectsLeft: number,
  sink?: fs.WriteStream
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      reject(new Error(`Malformed URL: ${urlForDisplay(url)}`));
      return;
    }
    if (parsed.protocol !== "https:") {
      reject(new Error(`Refusing non-HTTPS firmware URL: ${urlForDisplay(url)}`));
      return;
    }

    const headers: Record<string, string> = {
      "User-Agent": USER_AGENT,
      Accept: opts.accept ?? "application/vnd.github+json",
    };
    const token = tokenValue(opts.token);
    if (token && isGitHubApiHost(parsed.hostname)) {
      headers.Authorization = `Bearer ${token}`;
    }

    const req = https.get(
      {
        hostname: parsed.hostname,
        // `URL.port` is empty for the scheme default; passing undefined then
        // lets https fall back to 443. Omitting this entirely would send every
        // non-default-port URL to 443 instead.
        port: parsed.port === "" ? undefined : parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        headers,
        timeout: opts.timeoutMs ?? 30_000,
      },
      (res) => {
        const status = res.statusCode ?? 0;

        // Follow redirects manually so the token can be dropped on the hop.
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume(); // drain
          if (redirectsLeft <= 0) {
            reject(new HttpError("Too many redirects", status, url));
            return;
          }
          const next = new URL(res.headers.location, url).toString();
          request(next, opts, redirectsLeft - 1, sink).then(resolve, reject);
          return;
        }

        if (status < 200 || status >= 300) {
          res.resume();
          const throttled = isRateLimited(status, res.headers) ? " (rate limited)" : "";
          reject(new HttpError(`HTTP ${status} for ${urlForDisplay(url)}${throttled}`, status, url, res.headers));
          return;
        }

        if (sink) {
          res.pipe(sink);
          sink.on("finish", () =>
            resolve({ statusCode: status, headers: res.headers, body: Buffer.alloc(0) })
          );
          sink.on("error", reject);
          res.on("error", reject);
          return;
        }

        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            statusCode: status,
            headers: res.headers,
            body: Buffer.concat(chunks),
          })
        );
        res.on("error", reject);
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error(`Request timed out: ${urlForDisplay(url)}`));
    });
    req.on("error", reject);
  });
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * One GET, asked again when the server throttles or fails.
 *
 * Retried: 429, 5xx, and a 403 that carries rate-limit headers — at most
 * `opts.retries` more times (default 2), waiting what `Retry-After` (or a
 * spent quota's reset time) asks for, else a short fixed step. Never retried:
 * every other status (401, a plain 403, 404 …), a wait longer than
 * MAX_RETRY_WAIT_MS, and a wait that would cross `opts.deadlineMs` — the
 * deadline bounds the whole call, waits included.
 *
 * A retry starts again from the original URL, so the credential rule (GitHub
 * hosts only) is applied afresh on every hop of every attempt. A refused
 * response is rejected before any byte reaches `sink`, so a download can be
 * asked for again into the same file.
 */
async function get(url: string, opts: HttpOptions, sink?: fs.WriteStream): Promise<RawResponse> {
  const startedAt = Date.now();
  const deadlineAt = opts.deadlineMs ? startedAt + opts.deadlineMs : null;
  const retries = Math.max(0, opts.retries ?? DEFAULT_RETRIES);
  const sleep = opts.sleep ?? defaultSleep;

  let timer: NodeJS.Timeout | undefined;
  let expired = false;
  const deadline = new Promise<never>((_, reject) => {
    if (!opts.deadlineMs) return;
    timer = setTimeout(() => {
      expired = true;
      reject(new Error(`Request exceeded ${Math.round(opts.deadlineMs! / 1000)}s deadline: ${urlForDisplay(url)}`));
    }, opts.deadlineMs);
  });

  const attempts = async (): Promise<RawResponse> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await request(url, opts, MAX_REDIRECTS, sink);
      } catch (e) {
        if (expired || attempt >= retries || !isRetryable(e)) throw e;
        const step = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
        // A little spread, so stations throttled together do not return together.
        const wait = e.retryAfterMs ?? step + Math.floor(Math.random() * 500);
        if (wait > MAX_RETRY_WAIT_MS) throw e;
        if (deadlineAt !== null && Date.now() + wait >= deadlineAt) throw e;
        await sleep(wait);
        if (expired) throw e;
      }
    }
  };

  try {
    return await Promise.race([attempts(), deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** GETs `url` and parses the body as JSON. */
export async function httpGetJson<T>(url: string, opts: HttpOptions = {}): Promise<T> {
  const res = await get(url, opts);
  return JSON.parse(res.body.toString("utf8")) as T;
}

/** GETs `url` and returns the raw body. */
export async function httpGetBuffer(url: string, opts: HttpOptions = {}): Promise<Buffer> {
  const res = await get(url, opts);
  return res.body;
}

/**
 * Downloads `url` to `destPath`.
 *
 * Writes to a `.part` sibling and renames on success, so an interrupted
 * download (power cut mid-window is the realistic case on a station) can never
 * leave a truncated image in the cache that a later run would happily flash.
 */
export async function httpDownloadToFile(
  url: string,
  destPath: string,
  opts: HttpOptions = {}
): Promise<number> {
  const tmpPath = `${destPath}.part`;
  await fs.promises.rm(tmpPath, { force: true });
  const sink = fs.createWriteStream(tmpPath);
  try {
    await get(url, { ...opts, accept: opts.accept ?? "application/octet-stream" }, sink);
  } catch (e) {
    sink.destroy();
    await fs.promises.rm(tmpPath, { force: true });
    throw e;
  }
  const size = (await fs.promises.stat(tmpPath)).size;
  await fs.promises.rename(tmpPath, destPath);
  return size;
}
