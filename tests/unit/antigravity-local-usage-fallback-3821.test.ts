import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-ag-local-usage-"));
process.env.DATA_DIR = dataDir;
process.env.API_KEY_SECRET = "test-ag-local-usage-secret";
const core = await import("../../src/lib/db/core.ts");
const { getUsageForProvider } = await import("../../open-sse/services/usage.ts");
const { normalizeConnectionQuotas } = await import("../../src/domain/quotaCache.ts");

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("local tokens cannot spend an invented share of the Antigravity allowance", async (t) => {
  const model = "gemini-3.8-flash-high";
  const resetTime = new Date(Date.now() + 3_600_000).toISOString();
  const id = "conn-local-1";
  core
    .getDbInstance()
    .prepare(
      `INSERT INTO usage_history (provider, model, connection_id, tokens_input, tokens_output, tokens_reasoning, success, timestamp)
       VALUES ('antigravity', ?, ?, 1000000, 1500, 500, 1, ?)`
    )
    .run(model, id, new Date(Date.now() - 60_000).toISOString());

  let live: number | null = null;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("retrieveUserQuotaSummary")) return Response.json({});
    if (url.includes("retrieveUserQuota")) {
      return live === null
        ? new Response(null, { status: 404 })
        : Response.json({ buckets: [{ modelId: model, remainingFraction: live, resetTime }] });
    }
    return Response.json({
      models: { [model]: { quotaInfo: { remainingFraction: 1, resetTime } } },
    });
  });
  const connection = {
    id,
    provider: "antigravity",
    accessToken: "fixture-local-usage",
    projectId: "fixture",
  };
  for (const [fraction, source, remaining] of [
    [null, "fetchAvailableModels", 100],
    [0.73, "retrieveUserQuota", 73],
    [0, "retrieveUserQuota", 0],
  ] as const) {
    live = fraction;
    const result = await getUsageForProvider(connection, { forceRefresh: true, quotaOnly: true });
    assert.ok(result && "quotas" in result && result.quotas);
    const quotas = result.quotas as Record<
      string,
      { quotaSource?: string; remainingPercentage?: number }
    >;
    assert.equal(quotas[model]?.quotaSource, source);
    assert.equal(quotas[model]?.remainingPercentage, remaining);
    assert.equal(
      normalizeConnectionQuotas(quotas, connection.provider)[model].remainingPercentage,
      remaining
    );
  }
});

test("old local token estimates cannot exhaust a connection", () => {
  const quotas = normalizeConnectionQuotas(
    {
      gemini: { remainingPercentage: 0, quotaSource: "localUsageHistory" },
    },
    "antigravity"
  );
  assert.equal(quotas.gemini.fractionReported, false);
});
