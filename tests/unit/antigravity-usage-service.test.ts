/**
 * Tests for open-sse/services/usage.ts — Antigravity quota parsing.
 *
 * Verifies that remainingFraction is correctly parsed:
 * - undefined → unknown quota (not exhausted)
 * - 0 → 0% remaining (exhausted quota, explicit)
 * - 1.0 → 100% remaining (full quota)
 * - 1.0 without resetTime → a reported full window with no scheduled reset
 * - 0.5 → 50% remaining (partial quota)
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

// IMPORTANT: load usage.ts up-front so the proxyFetch patch in
// `open-sse/index.ts` (which runs at module evaluation) finishes BEFORE we
// install fetch mocks. Otherwise the first test races the patch and ends up
// hitting the real network instead of the mock.
const usageModule = await import("../../open-sse/services/usage.ts");
const { getUsageForProvider } = usageModule;

describe("getUsageForProvider (antigravity in usage.ts)", () => {
  const connectionBase = {
    id: "test-conn",
    provider: "antigravity",
    accessToken: "fake-token",
    providerSpecificData: {},
    projectId: undefined,
  };

  it("treats a missing remainingFraction as unknown rather than exhausted", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      ({
        ok: true,
        json: async () => ({
          models: {
            "gemini-3.8-flash-high": {
              quotaInfo: {
                remainingFraction: undefined,
                resetTime: "2026-05-26T00:00:00Z",
              },
            },
          },
        }),
      }) as Response;

    try {
      const result = await getUsageForProvider(connectionBase, { forceRefresh: true });
      assert.ok(result, "should return a result");
      assert.ok("quotas" in result, "should have quotas");

      if ("quotas" in result) {
        const quota = result.quotas["gemini-3.8-flash-high"];
        assert.ok(quota, "should have quota for gemini-3.8-flash-high");
        assert.equal(quota.remainingPercentage, undefined, "unknown quota must not become 0%");
        assert.equal(quota.fractionReported, false, "missing fraction should be marked unknown");
        assert.equal(quota.unlimited, false, "should not be unlimited");
        assert.equal(quota.used, 0, "unknown quota must not report usage");
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("parses remainingFraction=0 as exhausted quota", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      ({
        ok: true,
        json: async () => ({
          models: {
            "gemini-3.8-flash-high": {
              quotaInfo: {
                remainingFraction: 0,
                resetTime: "2026-05-26T00:00:00Z",
              },
            },
          },
        }),
      }) as Response;

    try {
      const usageModule = await import("../../open-sse/services/usage.ts");
      const { getUsageForProvider } = usageModule;

      const result = await getUsageForProvider(connectionBase, { forceRefresh: true });
      assert.ok(result, "should return a result");
      assert.ok("quotas" in result, "should have quotas");

      if ("quotas" in result) {
        const quota = result.quotas["gemini-3.8-flash-high"];
        assert.ok(quota, "should have quota for gemini-3.8-flash-high");
        assert.equal(quota.remainingPercentage, 0, "remaining should be 0%");
        assert.equal(quota.unlimited, false, "should not be unlimited");
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("parses remainingFraction=1.0 with resetTime as full quota", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      ({
        ok: true,
        json: async () => ({
          models: {
            "gemini-3.8-flash-high": {
              quotaInfo: {
                remainingFraction: 1.0,
                resetTime: "2026-05-26T00:00:00Z",
              },
            },
          },
        }),
      }) as Response;

    try {
      const usageModule = await import("../../open-sse/services/usage.ts");
      const { getUsageForProvider } = usageModule;

      const result = await getUsageForProvider(connectionBase, { forceRefresh: true });
      assert.ok(result, "should return a result");
      assert.ok("quotas" in result, "should have quotas");

      if ("quotas" in result) {
        const quota = result.quotas["gemini-3.8-flash-high"];
        assert.ok(quota, "should have quota for gemini-3.8-flash-high");
        assert.equal(quota.remainingPercentage, 100, "remaining should be 100%");
        assert.equal(quota.unlimited, false, "should not be unlimited (has resetTime)");
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps a reported full window when no reset is scheduled", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      ({
        ok: true,
        json: async () => ({
          models: {
            "gemini-3.1-flash-lite": {
              quotaInfo: {
                remainingFraction: 1.0,
              },
            },
          },
        }),
      }) as Response;

    try {
      const usageModule = await import("../../open-sse/services/usage.ts");
      const { getUsageForProvider } = usageModule;

      const result = await getUsageForProvider(connectionBase, { forceRefresh: true });
      assert.ok(result, "should return a result");
      assert.ok("quotas" in result, "should have quotas");

      if ("quotas" in result) {
        const quota = result.quotas["gemini-3.1-flash-lite"];
        assert.ok(quota, "should have quota for gemini-3.1-flash-lite");
        assert.equal(quota.remainingPercentage, 100, "remaining should be 100%");
        assert.equal(quota.unlimited, false);
        assert.equal(quota.resetAt, null);
        assert.ok(quota.total > 0);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("parses remainingFraction=0.5 as partial quota", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      ({
        ok: true,
        json: async () => ({
          models: {
            "gemini-3.8-flash-high": {
              quotaInfo: {
                remainingFraction: 0.5,
                resetTime: "2026-05-26T00:00:00Z",
              },
            },
          },
        }),
      }) as Response;

    try {
      const usageModule = await import("../../open-sse/services/usage.ts");
      const { getUsageForProvider } = usageModule;

      const result = await getUsageForProvider(connectionBase, { forceRefresh: true });
      assert.ok(result, "should return a result");
      assert.ok("quotas" in result, "should have quotas");

      if ("quotas" in result) {
        const quota = result.quotas["gemini-3.8-flash-high"];
        assert.ok(quota, "should have quota for gemini-3.8-flash-high");
        assert.equal(quota.remainingPercentage, 50, "remaining should be 50%");
        assert.equal(quota.unlimited, false, "should not be unlimited");
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("treats remainingFraction > 1 as unknown", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      ({
        ok: true,
        json: async () => ({
          models: {
            "gemini-3.8-flash-high": {
              quotaInfo: {
                remainingFraction: 1.5,
                resetTime: "2026-05-26T00:00:00Z",
              },
            },
          },
        }),
      }) as Response;

    try {
      const usageModule = await import("../../open-sse/services/usage.ts");
      const { getUsageForProvider } = usageModule;

      const result = await getUsageForProvider(connectionBase, { forceRefresh: true });
      assert.ok(result, "should return a result");
      assert.ok("quotas" in result, "should have quotas");

      if ("quotas" in result) {
        const quota = result.quotas["gemini-3.8-flash-high"];
        assert.ok(quota, "should have quota for gemini-3.8-flash-high");
        assert.equal(quota.remainingPercentage, undefined);
        assert.equal(quota.fractionReported, false);
        assert.equal(quota.unlimited, false, "should not be unlimited (has resetTime)");
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps independent live windows when the model catalog fails", async (t) => {
    const modelId = "gemini-3.8-flash-high";
    let measured = true;
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("retrieveUserQuotaSummary")) {
        return Response.json(
          measured
            ? {
                groups: [
                  { groupId: "gemini", buckets: [{ window: "weekly", remainingFraction: 0.25 }] },
                ],
              }
            : {}
        );
      }
      if (url.includes("retrieveUserQuota")) {
        return Response.json(measured ? { buckets: [{ modelId, remainingFraction: 0 }] } : {});
      }
      if (url.includes("fetchAvailableModels")) throw new Error("private diagnostic");
      return Response.json({});
    });
    const read = () =>
      getUsageForProvider(
        { ...connectionBase, accessToken: "fixture-no-catalog", projectId: "no-catalog" },
        { forceRefresh: true, quotaOnly: true }
      );
    const usage = await read();
    assert.ok("quotas" in usage && usage.quotas);
    assert.equal(usage.quotas[modelId]?.remainingPercentage, 0);
    assert.equal(usage.quotas.gemini_weekly?.remainingPercentage, 25);
    measured = false;
    const failed = await read();
    assert.ok("message" in failed && failed.message);
    assert.doesNotMatch(String(failed.message), /private diagnostic/);
  });

  it("a failed refresh cannot resurrect a previous full bucket on the next read", async (t) => {
    const modelId = "gemini-3.8-flash-high";
    const connection = { ...connectionBase, accessToken: "fixture-refetch", projectId: "refetch" };
    let live: number | null = 1;
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("retrieveUserQuotaSummary")) return Response.json({});
      if (url.includes("retrieveUserQuota")) {
        return live === null
          ? new Response(null, { status: 503 })
          : Response.json({ buckets: [{ modelId, remainingFraction: live }] });
      }
      return Response.json({ models: { [modelId]: { quotaInfo: { remainingFraction: 0.8 } } } });
    });
    for (const [reading, forceRefresh, expected] of [
      [1, false, 100],
      [null, true, 80],
      [0.4, false, 40],
    ] as const) {
      live = reading;
      const usage = await getUsageForProvider(connection, { forceRefresh, quotaOnly: true });
      assert.ok("quotas" in usage && usage.quotas);
      assert.equal(usage.quotas[modelId]?.remainingPercentage, expected);
    }
  });

  it("does not share quota caches between accounts with a common token prefix", async (t) => {
    const modelId = "gemini-3.8-flash-high";
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const first = new Headers(init?.headers).get("authorization")?.endsWith("-first");
      const remainingFraction = first ? 0.1 : 0.9;
      const url = String(input);
      if (url.includes("retrieveUserQuotaSummary")) {
        return Response.json({
          groups: [{ groupId: "gemini", buckets: [{ window: "weekly", remainingFraction }] }],
        });
      }
      if (url.includes("retrieveUserQuota")) {
        return Response.json({ buckets: [{ modelId, remainingFraction }] });
      }
      return Response.json({ models: { [modelId]: { quotaInfo: { remainingFraction } } } });
    });
    for (const [id, expected] of [
      ["first", 10],
      ["second", 90],
    ] as const) {
      const usage = await getUsageForProvider({
        ...connectionBase,
        id,
        accessToken: `shared-fixture-prefix-${id}`,
        projectId: "quota-project",
      });
      assert.ok("quotas" in usage);
      assert.equal(usage.quotas[modelId].remainingPercentage, expected);
      assert.equal(usage.quotas.gemini_weekly.remainingPercentage, expected);
    }
  });

  it("treats a negative remainingFraction as unknown", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      ({
        ok: true,
        json: async () => ({
          models: {
            "gemini-3.8-flash-high": {
              quotaInfo: {
                remainingFraction: -0.5,
                resetTime: "2026-05-26T00:00:00Z",
              },
            },
          },
        }),
      }) as Response;

    try {
      const usageModule = await import("../../open-sse/services/usage.ts");
      const { getUsageForProvider } = usageModule;

      const result = await getUsageForProvider(connectionBase, { forceRefresh: true });
      assert.ok(result, "should return a result");
      assert.ok("quotas" in result, "should have quotas");

      if ("quotas" in result) {
        const quota = result.quotas["gemini-3.8-flash-high"];
        assert.ok(quota, "should have quota for gemini-3.8-flash-high");
        assert.equal(quota.remainingPercentage, undefined);
        assert.equal(quota.fractionReported, false);
        assert.equal(quota.unlimited, false, "should not be unlimited");
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
