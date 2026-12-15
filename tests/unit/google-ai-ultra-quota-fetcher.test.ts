import test from "node:test";
import assert from "node:assert/strict";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "hermes-quota-"));
process.env.DATA_DIR = dir;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";
process.env.OMNIROUTE_QUOTA_FETCH_MIN_INTERVAL_MS = "0";
process.env.OMNIROUTE_QUOTA_FETCH_JITTER_MS = "0";
const { parseGoogleAiUltraUsageResponse, fetchGoogleAiUltraQuota } =
  await import("../../open-sse/services/googleAiUltraQuotaFetcher.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
const { assignProxyToScope, createProxyAndAssign, updateProxy } =
  await import("../../src/lib/db/proxies.ts");
const { getActiveProxyContext } = await import("../../open-sse/utils/proxyFetch.ts");
const { evaluateQuotaCutoff } = await import("../../open-sse/services/quotaPreflight.ts");
const { USAGE_SUPPORTED_PROVIDERS } = await import("../../src/shared/constants/providers.ts");
const { USAGE_FETCHER_PROVIDERS, getUsageForProvider } =
  await import("../../open-sse/services/usage.ts");
const { supportsProviderQuota } = await import("../../src/shared/utils/providerQuotaVisibility.ts");
const { resetDbInstance } = await import("../../src/lib/db/core.ts");

test.after(() => {
  resetDbInstance();
  rmSync(dir, { recursive: true, force: true });
});

test("a forced quota read bypasses TTL, shares live work and clears a failed cache entry", async (t) => {
  const provider = "google-ai-ultra-hermes";
  const row = await createProviderConnection({
    provider,
    authType: "oauth",
    accessToken: "fixture-access",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    providerSpecificData: { sub: "quota-first" },
  });
  const id = String(row?.id);
  const headers: string[] = [];
  const pending = [90, 80, null, 70];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota");
    headers.push(new Headers(init.headers).get("Authorization") || "");
    const remainingPercentage = pending.shift();
    return remainingPercentage === null
      ? new Response(null, { status: 503 })
      : Response.json({ remainingPercentage });
  });
  const manual = () => fetchGoogleAiUltraQuota(id, { forceRefresh: true });
  const first = await fetchGoogleAiUltraQuota(id);
  assert.equal(first?.percentUsed, 0.1);
  assert.equal(first?.windows?.monthly.percentUsed, 0.1);
  assert.equal(evaluateQuotaCutoff(first).proceed, true);
  assert.equal((await fetchGoogleAiUltraQuota(id, { id, provider }))?.percentUsed, 0.1);
  const usage = await getUsageForProvider({ id, provider });
  assert.ok("quotas" in usage);
  assert.equal(usage.quotas.monthly.remainingPercentage, 90);
  const pair = await Promise.all([manual(), manual()]);
  assert.deepEqual(
    pair.map((quota) => quota?.percentUsed),
    [0.2, 0.2]
  );
  assert.equal(await manual(), null);
  assert.equal((await fetchGoogleAiUltraQuota(id))?.percentUsed, 0.3);
  assert.deepEqual(headers, Array(4).fill("Bearer fixture-access"));
});

