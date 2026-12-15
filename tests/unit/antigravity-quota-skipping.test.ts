import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omni-quota-antigravity-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const coreDb = await import("../../src/lib/db/core.ts");
const quotaCache = await import("../../src/domain/quotaCache.ts");

test.after(() => {
  coreDb.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("isQuotaExhaustedForRequest isolates Claude and Gemini quota families for antigravity & agy", () => {
  const connectionId = "conn-antigravity-test";

  // Simulate Claude Opus being exhausted, while Gemini is NOT.
  quotaCache.setQuotaCache(connectionId, "antigravity", {
    "claude-opus-4-6-thinking": { remainingPercentage: 0, resetAt: null },
    "gemini-3.8-flash-high": { remainingPercentage: 100, resetAt: null },
  });

  // Verify that Claude models are considered exhausted.
  assert.equal(
    quotaCache.isQuotaExhaustedForRequest(
      connectionId,
      "antigravity",
      "antigravity/claude-opus-4-6-thinking"
    ),
    true,
    "Claude Opus should be exhausted"
  );
  assert.equal(
    quotaCache.isQuotaExhaustedForRequest(
      connectionId,
      "antigravity",
      "antigravity/claude-sonnet-4-6"
    ),
    true,
    "Claude Sonnet should share Claude family quota and be exhausted"
  );

  // Verify that Gemini models are NOT considered exhausted.
  assert.equal(
    quotaCache.isQuotaExhaustedForRequest(
      connectionId,
      "antigravity",
      "antigravity/gemini-3.8-flash-high"
    ),
    false,
    "Gemini Flash should NOT be exhausted"
  );
  assert.equal(
    quotaCache.isQuotaExhaustedForRequest(
      connectionId,
      "antigravity",
      "antigravity/gemini-pro-agent"
    ),
    false,
    "Gemini Pro should share Gemini family quota and NOT be exhausted"
  );

  // Test that 'agy' spelling behaves the exact same way.
  const connectionIdAgy = "conn-agy-test";
  quotaCache.setQuotaCache(connectionIdAgy, "agy", {
    "claude-opus-4-6-thinking": { remainingPercentage: 0, resetAt: null },
    "gemini-3.8-flash-high": { remainingPercentage: 100, resetAt: null },
  });

  assert.equal(
    quotaCache.isQuotaExhaustedForRequest(connectionIdAgy, "agy", "agy/claude-opus-4-6-thinking"),
    true,
    "Claude Opus under 'agy' should be exhausted"
  );
  assert.equal(
    quotaCache.isQuotaExhaustedForRequest(connectionIdAgy, "agy", "agy/gemini-3.8-flash-high"),
    false,
    "Gemini Flash under 'agy' should NOT be exhausted"
  );

  // Test that unknown models (family 'other') preserve exact-model scoping.
  const connectionIdOther = "conn-other-test";
  quotaCache.setQuotaCache(connectionIdOther, "antigravity", {
    "unknown-model-a": { remainingPercentage: 0, resetAt: null },
    "unknown-model-b": { remainingPercentage: 100, resetAt: null },
  });

  assert.equal(
    quotaCache.isQuotaExhaustedForRequest(
      connectionIdOther,
      "antigravity",
      "antigravity/unknown-model-a"
    ),
    true,
    "Unknown model A should be exhausted"
  );
  assert.equal(
    quotaCache.isQuotaExhaustedForRequest(
      connectionIdOther,
      "antigravity",
      "antigravity/unknown-model-b"
    ),
    false,
    "Unknown model B should NOT be exhausted"
  );
});

test("isQuotaExhaustedForRequest scopes gemini exhaustion to the requested model, not sibling models", () => {
  const connectionId = "conn-gemini-sibling-test";
  quotaCache.setQuotaCache(connectionId, "antigravity", {
    "gemini-3.8-flash-medium": { remainingPercentage: 0, resetAt: null },
    "gemini-pro-agent": { remainingPercentage: 100, resetAt: null },
    gemini_weekly: { remainingPercentage: 100, resetAt: null },
  });

  assert.equal(
    quotaCache.isQuotaExhaustedForRequest(
      connectionId,
      "antigravity",
      "antigravity/gemini-3.8-flash-medium"
    ),
    true,
    "gemini-3.7 at 0% should be exhausted even when gemini-pro-agent still has quota"
  );
  assert.equal(
    quotaCache.isQuotaExhaustedForRequest(
      connectionId,
      "antigravity",
      "antigravity/gemini-pro-agent"
    ),
    false,
    "gemini-pro-agent should remain available when only gemini-3.7 Flash is depleted"
  );
});

test("isQuotaExhaustedForRequest treats near-zero remaining as exhausted at default threshold", () => {
  const connectionId = "conn-near-zero-test";
  quotaCache.setQuotaCache(connectionId, "antigravity", {
    "gemini-3.8-flash-medium": { remainingPercentage: 0.00000167, resetAt: null },
  });

  assert.equal(
    quotaCache.isQuotaExhaustedForRequest(
      connectionId,
      "antigravity",
      "antigravity/gemini-3.8-flash-medium"
    ),
    true,
    "effectively-zero remaining should count as exhausted"
  );
});

test("only the window whose reset passed stops counting toward exhaustion and weighting", () => {
  const past = new Date(Date.now() - 1_000).toISOString();
  const future = new Date(Date.now() + 60_000).toISOString();
  for (const provider of ["antigravity", "agy", "agy-acp"]) {
    const id = `resets-${provider}`;
    quotaCache.setQuotaCache(id, provider, {
      gemini_session: { remainingPercentage: 0, resetAt: past },
      gemini_weekly: { remainingPercentage: 0, resetAt: future },
    });
    assert.equal(quotaCache.isQuotaExhaustedForRequest(id, provider, "gemini-4-neon"), true);
    assert.equal(quotaCache.getQuotaWindowObservation(id, "gemini_session"), null);
    assert.equal(quotaCache.getQuotaWeightedRemainingPercent(id, "claude-opus-4-6"), null);
    quotaCache.setQuotaCache(id, provider, {
      gemini_session: { remainingPercentage: 0, resetAt: past },
      gemini_weekly: { remainingFraction: 0.9, resetAt: future },
    });
    assert.equal(quotaCache.getQuotaWeightedRemainingPercent(id, "gemini-4-neon"), 90);
    quotaCache.setQuotaCache(id, provider, {
      gemini_session: { remainingFraction: 0.003 },
      claude_gpt_session: { total: 100 },
    });
    assert.equal(quotaCache.getQuotaWeightedRemainingPercent(id, "gemini-4-neon"), 0.3);
    assert.equal(quotaCache.getQuotaWeightedRemainingPercent(id, "claude-opus-4-6"), null);
  }
});

test("numeric resets expire in the router without rounding model-specific percentages", (t) => {
  const now = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ["Date"], now });
  const deadline = now + 60_000;
  for (const [index, resetAt] of [deadline, deadline / 1000, String(deadline / 1000)].entries()) {
    const id = `numeric-reset-${index}`;
    quotaCache.setQuotaCache(
      id,
      "agy-acp",
      { gemini_weekly: { remainingPercentage: 0, resetAt } },
      { "gemini-4-neon": { remainingFraction: 0.125, resetAt } }
    );
    const model = quotaCache.getQuotaCache(id)?.modelQuotas["gemini-4-neon"];
    assert.equal(model?.remainingPercentage, 12.5);
    assert.equal(model?.resetAt, new Date(deadline).toISOString());
    assert.equal(quotaCache.getQuotaWeightedRemainingPercent(id, "gemini-4-neon"), 0);
  }
  t.mock.timers.tick(60_000);
  for (const id of ["numeric-reset-0", "numeric-reset-1", "numeric-reset-2"]) {
    assert.equal(quotaCache.getQuotaWindowObservation(id, "gemini_weekly"), null);
    assert.equal(quotaCache.getQuotaWeightedRemainingPercent(id, "gemini-4-neon"), null);
  }
});

