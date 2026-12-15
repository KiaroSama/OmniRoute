import {
  antigravityRemainingPercentage,
  finitePercentUsed,
} from "@omniroute/open-sse/services/antigravityQuotaFamily.ts";
import { toRecord } from "@omniroute/open-sse/services/usage/scalars.ts";
import { isCompleteUsageReading } from "./usageReading";

/** A quota map can contain placeholders even when no window was measured. */
export function hasMeasuredQuotaReading(value: unknown): boolean {
  const usage = toRecord(value);
  if (usage._stale === true) return false;
  const quotas = toRecord(usage.quotas);
  if (!usage.error && isCompleteUsageReading(usage) && !Object.keys(quotas).length) return true;
  for (const map of [quotas, toRecord(usage.modelQuotas)]) {
    for (const [key, raw] of Object.entries(map)) {
      const row = toRecord(raw);
      if (key === "credits") {
        if (row.fromCache === true || row.quotaSource === "localUsageHistory") continue;
        const balance = finitePercentUsed(row.remaining);
        if (balance !== null && balance >= 0) return true;
      } else if (key !== "models" && antigravityRemainingPercentage(row) !== null) {
        return true;
      }
    }
  }
  return false;
}
