import assert from "node:assert/strict";
import test from "node:test";
import { createTempDataDir } from "../_setup/tempDataDir.ts";

const { cleanup } = createTempDataDir("antigravity-credit-reading-");
test.after(cleanup);
const { getAntigravityUsage } = await import("../../open-sse/services/usage/antigravity.ts");
const { setAntigravityCreditsMode } = await import("../../open-sse/services/antigravityCredits.ts");
const { mergeProviderLimitsCacheEntry, toProviderLimitsCacheEntry } =
  await import("../../src/lib/usage/providerLimitsCache.ts");
const { classifyQuotaObservation } =
  await import("../../src/app/(dashboard)/dashboard/providers/[id]/hooks/providerQuotaRefresh.ts");

for (const balance of [0, 0.75]) {
  test(`saved Antigravity credits (${balance}) cannot refresh the quota clock`, async (t) => {
    setAntigravityCreditsMode("always");
    t.after(() => setAntigravityCreditsMode(null));
    let probes = 0;
    let hasWindow = false;
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("streamGenerateContent")) {
        probes++;
        const creditAmount = probes === 1 ? String(balance) : "0.75invalid";
        const remainingCredits = [{ creditType: "GOOGLE_ONE_AI", creditAmount }];
        return new Response(`data: ${JSON.stringify({ remainingCredits })}\n\n`);
      }
      if (hasWindow && url.includes("fetchAvailableModels")) {
        return Response.json({
          models: { "gemini-3-flash": { quotaInfo: { remainingFraction: 0 } } },
        });
      }
      return Response.json({});
    });

    const provider = "antigravity";
    const id = `fixture-credits-${balance}`;
    const read = (forceRefresh: boolean, quotaOnly = false) =>
      getAntigravityUsage(provider, id, {}, "fixture-project", id, { forceRefresh, quotaOnly });
    const live = await read(true);
    assert.equal(live.quotas?.credits?.remaining, balance);
    assert.equal(classifyQuotaObservation(live, provider).status, "fresh");
    const previous = toProviderLimitsCacheEntry(live, "manual", "2026-01-01T00:00:00Z", provider);

    const scheduled = await read(false);
    const quotaOnly = await read(true, true);
    assert.equal(probes, 1);
    for (const saved of [scheduled, quotaOnly, await read(true)]) {
      assert.equal(saved.quotas?.credits?.remaining, balance);
      assert.equal(saved.quotas?.credits?.fromCache, true);
      assert.equal(classifyQuotaObservation(saved, provider).status, "error");
      const failed = toProviderLimitsCacheEntry(saved, "scheduled", undefined, provider);
      assert.equal(failed.fetchedAt, "");
      assert.equal(mergeProviderLimitsCacheEntry(provider, failed, previous), previous);
    }

    hasWindow = true;
    const mixed = await read(true, true);
    assert.equal(mixed.quotas?.credits?.fromCache, true);
    assert.equal(classifyQuotaObservation(mixed, provider).status, "fresh");
    assert.equal(probes, 2);
  });
}
