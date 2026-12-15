/**
 * googleAiUltraQuotaFetcher.ts — Google AI Ultra monthly allowance fetcher.
 *
 * Mirrors the Hermes google plugin 1.1.0 `usage.py`: one pooled monthly
 * allowance per Google login, read with a plain Bearer GET on
 *
 *   GET https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota
 *     -> { remainingPercentage, resetTime, modelUsages: [{ modelId, usedPercentage }] }
 *
 * (the inference transport — DPoP interactions — is not used). Mapping:
 * used and display shares are percentage points; preflight and the monitor
 * expect percentUsed as a fraction of the monthly allowance.
 *
 * Fail-open like every quota fetcher: null on any transport/shape failure, so
 * quota tracking never blocks routing. Cache: 120s (the plugin's own TTL).
 *
 * Registration: call registerGoogleAiUltraQuotaFetcher() once at server startup.
 */
import {
  registerQuotaCacheInvalidator,
  registerQuotaFetcher,
  type QuotaInfo,
} from "./quotaPreflight.ts";
import { registerMonitorFetcher } from "./quotaMonitor.ts";
import { throttleQuotaFetch } from "./quotaFetchThrottle.ts";
import { parseResetTime } from "./usage/quota.ts";
import { runWithAssignedConnectionProxy } from "../utils/assignedConnectionProxy.ts";
import { getRegisteredConnectionStore } from "../utils/registeredConnectionStore.ts";
import { parseTokenExpiryMs } from "../utils/tokenExpiry.ts";

export const ULTRA_USAGE_URL =
  "https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota";
const CACHE_TTL_MS = 120_000;

export interface GoogleAiUltraQuota extends QuotaInfo {
  /** Start of the original read, shared by coalesced callers and TTL hits. */
  observedAt?: number;
  /** Per-model used percentages, display only. */
  modelShares?: { model: string; percentUsed: number }[];
}

interface CacheEntry {
  quota: GoogleAiUltraQuota;
  fetchedAt: number;
}

const quotaCache = new Map<string, CacheEntry>();
const _cacheCleanup = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of quotaCache) {
    if (now - entry.fetchedAt > CACHE_TTL_MS * 5) quotaCache.delete(key);
  }
}, 5 * 60_000);
if (typeof _cacheCleanup === "object" && "unref" in _cacheCleanup) {
  (_cacheCleanup as { unref?: () => void }).unref?.();
}

function toRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function percent(value: unknown): number | null {
  return typeof value === "number" && value >= 0 && value <= 100 ? value : null;
}

export function parseGoogleAiUltraUsageResponse(data: unknown): GoogleAiUltraQuota | null {
  const obj = toRecord(data);
  const remaining = percent(obj.remainingPercentage);
  if (remaining === null) return null;
  const used = 100 - remaining;
  const resetAt = parseResetTime(obj.resetTime);
  const window = { percentUsed: used / 100, resetAt };
  const modelShares: { model: string; percentUsed: number }[] = [];
  if (used > 0 && Array.isArray(obj.modelUsages)) {
    for (const item of obj.modelUsages) {
      const share = percent(toRecord(item).usedPercentage);
      const model = toRecord(item).modelId;
      if (typeof model === "string" && model && share !== null) {
        modelShares.push({ model, percentUsed: share });
      }
    }
  }
  modelShares.sort((a, b) => b.percentUsed - a.percentUsed);
  return {
    used,
    total: 100,
    ...window,
    windows: { monthly: window },
    windowMonthly: window,
    ...(modelShares.length > 0 ? { modelShares } : {}),
  };
}

function quotaCredentials(row: Record<string, unknown>, psd: Record<string, unknown>) {
  // Tokens live in the row's own (decrypted) columns; providerSpecificData is the
  // fallback some imported connections use.
  const pick = (rowValue: unknown, psdValue: unknown) =>
    typeof rowValue === "string" && rowValue
      ? rowValue
      : typeof psdValue === "string" && psdValue
        ? psdValue
        : null;
  const accessToken = pick(row.accessToken, psd.accessToken);
  const refreshToken = pick(row.refreshToken, psd.refreshToken);
  const expiry = parseTokenExpiryMs(
    row.tokenExpiresAt ?? row.expiresAt ?? psd.tokenExpiresAt ?? psd.expiresAt
  );
  return { accessToken, refreshToken, expiry };
}