test("a rejected access token rotates once and persists the new quota credentials", async (t) => {
  const { generateDpopJwk } = await import("../../open-sse/services/googleAiUltraAuth.ts");
  const { getProviderConnectionById } = await import("../../src/lib/db/providers.ts");
  const previous = process.env.GOOGLE_AI_ULTRA_CLIENT_ID;
  process.env.GOOGLE_AI_ULTRA_CLIENT_ID = "fixture-client";
  t.after(() => {
    if (previous === undefined) delete process.env.GOOGLE_AI_ULTRA_CLIENT_ID;
    else process.env.GOOGLE_AI_ULTRA_CLIENT_ID = previous;
  });
  const row = await createProviderConnection({
    provider: "google-ai-ultra-hermes",
    authType: "oauth",
    accessToken: "fixture-before",
    refreshToken: "fixture-before-refresh",
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
    providerSpecificData: { sub: "rotate", dpopPrivateJwk: generateDpopJwk() },
  });
  const id = String(row?.id);
  const host = "quota.example.invalid";
  const { proxy } = await createProxyAndAssign(
    {
      name: "Quota relay",
      type: "vercel",
      host,
      port: 443,
      notes: JSON.stringify({ relayAuth: "fixture" }),
    },
    { scope: "account", scopeId: id }
  );
  const requests: string[] = [];
  const routes: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    routes.push((getActiveProxyContext() as { host?: string } | undefined)?.host);
    if (String(url) === "https://oauth2.googleapis.com/token") {
      requests.push("rotate");
      return Response.json(
        { access_token: "fixture-after", refresh_token: "fixture-after-refresh", expires_in: 3600 },
        { headers: { "dpop-nonce": "next" } }
      );
    }
    const bearer = new Headers(init.headers).get("authorization") || "";
    requests.push(bearer);
    return bearer === "Bearer fixture-before"
      ? new Response(null, { status: 401 })
      : Response.json({ remainingPercentage: 41 });
  });
  assert.equal((await fetchGoogleAiUltraQuota(id))?.percentUsed, 0.59);
  assert.deepEqual(requests, ["Bearer fixture-before", "rotate", "Bearer fixture-after"]);
  assert.deepEqual(routes, [host, host, host]);
  const persisted = await getProviderConnectionById(id);
  assert.equal(persisted?.refreshToken, "fixture-after-refresh");
  assert.equal((persisted?.providerSpecificData as Record<string, unknown>).dpopNonce, "next");

  await updateProxy(proxy.id, { status: "inactive" });
  await createProxyAndAssign(
    {
      name: "Global relay",
      type: "vercel",
      host: "global.invalid",
      port: 443,
      notes: JSON.stringify({ relayAuth: "fixture" }),
    },
    { scope: "global" }
  );
  t.after(async () => {
    await assignProxyToScope("global", null, null);
  });
  assert.equal(await fetchGoogleAiUltraQuota(id, { forceRefresh: true }), null);
  const { updateProviderConnection } = await import("../../src/lib/db/providers.ts");
  const { fetchAndPersistProviderLimits } = await import("../../src/lib/usage/providerLimits.ts");
  const expired = new Date(Date.now() - 60_000).toISOString();
  await updateProviderConnection(id, { expiresAt: expired, tokenExpiresAt: expired });
  const failed = await fetchAndPersistProviderLimits(id, "manual", { allowRotatingRefresh: true });
  assert.match(String(failed.usage.message), /no reading/);
  assert.equal(failed.usage.fetchedAt, failed.cache.fetchedAt);
  const { testSingleConnection } = await import("../../src/app/api/providers/[id]/test/route.ts");
  const health = await testSingleConnection(id);
  assert.equal("skipped" in health && health.skipped, true);
  assert.equal(health.diagnosis?.code, "assigned_proxy_unavailable");
  assert.equal(
    requests.length,
    3,
    "an unavailable proxy must not trigger a direct fetch or rotation"
  );
});

test("a direct Hermes account does not inherit another account's proxy", async (t) => {
  const { runWithProxyContext, isDirectFetchContext } =
    await import("../../open-sse/utils/proxyFetch.ts");
  const row = await createProviderConnection({
    provider: "google-ai-ultra-hermes",
    authType: "oauth",
    accessToken: "fixture-direct",
    proxyEnabled: false,
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
    providerSpecificData: { sub: "direct" },
  });
  const seen: boolean[] = [];
  t.mock.method(globalThis, "fetch", async () => {
    seen.push(isDirectFetchContext());
    return Response.json({ remainingPercentage: 90 });
  });
  await runWithProxyContext(
    { type: "socks5", host: "other.invalid", port: 1080 },
    () => fetchGoogleAiUltraQuota(String(row.id), { forceRefresh: true }),
    { noFastFail: true }
  );
  assert.deepEqual(seen, [true]);
  const { testSingleConnection } = await import("../../src/app/api/providers/[id]/test/route.ts");
  await runWithProxyContext(
    { type: "socks5", host: "other.invalid", port: 1080 },
    () => testSingleConnection(String(row.id)),
    { noFastFail: true }
  );
  assert.deepEqual(seen, [true, true]);
});

test("unassigned Hermes quota and connection probes isolate the caller's route", async (t) => {
  const {
    runWithProxyContext,
    runWithDirectFetchContext,
    isUnassignedFetchContext,
    isDirectFetchContext,
  } = await import("../../open-sse/utils/proxyFetch.ts");
  const { testSingleConnection } = await import("../../src/app/api/providers/[id]/test/route.ts");
  const row = await createProviderConnection({
    provider: "google-ai-ultra-hermes",
    authType: "oauth",
    accessToken: "fixture-unassigned",
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
    providerSpecificData: { sub: "unassigned" },
  });
  const id = String(row.id);
  const seen: boolean[] = [];
  t.mock.method(globalThis, "fetch", async () => {
    seen.push(isUnassignedFetchContext() && getActiveProxyContext() == null);
    return Response.json({ remainingPercentage: 90 });
  });
  const probe = async () => {
    const outer = getActiveProxyContext();
    assert.equal((await fetchGoogleAiUltraQuota(id, { forceRefresh: true }))?.percentUsed, 0.1);
    assert.equal((await testSingleConnection(id)).valid, true);
    assert.equal(getActiveProxyContext(), outer);
  };
  await runWithProxyContext({ type: "socks5", host: "other.invalid", port: 1080 }, probe, {
    noFastFail: true,
  });
  await runWithDirectFetchContext(async () => {
    await probe();
    assert.equal(isDirectFetchContext(), true);
  });
  assert.deepEqual(seen, [true, true, true, true]);
});

