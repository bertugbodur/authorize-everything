/**
 * Quirk `meta_rate_limit` (handoff §4.3, §8 problem 10): reads Meta's usage headers.
 *
 *   X-App-Usage                {"call_count":28,"total_cputime":25,"total_time":25}          (percent of the limit)
 *   X-Business-Use-Case-Usage  {"<id>":[{"type":"ads_insights","call_count":..,"estimated_time_to_regain_access":N}]}  (N in minutes)
 *   X-Ad-Account-Usage         {"acc_id_util_pct":9.67,"reset_time_duration":100}             (reset in seconds)
 *
 * It only parses. What to do about the numbers (slow down at 80 %, stop at 100 %) is the rate
 * limiter's job, so it is the same for every provider.
 */

export interface UsageReading {
  /** The highest percentage found, 0-100+ . */
  percent: number;
  /** How long until access is regained, when the provider said so. */
  regainMs?: number;
  /** Which header the worst number came from (for messages). */
  source: string;
}

const NUMBER_FIELDS = ["call_count", "total_cputime", "total_time", "acc_id_util_pct"] as const;

function parseJson(value: string | undefined): unknown {
  if (!value || value.length > 20_000) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : undefined);

function fromEntry(entry: unknown, source: string): UsageReading | null {
  if (!isObj(entry)) return null;
  let percent = -1;
  for (const f of NUMBER_FIELDS) {
    const n = num(entry[f]);
    if (n !== undefined && n > percent) percent = n;
  }
  if (percent < 0) return null;
  const minutes = num(entry.estimated_time_to_regain_access);
  const seconds = num(entry.reset_time_duration);
  const regainMs = minutes && minutes > 0 ? minutes * 60_000 : seconds && seconds > 0 && percent >= 100 ? seconds * 1000 : undefined;
  return { percent, regainMs, source };
}

/** Reads the usage headers (lower-case names, as requestJson returns them). Returns the worst reading, or null. */
export function readMetaUsage(headers: Record<string, string>): UsageReading | null {
  const found: UsageReading[] = [];

  const app = fromEntry(parseJson(headers["x-app-usage"]), "X-App-Usage");
  if (app) found.push(app);

  const ad = fromEntry(parseJson(headers["x-ad-account-usage"]), "X-Ad-Account-Usage");
  if (ad) found.push(ad);

  const buc = parseJson(headers["x-business-use-case-usage"]);
  if (isObj(buc)) {
    for (const list of Object.values(buc).slice(0, 50)) {
      if (!Array.isArray(list)) continue;
      for (const entry of list.slice(0, 50)) {
        const r = fromEntry(entry, "X-Business-Use-Case-Usage");
        if (r) found.push(r);
      }
    }
  }
  if (found.length === 0) return null;
  // The reading closest to the limit decides; a regain time from any reading at 100 % is kept.
  found.sort((a, b) => b.percent - a.percent);
  const worst = { ...found[0]! };
  if (worst.percent >= 100 && worst.regainMs === undefined) worst.regainMs = found.find((f) => f.regainMs !== undefined)?.regainMs;
  return worst;
}
