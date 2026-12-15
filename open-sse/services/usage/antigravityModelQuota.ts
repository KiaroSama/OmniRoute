import { antigravityRemainingPercentage } from "../antigravityQuotaFamily.ts";
import { parseResetTime, type UsageQuota } from "./quota.ts";

export function antigravityModelQuota(
  bucket: Record<string, unknown>,
  quotaSource: "retrieveUserQuota" | "fetchAvailableModels"
): UsageQuota {
  const resetAt = parseResetTime(bucket.resetTime);
  const remainingPercentage = antigravityRemainingPercentage({
    remainingFraction: bucket.remainingFraction,
  });
  if (remainingPercentage === null) {
    return { used: 0, total: 0, resetAt, unlimited: false, fractionReported: false, quotaSource };
  }

  // The provider reports a fraction, not a token limit. Local token counts have no exchange rate.
  const total = 1000;
  return {
    used: total - (total * remainingPercentage) / 100,
    total,
    resetAt,
    remainingPercentage,
    unlimited: false,
    fractionReported: true,
    quotaSource,
  };
}
