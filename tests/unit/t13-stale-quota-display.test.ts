import test from "node:test";
import assert from "node:assert/strict";

import {
  currentQuotaRows,
  hasExpiredQuotaWindow,
  parseQuotaData,
} from "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/quotaParsing.ts";

test("T13: parseQuotaData zeroes usage when resetAt is already in the past", () => {
  const past = new Date(Date.now() - 60_000).toISOString();
  const parsed = parseQuotaData("codex", {
    quotas: {
      session: { used: 83, total: 100, resetAt: past },
    },
  });

  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].used, 0);
  assert.equal(parsed[0].staleAfterReset, true);
  assert.equal(parsed[0].remainingPercentage, 100);
});

test("Antigravity windows expire even if the last reading showed no usage", () => {
  const resetAt = new Date(Date.now() - 60000).toISOString();
  for (const provider of ["antigravity", "agy", "agy-acp", "google-ai-ultra-hermes"]) {
    const data = {
      quotas: {
        monthly: { used: 0, total: 100, remainingPercentage: 100, resetAt },
        weekly: { used: 99, total: 100, remainingPercentage: 1, resetAt },
        session: { remainingFraction: 0.125, resetAt: new Date(Date.now() + 60_000).toISOString() },
        missing: { remainingPercentage: 0, fractionReported: false },
        invalid: { remainingFraction: 1.1 },
        estimate: { remainingPercentage: 10, quotaSource: "localUsageHistory" },
        carried: { remainingPercentage: 70, retainedUntil: Date.now() - 1000 },
      },
    };
    assert.equal(hasExpiredQuotaWindow(provider, data), true, provider);
    const parsed = parseQuotaData(provider, data);
    assert.deepEqual(
      parsed.map((row) => row.name),
      ["session"],
      provider
    );
    assert.equal(parsed[0].remainingPercentage, 12.5, provider);
  }
});

test("an open card drops elapsed rows before sorting or calculating status", () => {
  const now = Date.now();
  const rows = [
    { name: "session", remainingPercentage: 0, retainedUntil: now + 30_000 },
    { name: "weekly", remainingPercentage: 10, resetAt: new Date(now + 60_000).toISOString() },
    { name: "other", remainingPercentage: 90 },
  ];
  for (const provider of ["antigravity", "agy", "agy-acp", "google-ai-ultra-hermes"]) {
    assert.deepEqual(currentQuotaRows(provider, rows, now), rows);
    assert.deepEqual(currentQuotaRows(provider, rows, now + 30_000), rows.slice(1));
    assert.deepEqual(currentQuotaRows(provider, rows, now + 60_000), rows.slice(2));
  }
  assert.equal(currentQuotaRows("codex", rows, now + 60_000), rows);
});

test("T13: parseQuotaData keeps usage unchanged when resetAt is in the future", () => {
  const future = new Date(Date.now() + 60_000).toISOString();
  const parsed = parseQuotaData("codex", {
    quotas: {
      session: { used: 42, total: 100, resetAt: future },
    },
  });

  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].used, 42);
  assert.equal(parsed[0].staleAfterReset, false);
});