test("a remeasured unchanged balance survives a restart with its new reset", (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const id = "agy-refresh-reset";
  const observe = (reset: number) =>
    quotaCache.setQuotaCache(id, "agy-acp", {
      gemini_session: { remainingPercentage: 0, resetAt: new Date(reset).toISOString() },
    });
  observe(now + 1000);
  t.mock.timers.tick(1000);
  observe(now + 900_000);
  quotaCache.__clearForTests();
  assert.equal(quotaCache.getQuotaWeightedRemainingPercent(id, "gemini-4-neon"), 0);
  t.mock.timers.tick(301_000);
  observe(now + 900_000);
  quotaCache.__clearForTests();
  assert.equal(quotaCache.getQuotaWeightedRemainingPercent(id, "gemini-4-neon"), 0);
});

test("a connection changing provider cannot carry across an old weekly limit", () => {
  const id = "quota-provider-change";
  quotaCache.setQuotaCache(id, "agy", { gemini_weekly: { remainingPercentage: 0 } });
  quotaCache.setQuotaCache(id, "agy-acp", { gemini_session: { remainingPercentage: 90 } });
  assert.equal(quotaCache.getQuotaWeightedRemainingPercent(id, "gemini-4-neon"), 90);
  quotaCache.__clearForTests();
  assert.equal(quotaCache.getQuotaWeightedRemainingPercent(id, "gemini-4-neon"), 90);
});

