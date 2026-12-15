import test from "node:test";
import assert from "node:assert/strict";
import { createTempDataDir } from "../_setup/tempDataDir.ts";

const { cleanup } = createTempDataDir("measured-quota-batch-");
test.after(cleanup);
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";
process.env.PROVIDER_LIMITS_SYNC_SPACING_MS = "0";
process.env.OMNIROUTE_QUOTA_FETCH_MIN_INTERVAL_MS = "0";
process.env.OMNIROUTE_QUOTA_FETCH_JITTER_MS = "0";
const { getDbInstance } = await import("../../src/lib/db/core.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
const { getProviderLimitsCache, setProviderLimitsCache } =
  await import("../../src/lib/db/providerLimits.ts");
const { fetchAndPersistProviderLimits, maybeClearRecoveredQuotaState, syncAllProviderLimits } =
  await import("../../src/lib/usage/providerLimits.ts");
const { getQuotaCache } = await import("../../src/domain/quotaCache.ts");

const provider = "google-ai-ultra-hermes";
async function account(sub: string) {
  const row = await createProviderConnection({
    provider,
    authType: "oauth",
    isActive: true,
    testStatus: sub === "prior" ? "unavailable" : "active",
    accessToken: `fixture-${sub}`,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    providerSpecificData: { sub },
  });
  assert.ok(row?.id);
  return String(row.id);
}

test("only a measured result writes a cache or counts as a successful sync", async (t) => {
  const fresh = await account("fresh");
  const prior = await account("prior");
  const missing = await account("missing");
  const empty = await account("empty");
  const fetchedAt = new Date(1000).toISOString();
  const quotas = { monthly: { remainingPercentage: 65 } };
  setProviderLimitsCache(prior, {
    quotaProvider: provider,
    quotas,
    fetchedAt,
    plan: null,
    message: null,
  });
  // A replacement with identical JSON would otherwise pass the timestamp check.
  getDbInstance().exec(`CREATE TEMP TRIGGER reject_quota_rewrite BEFORE INSERT ON key_value
    WHEN NEW.namespace = 'providerLimitsCache' AND EXISTS (
      SELECT 1 FROM key_value WHERE namespace = NEW.namespace AND key = NEW.key
    ) BEGIN SELECT RAISE(ABORT, 'unexpected quota rewrite'); END;`);
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const auth = new Headers(init.headers).get("authorization");
    if (auth === "Bearer fixture-fresh") return Response.json({ remainingPercentage: 0 });
    if (auth === "Bearer fixture-empty") return Response.json({});
    return new Response(null, { status: 503 });
  });

  const manual = await fetchAndPersistProviderLimits(prior);
  const connection = await maybeClearRecoveredQuotaState(manual.connection, {
    quotas: { monthly: { remainingPercentage: 100, fractionReported: false } },
  });
  assert.equal(connection.testStatus, "unavailable");
  assert.equal(manual.usage._stale, true);
  assert.equal(manual.usage.fetchedAt, fetchedAt);
  assert.equal(manual.usage._staleSince, fetchedAt);
  assert.deepEqual(manual.usage.quotas, quotas);
  const failed = await fetchAndPersistProviderLimits(empty);
  assert.ok(failed.usage.message);
  assert.ok(!failed.usage.fetchedAt);
  assert.equal(getProviderLimitsCache(empty), null);

  const result = await syncAllProviderLimits({ source: "manual" });
  assert.equal(result.total, 4);
  assert.equal(result.succeeded, 1);
  assert.equal(result.failed, 3);
  assert.deepEqual(Object.keys(result.errors).sort(), [prior, missing, empty].sort());
  assert.match(result.errors[prior], /last reading/i);
  assert.deepEqual(Object.keys(result.caches).sort(), [fresh, prior].sort());
  assert.equal(result.caches[prior].fetchedAt, fetchedAt);
  assert.equal(getProviderLimitsCache(prior)?.fetchedAt, fetchedAt);
  assert.equal(getQuotaCache(fresh)?.quotas.monthly.remainingPercentage, 0);
  assert.deepEqual(getProviderLimitsCache(fresh)?.quotas, result.caches[fresh].quotas);
  for (const id of [missing, empty]) {
    assert.equal(getProviderLimitsCache(id), null);
    assert.equal(getQuotaCache(id), null);
  }
});