test("two Hermes accounts dispatch concurrent quota and inference to their own relays", async (t) => {
  const { proxyFetch, isDirectFetchContext } = await import("../../open-sse/utils/proxyFetch.ts");
  const { executeChatWithBreaker, safeResolveProxy } =
    await import("../../src/sse/handlers/chatHelpers.ts");
  const { waitForCallLogSaves } = await import("../../src/lib/usage/callLogs.ts");
  const provider = "google-ai-ultra-hermes";
  const accounts: Array<{ connectionId: string; accessToken: string }> = [];
  for (const key of ["NO_PROXY", "no_proxy"]) {
    const previous = process.env[key];
    process.env[key] = "googleapis.com";
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  for (const name of ["alpha", "beta"]) {
    const accessToken = `fixture-${name}`;
    const row = await createProviderConnection({
      provider,
      authType: "oauth",
      accessToken,
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
      providerSpecificData: { sub: `dispatch-${name}` },
    });
    const connectionId = String(row.id);
    await createProxyAndAssign(
      {
        name,
        host: `${name}.invalid`,
        port: 443,
        type: "vercel",
        notes: JSON.stringify({ relayAuth: "fixture" }),
      },
      { scope: "account", scopeId: connectionId }
    );
    accounts.push({ connectionId, accessToken });
  }
  const seen: string[] = [];
  t.mock.method(globalThis, "fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(isDirectFetchContext(), false);
    return proxyFetch(input, init, {
      recordTraffic: () => {},
      nativeFetch: async () => assert.fail("unexpected direct transport"),
      undiciFetch: async (url, options) => {
        const headers = new Headers(options?.headers);
        const relay = String(url);
        const path = headers.get("x-relay-path");
        assert.equal(headers.get("x-relay-target"), "https://generativelanguage.googleapis.com");
        assert.ok(options?.dispatcher);
        const name = relay === "https://alpha.invalid" ? "alpha" : "beta";
        assert.equal(relay, `https://${name}.invalid`);
        assert.equal(headers.get("Authorization"), `Bearer fixture-${name}`);
        seen.push(`${name}:${path}`);
        return path === "/v1alpha:getUsagePerUserQuota"
          ? Response.json({ remainingPercentage: 90 })
          : Response.json({
              status: "completed",
              steps: [{ type: "model_output", content: [{ type: "text", text: name }] }],
            });
      },
    });
  });
  await Promise.all(
    accounts.map(async (credentials) => {
      const { connectionId } = credentials;
      const model = "gemini-4-neon";
      const body = { model, messages: [{ role: "user", content: connectionId }], stream: false };
      const [quota, attempt] = await Promise.all([
        fetchGoogleAiUltraQuota(connectionId, { forceRefresh: true }),
        executeChatWithBreaker({
          provider,
          model,
          body,
          credentials,
          refreshedCredentials: credentials,
          proxyInfo: await safeResolveProxy(connectionId, undefined, provider),
          bypassCircuitBreaker: true,
          log: { debug() {}, info() {}, warn() {}, error() {} },
          clientRawRequest: { endpoint: "/v1/chat/completions", body, headers: new Headers() },
        }),
      ]);
      assert.equal(quota?.percentUsed, 0.1);
      assert.ok("result" in attempt && attempt.result.response.ok);
      const payload = await attempt.result.response.json();
      assert.equal(
        payload.choices[0].message.content,
        credentials.accessToken.slice("fixture-".length)
      );
    })
  );
  assert.ok(await waitForCallLogSaves(5_000));
  assert.deepEqual(seen.sort(), [
    "alpha:/v1alpha:getUsagePerUserQuota",
    "alpha:/v1beta/interactions:createPerUserQuota",
    "beta:/v1alpha:getUsagePerUserQuota",
    "beta:/v1beta/interactions:createPerUserQuota",
  ]);
});

test("Hermes reports an unknown quota when the application store is unavailable", async (t) => {
  const { getRegisteredConnectionStore, registerConnectionStore } =
    await import("../../open-sse/utils/registeredConnectionStore.ts");
  const row = await createProviderConnection({
    provider: "google-ai-ultra-hermes",
    authType: "oauth",
    accessToken: "fixture-store",
    providerSpecificData: { sub: "store" },
  });
  const store = getRegisteredConnectionStore();
  assert.ok(store);
  t.after(() => registerConnectionStore(store));
  Reflect.deleteProperty(globalThis, Symbol.for("omniroute.providerConnectionStore"));
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ remainingPercentage: 90 })
  );
  assert.equal(await fetchGoogleAiUltraQuota(String(row.id), { forceRefresh: true }), null);
  assert.equal(fetch.mock.callCount(), 0);
});