test("a delayed read cannot replace a newer balance in memory or after reload", () => {
  for (const provider of ["antigravity", "agy", "agy-acp", "google-ai-ultra-hermes"]) {
    const id = `late-read-${provider}`;
    const old = Date.now() - 60_000;
    const key = provider === "google-ai-ultra-hermes" ? "monthly" : "gemini_weekly";
    const readStartedAt = old + 15_000;
    quotaCache.setQuotaCache(
      id,
      provider,
      { [key]: { remainingPercentage: 12.5 } },
      {},
      { readStartedAt }
    );
    quotaCache.__clearForTests();
    assert.equal(
      quotaCache.getQuotaWindowObservation(id, key)?.observedAt,
      new Date(readStartedAt).toISOString()
    );
    quotaCache.setQuotaCache(
      id,
      provider,
      { [key]: { remainingPercentage: 0 } },
      {},
      { readStartedAt: old }
    );
    assert.equal(quotaCache.getQuotaWindowStatus(id, key)?.remainingPercentage, 12.5);
    quotaCache.__clearForTests();
    assert.equal(quotaCache.getQuotaWindowStatus(id, key)?.remainingPercentage, 12.5);
  }
});

test("empty measured refreshes do not advance the read clock or block an earlier live reading", () => {
  for (const provider of ["antigravity", "agy", "agy-acp", "google-ai-ultra-hermes"]) {
    const id = `empty-poll-${provider}`;
    const key = provider === "google-ai-ultra-hermes" ? "monthly" : "gemini_weekly";
    const start = Date.now() - 30_000;
    quotaCache.setQuotaCache(
      id,
      provider,
      { [key]: { remainingPercentage: 0 } },
      {},
      { readStartedAt: start }
    );
    quotaCache.setQuotaCache(id, provider, {}, {}, { readStartedAt: start + 20_000 });
    assert.equal(quotaCache.getQuotaCache(id)?.fetchedAt, start);
    quotaCache.setQuotaCache(
      id,
      provider,
      { [key]: { remainingPercentage: 27.5 } },
      {},
      { readStartedAt: start + 10_000 }
    );
    assert.equal(quotaCache.getQuotaWindowStatus(id, key)?.remainingPercentage, 27.5);
    quotaCache.setQuotaCache(
      id,
      provider,
      {},
      {},
      { complete: true, readStartedAt: start + 25_000 }
    );
    assert.equal(quotaCache.getQuotaWindowObservation(id, key), null);
  }
});

test("a complete poll cannot retire a window reported by a later overlapping poll", () => {
  const id = "agy-overlapping-retirement";
  const start = Date.now() - 30_000;
  const weekly = "gemini_weekly";
  quotaCache.setQuotaCache(
    id,
    "agy-acp",
    { [weekly]: { remainingPercentage: 0 } },
    {},
    {
      readStartedAt: start,
    }
  );
  quotaCache.setQuotaCache(
    id,
    "agy-acp",
    { gemini_session: { remainingPercentage: 75 } },
    {},
    {
      complete: true,
      readStartedAt: start + 10_000,
    }
  );
  assert.equal(quotaCache.getQuotaWindowObservation(id, weekly), null);
  quotaCache.setQuotaCache(
    id,
    "agy-acp",
    { [weekly]: { remainingPercentage: 12.5 } },
    {},
    {
      readStartedAt: start + 20_000,
    }
  );
  assert.equal(quotaCache.getQuotaWeightedRemainingPercent(id, "gemini-4-neon"), 12.5);
  quotaCache.__clearForTests();
  assert.equal(quotaCache.getQuotaWeightedRemainingPercent(id, "gemini-4-neon"), 12.5);
});

