import test from "node:test";
import assert from "node:assert/strict";

const { parseGoogleAiUltraUsageResponse } =
  await import("../../open-sse/services/googleAiUltraQuotaFetcher.ts");
const { USAGE_SUPPORTED_PROVIDERS } = await import("../../src/shared/constants/providers.ts");
const { USAGE_FETCHER_PROVIDERS, getUsageForProvider } =
  await import("../../open-sse/services/usage.ts");
const { supportsProviderQuota } = await import("../../src/shared/utils/providerQuotaVisibility.ts");
const { resetDbInstance } = await import("../../src/lib/db/core.ts");

test.after(() => {
  resetDbInstance();
});

test("the provider-limits path reaches google-ai-ultra-hermes", async () => {
  assert.equal(USAGE_SUPPORTED_PROVIDERS.includes("google-ai-ultra-hermes"), true);
  assert.equal(USAGE_FETCHER_PROVIDERS.includes("google-ai-ultra-hermes"), true);
  assert.equal(supportsProviderQuota("google-ai-ultra-hermes"), true);

  // No row for this id: the dispatcher must answer through our case, not the
  // generic "Usage API not implemented" fallback.
  const usage = (await getUsageForProvider({
    id: "missing-ultra-connection",
    provider: "google-ai-ultra-hermes",
  })) as { message?: string };
  assert.match(usage.message ?? "", /Google AI Ultra/);
});

test("remainingPercentage maps to used percent plus the monthly window", () => {
  const quota = parseGoogleAiUltraUsageResponse({
    remainingPercentage: 23.4,
    resetTime: "2027-01-01T00:00:00Z",
    modelUsages: [
      { modelId: "gemini-4-hydrogen", usedPercentage: 10 },
      { modelId: "gemini-4-carbon", usedPercentage: 70 },
    ],
  });
  assert.ok(quota);
  assert.equal(quota.percentUsed, 76.6);
  assert.equal(quota.windowMonthly?.percentUsed, 76.6);
  assert.equal(quota.resetAt, "2027-01-01T00:00:00Z");
  assert.deepEqual(
    quota.modelShares?.map((share) => share.model),
    ["gemini-4-carbon", "gemini-4-hydrogen"]
  );
});

test("a response without remainingPercentage is unreadable", () => {
  assert.equal(parseGoogleAiUltraUsageResponse({}), null);
  assert.equal(parseGoogleAiUltraUsageResponse({ remainingPercentage: "50" }), null);
  assert.equal(parseGoogleAiUltraUsageResponse(null), null);
});
