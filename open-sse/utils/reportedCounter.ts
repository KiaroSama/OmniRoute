export function parseCacheReadCounter(value: unknown): number | null {
  const count = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : null;
}

/** Compatibility zeros can coexist with a cache hit, but cannot prove a miss beside an invalid value. */
export function selectCacheReadCounter(candidates: unknown[]): number | null {
  let sawZero = false;
  let sawInvalid = false;
  for (const candidate of candidates) {
    if (candidate == null) continue;
    const count = parseCacheReadCounter(candidate);
    if (count === null) sawInvalid = true;
    else if (count > 0) return count;
    else sawZero = true;
  }
  return sawZero && !sawInvalid ? 0 : null;
}

/**
 * Returns the first candidate that is a finite number >= 0 (so an explicit `0`
 * is kept), or `undefined` when no candidate carries a counter. Lets translators
 * tell "upstream reported 0" apart from "upstream sent nothing" (#20493).
 */
export function firstReportedCounter(...candidates: unknown[]): number | undefined {
  for (const value of candidates) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  }
  return undefined;
}

/** A total of zero carries no independent count; callers may derive a component sum. */
export function positiveReportedTotal(value: unknown): number | undefined {
  const counter = firstReportedCounter(value);
  return counter === 0 ? undefined : counter;
}