test("a new reset without a percentage does not inherit the old window's exhaustion", () => {
  const id = "agy-changed-weekly-reset";
  const now = Date.now();
  const previous = new Date(now + 600_000).toISOString();
  const next = new Date(now + 900_000).toISOString();
  quotaCache.setQuotaCache(id, "agy-acp", {
    gemini_weekly: { remainingPercentage: 0, resetAt: previous },
  });
  quotaCache.setQuotaCache(id, "agy-acp", {
    gemini_session: { remainingPercentage: 75 },
    gemini_weekly: { fractionReported: false, resetAt: next },
  });
  assert.equal(quotaCache.getQuotaWeightedRemainingPercent(id, "gemini-4-neon"), 75);
  quotaCache.__clearForTests();
  assert.equal(quotaCache.getQuotaWeightedRemainingPercent(id, "gemini-4-neon"), 75);
});

test("partial readings keep weekly quota only until its original TTL or reset", (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const id = "agy-partial-weekly";
  const model = "gemini-4-neon";
  const session = { gemini_session: { remainingPercentage: 75 } };
  const check = (spent: boolean) => {
    assert.equal(quotaCache.isQuotaExhaustedForRequest(id, "agy", model), spent);
    assert.equal(quotaCache.getQuotaWeightedRemainingPercent(id, model), spent ? 0 : 75);
  };
  quotaCache.setQuotaCache(id, "agy", {
    gemini_weekly: { remainingPercentage: 0, resetAt: new Date(now + 600_000).toISOString() },
  });
  t.mock.timers.tick(120_000);
  quotaCache.setQuotaCache(id, "agy", session);
  check(true);
  t.mock.timers.tick(120_000);
  quotaCache.setQuotaCache(id, "agy", {
    ...session,
    gemini_weekly: { fractionReported: false, remainingPercentage: 100 },
  });
  check(true);
  assert.equal(
    quotaCache.getQuotaWindowObservation(id, "gemini_weekly")?.observedAt,
    new Date(now).toISOString()
  );
  t.mock.timers.tick(60_000);
  check(false);
  quotaCache.setQuotaCache(id, "agy", session);
  check(false);

  quotaCache.setQuotaCache(id, "agy", {
    gemini_weekly: { remainingPercentage: 0, resetAt: new Date(Date.now() + 1000).toISOString() },
  });
  quotaCache.setQuotaCache(id, "agy", session);
  check(true);
  t.mock.timers.tick(1000);
  check(false);
  quotaCache.setQuotaCache(id, "agy", session);
  assert.equal(quotaCache.getQuotaCache(id)?.quotas.gemini_weekly, undefined);
  quotaCache.setQuotaCache(id, "agy", { gemini_weekly: { remainingPercentage: 0 } });
  quotaCache.setQuotaCache(id, "agy", session, {}, { complete: true });
  check(false);
});

test("only a usable exact Flash window takes precedence over its tiered bucket", () => {
  const model = "gemini-3.8-flash";
  for (const [index, exact] of [
    { fractionReported: false },
    { remainingPercentage: 80, resetAt: new Date(Date.now() - 1000).toISOString() },
    { remainingPercentage: 80 },
  ].entries()) {
    const id = `agy-tiered-${index}`;
    quotaCache.setQuotaCache(id, "agy-acp", {
      [model]: exact,
      [`${model}-tiered`]: { remainingPercentage: 0 },
      gemini_weekly: { remainingPercentage: 90 },
    });
    assert.equal(quotaCache.isQuotaExhaustedForRequest(id, "agy-acp", model), index !== 2);
    assert.equal(quotaCache.getQuotaWeightedRemainingPercent(id, model), index === 2 ? 80 : 0);
  }
});

test("Antigravity 429 exhaustion expires after the fixed TTL", () => {
  quotaCache.__clearForTests();
  const originalNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;

  try {
    for (const [provider, model] of [
      ["antigravity", "antigravity/claude-sonnet-4-6"],
      ["agy", "agy/claude-sonnet-4-6"],
    ] as const) {
      const connectionId = `conn-${provider}-429-ttl`;
      quotaCache.markAccountExhaustedFrom429(connectionId, provider);

      assert.equal(
        quotaCache.isQuotaExhaustedForRequest(connectionId, provider, model),
        true,
        `${provider} should be exhausted during the fixed TTL`
      );

      now += 5 * 60 * 1000 + 1;

      assert.equal(
        quotaCache.isQuotaExhaustedForRequest(connectionId, provider, model),
        false,
        `${provider} should recover after the fixed TTL`
      );
    }
  } finally {
    Date.now = originalNow;
  }
});