function refreshedAccessToken(token: unknown) {
  const fresh = typeof token === "string" ? token : toRecord(token).accessToken;
  return typeof fresh === "string" && fresh ? fresh : null;
}

async function requestUsage(connectionId: string): Promise<GoogleAiUltraQuota | null> {
  const store = getRegisteredConnectionStore();
  if (!store) return null;
  const { getProviderConnectionById } = store;
  const row = toRecord(await getProviderConnectionById(connectionId));
  if (row.provider !== "google-ai-ultra-hermes") return null;
  const psd = toRecord(row.providerSpecificData);
  const { accessToken, refreshToken, expiry } = quotaCredentials(row, psd);
  const read = async (token: string) => {
    await throttleQuotaFetch();
    return fetch(ULTRA_USAGE_URL, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}`, "User-Agent": "Hermes-Agent" },
      signal: AbortSignal.timeout(8_000),
    });
  };
  let response = accessToken && (!expiry || expiry > Date.now()) ? await read(accessToken) : null;
  if (!response || response.status === 401) {
    await response?.body?.cancel();
    if (!refreshToken) return null;
    const { getAccessToken } = await import("./tokenRefresh.ts");
    const { updateProviderCredentials } = await import("../../src/sse/services/tokenRefresh.ts");
    const persist = async (result: unknown) => {
      await updateProviderCredentials(connectionId, result);
    };
    const token = await getAccessToken(
      "google-ai-ultra-hermes",
      { connectionId, accessToken, refreshToken, expiresAt: 0, providerSpecificData: psd },
      null,
      null,
      persist
    );
    const fresh = refreshedAccessToken(token);
    if (!fresh) return null;
    response = await read(fresh);
  }
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  return parseGoogleAiUltraUsageResponse(await response.json());
}

const inFlight = new Map<string, Promise<GoogleAiUltraQuota | null>>();

export async function fetchGoogleAiUltraQuota(
  connectionId: string,
  optionsOrConnection?: { forceRefresh?: boolean } | Record<string, unknown>
): Promise<GoogleAiUltraQuota | null> {
  if (!connectionId) return null;
  if (optionsOrConnection?.forceRefresh === true) quotaCache.delete(connectionId);
  const active = inFlight.get(connectionId);
  if (active) return active;
  const cached = quotaCache.get(connectionId);
  const now = Date.now();
  if (
    cached &&
    now - cached.fetchedAt < CACHE_TTL_MS &&
    (!cached.quota.resetAt || Date.parse(cached.quota.resetAt) > now)
  ) {
    return cached.quota;
  }
  const pending = runWithAssignedConnectionProxy(
    connectionId,
    async () => {
      const quota = await requestUsage(connectionId);
      if (!quota || (quota.resetAt && Date.parse(quota.resetAt) <= Date.now())) return null;
      return { ...quota, observedAt: now };
    },
    () => null,
    { pinAccountRoute: true }
  ).catch(() => null);
  inFlight.set(connectionId, pending);
  try {
    const quota = await pending;
    if (quota && inFlight.get(connectionId) === pending) {
      quotaCache.set(connectionId, { quota, fetchedAt: Date.now() });
    }
    return quota;
  } finally {
    if (inFlight.get(connectionId) === pending) inFlight.delete(connectionId);
  }
}

export function invalidateGoogleAiUltraQuotaCache(connectionId: string): void {
  quotaCache.delete(connectionId);
  inFlight.delete(connectionId);
}

export function registerGoogleAiUltraQuotaFetcher(): void {
  registerQuotaFetcher("google-ai-ultra-hermes", fetchGoogleAiUltraQuota);
  registerQuotaCacheInvalidator("google-ai-ultra-hermes", invalidateGoogleAiUltraQuotaCache);
  registerMonitorFetcher("google-ai-ultra-hermes", fetchGoogleAiUltraQuota);
}