test("a quota read cannot use a different provider's connection", async (t) => {
  const row = await createProviderConnection({
    provider: "other",
    authType: "oauth",
    accessToken: "fixture",
  });
  const network = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ remainingPercentage: 60 })
  );
  assert.equal(await fetchGoogleAiUltraQuota(String(row?.id)), null);
  assert.equal(network.mock.callCount(), 0);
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
  assert.equal(quota.used, 76.6);
  assert.equal(quota.total, 100);
  assert.equal(quota.percentUsed, quota.used / quota.total);
  assert.equal(quota.windowMonthly?.percentUsed, quota.percentUsed);
  assert.equal(quota.resetAt, "2027-01-01T00:00:00.000Z");
  assert.equal(quota.modelShares?.[0].percentUsed, 70);
  assert.deepEqual(
    quota.modelShares?.map((share) => share.model),
    ["gemini-4-carbon", "gemini-4-hydrogen"]
  );
});

test("a scheduled Hermes cache hit keeps the original observation in both stores", async (t) => {
  const { fetchAndPersistProviderLimits } = await import("../../src/lib/usage/providerLimits.ts");
  const { getQuotaWindowObservation } = await import("../../src/domain/quotaCache.ts");
  const provider = "google-ai-ultra-hermes";
  const row = await createProviderConnection({
    provider,
    authType: "oauth",
    accessToken: "fixture-clock",
    providerSpecificData: { sub: "clock" },
  });
  const id = String(row.id);
  const request = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ remainingPercentage: 12.5 })
  );
  const first = await fetchAndPersistProviderLimits(id, "manual");
  const observedAt = first.cache.fetchedAt;
  assert.equal(first.usage.fetchedAt, observedAt);
  assert.equal(getQuotaWindowObservation(id, "monthly")?.observedAt, observedAt);
  const later = Date.parse(observedAt) + 30_000;
  t.mock.timers.enable({ apis: ["Date"], now: later });
  const second = await fetchAndPersistProviderLimits(id, "scheduled");
  assert.equal(request.mock.callCount(), 1);
  assert.equal(second.cache.fetchedAt, observedAt);
  assert.equal(getQuotaWindowObservation(id, "monthly")?.observedAt, observedAt);
  const refreshed = await fetchAndPersistProviderLimits(id, "manual");
  assert.equal(request.mock.callCount(), 2);
  assert.equal(refreshed.cache.fetchedAt, new Date(later).toISOString());
});

test("monthly resets expire the cached reading without waiting for its TTL", async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const row = await createProviderConnection({
    provider: "google-ai-ultra-hermes",
    authType: "oauth",
    accessToken: "fixture-reset",
    providerSpecificData: { sub: "reset" },
  });
  const id = String(row.id);
  const resetTime = new Date(now + 1_000).toISOString();
  const replies = [
    { remainingPercentage: 0, resetTime },
    { remainingPercentage: 0, resetTime },
    { remainingPercentage: 90 },
  ];
  t.mock.method(globalThis, "fetch", async () => Response.json(replies.shift()));
  const first = await fetchGoogleAiUltraQuota(id);
  assert.equal(evaluateQuotaCutoff(first).proceed, false);
  t.mock.timers.tick(1_000);
  assert.equal(await fetchGoogleAiUltraQuota(id), null);
  assert.equal((await fetchGoogleAiUltraQuota(id))?.percentUsed, 0.1);
});

test("malformed resets stay unknown and a partial balance is never rounded away", () => {
  const quota = parseGoogleAiUltraUsageResponse({
    remainingPercentage: 0.03,
    resetTime: "invalid",
  });
  assert.equal(quota?.resetAt, null);
  assert.equal(quota?.used, 99.97);
  assert.equal(evaluateQuotaCutoff(quota, { resolveMinRemainingPercent: () => 0 }).proceed, true);
});

test("a response without remainingPercentage is unreadable", () => {
  assert.equal(parseGoogleAiUltraUsageResponse({ remainingPercentage: -1 }), null);
  assert.equal(parseGoogleAiUltraUsageResponse({ remainingPercentage: 101 }), null);
  assert.equal(parseGoogleAiUltraUsageResponse({}), null);
  assert.equal(parseGoogleAiUltraUsageResponse({ remainingPercentage: "50" }), null);
  assert.equal(parseGoogleAiUltraUsageResponse(null), null);
});
