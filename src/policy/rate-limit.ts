import { readMetaUsage, type UsageReading } from "../auth/quirks/meta-rate-limit.js";
import type { QuirkName } from "../auth/quirks/names.js";

/**
 * Keeps the provider's usage in mind between calls (handoff §8 problem 10):
 *  - from 80 % on, wait between requests (longer the closer to 100 %),
 *  - at 100 % (or after a 429 with Retry-After) stop and say when it is safe to continue.
 * State lives in the gateway process only. After a restart the first call simply asks the provider again.
 */

export const THROTTLE_FROM_PERCENT = 80;
/// Without a time from the provider, a blocked connection waits this long before trying again.
export const DEFAULT_BLOCK_MS = 10 * 60_000;
/** Usage numbers older than this are ignored for slowing down (the provider's window rolls). */
const STALE_MS = 10 * 60_000;

export class RateLimitedError extends Error {
  constructor(
    message: string,
    readonly until: Date,
  ) {
    super(message);
    this.name = "RateLimitedError";
  }
}

export interface RateLimitStatus {
  percent: number | null;
  source: string | null;
  throttled: boolean;
  blocked: boolean;
  blocked_until: string | null;
  checked_at: string | null;
}

interface State {
  reading?: UsageReading;
  at?: number;
  blockedUntil?: number;
}

export interface RateLimiterOptions {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Delay between requests for a usage percentage: 1 s at 80 %, about 10 s at 100 %. */
export function throttleDelayMs(percent: number): number {
  if (percent < THROTTLE_FROM_PERCENT) return 0;
  return Math.round(1000 + Math.min(percent - THROTTLE_FROM_PERCENT, 20) * 450);
}

function describeWait(ms: number): string {
  const minutes = Math.ceil(ms / 60_000);
  return minutes <= 1 ? "about a minute" : minutes < 90 ? `about ${minutes} minutes` : `about ${Math.round(minutes / 60)} hours`;
}

export class RateLimiter {
  private readonly states = new Map<string, State>();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(opts: RateLimiterOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Call before a request. Waits when slowing down; throws RateLimitedError when blocked. */
  async beforeCall(key: string, label: string): Promise<{ waitedMs: number }> {
    const s = this.states.get(key);
    if (!s) return { waitedMs: 0 };
    const now = this.now();
    if (s.blockedUntil !== undefined) {
      if (now < s.blockedUntil) {
        const until = new Date(s.blockedUntil);
        throw new RateLimitedError(
          `${label} has used up its request limit${s.reading ? ` (${Math.round(s.reading.percent)}% of ${s.reading.source})` : ""}. ` +
            `Nothing was sent, to protect the account from being blocked. Try again in ${describeWait(s.blockedUntil - now)} (after ${until.toISOString()}).`,
          until,
        );
      }
      s.blockedUntil = undefined;
      s.reading = undefined; // the wait is over; the next answer tells the truth again
    }
    if (s.reading && s.at !== undefined && now - s.at < STALE_MS) {
      const delay = throttleDelayMs(s.reading.percent);
      if (delay > 0) {
        await this.sleep(delay);
        return { waitedMs: delay };
      }
    }
    return { waitedMs: 0 };
  }

  /** Call after every answer (also error answers) with the safe response headers. */
  record(key: string, quirk: QuirkName | undefined, headers: Record<string, string> | undefined): void {
    if (quirk !== "meta_rate_limit" || !headers) return;
    const reading = readMetaUsage(headers);
    if (!reading) return;
    const now = this.now();
    const s = this.states.get(key) ?? {};
    s.reading = reading;
    s.at = now;
    if (reading.percent >= 100) s.blockedUntil = now + (reading.regainMs ?? DEFAULT_BLOCK_MS);
    else s.blockedUntil = undefined;
    this.states.set(key, s);
  }

  /**
   * Meta can answer a throttled call with an error body and no usable headers. The throttle codes are
   * 4, 17, 32, 613 and 80000-80014 (developers.facebook.com/docs/graph-api/overview/rate-limiting).
   */
  recordError(key: string, quirk: QuirkName | undefined, message: string): void {
    if (quirk !== "meta_rate_limit") return;
    const m = /"code"\s*:\s*(\d+)/.exec(message);
    const code = m ? Number(m[1]) : NaN;
    if (code === 4 || code === 17 || code === 32 || code === 613 || (code >= 80000 && code <= 80014)) {
      const s = this.states.get(key) ?? {};
      if (s.blockedUntil === undefined || s.blockedUntil < this.now()) s.blockedUntil = this.now() + DEFAULT_BLOCK_MS;
      this.states.set(key, s);
    }
  }

  /** The provider said "try again later" (HTTP 429 with Retry-After, after our own retries). */
  blockFor(key: string, ms: number): void {
    const s = this.states.get(key) ?? {};
    s.blockedUntil = this.now() + Math.max(1000, ms);
    this.states.set(key, s);
  }

  status(key: string): RateLimitStatus {
    const s = this.states.get(key);
    const now = this.now();
    const blocked = s?.blockedUntil !== undefined && now < s.blockedUntil;
    const fresh = s?.reading && s.at !== undefined && now - s.at < STALE_MS;
    return {
      percent: s?.reading ? Math.round(s.reading.percent * 10) / 10 : null,
      source: s?.reading?.source ?? null,
      throttled: Boolean(fresh && throttleDelayMs(s!.reading!.percent) > 0),
      blocked,
      blocked_until: blocked ? new Date(s!.blockedUntil!).toISOString() : null,
      checked_at: s?.at !== undefined ? new Date(s.at).toISOString() : null,
    };
  }
}
