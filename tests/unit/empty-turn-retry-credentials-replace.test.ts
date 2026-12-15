import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppliedProxySink } from "../../open-sse/utils/proxyFetch.ts";

// DATA_DIR must be set before the first import that reaches the DB module.
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-empty-turn-creds-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";
delete process.env.REDIS_URL;
delete process.env.OMNIROUTE_SESSION_AFFINITY_STORE;
process.env.API_KEY_SECRET = `test-empty-turn-creds-${Date.now()}`;

const { runEmptyTurnRetryLoop } =
  await import("../../open-sse/handlers/chatCore/emptyTurnRetryLoop.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const core = await import("../../src/lib/db/core.ts");
const { setProxyForLevel } = await import("../../src/lib/db/settings.ts");
const {
  isDirectFetchContext,
  isUnassignedFetchContext,
  resolveProxyForRequest,
  runWithAppliedProxyCapture,
  runWithDirectFetchContext,
  runWithProxyContext,
} = await import("../../open-sse/utils/proxyFetch.ts");

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

type LoopDeps = Parameters<typeof runEmptyTurnRetryLoop>[0];

const frame = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;
const MUTE = `${frame({
  id: "c",
  object: "chat.completion.chunk",
  model: "m",
  choices: [{ delta: { role: "assistant", content: "" }, finish_reason: "stop" }],
})}data: [DONE]\n\n`;
const CONTENT = `${frame({
  id: "c",
  object: "chat.completion.chunk",
  model: "m",
  choices: [{ delta: { content: "served" }, finish_reason: "stop" }],
})}data: [DONE]\n\n`;

const sse = (body: string) =>
  new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });

function deps(
  credentials: Record<string, unknown>,
  next: Record<string, unknown>,
  seen: Array<Record<string, unknown>>
): LoopDeps {
  return {
    providerResponse: sse(MUTE),
    credentials,
    provider: "openai",
    currentModel: "gpt-4.1",
    model: "gpt-4.1",
    targetFormat: FORMATS.OPENAI,
    clientResponseFormat: FORMATS.OPENAI,
    isAborted: () => false,
    timeoutMs: 0,
    maxTimeoutMs: 0,
    maxRetries: 1,
    translatedBody: {},
    finalBody: {},
    providerUrl: "https://example.test",
    providerHeaders: {},
    correlationId: "c",
    traceId: "t",
    log: null,
    getProviderCredentials: async () => next,
    executeProviderRequest: async () => {
      seen.push({ ...credentials });
      return { response: sse(CONTENT) };
    },
    noteOutcome: () => {},
    logTargetRequest: () => {},
    captureBody: (body: unknown) => body,
  } as LoopDeps;
}

const hermes = "google-ai-ultra-hermes";
const relay = { type: "vercel", host: "retry-b.invalid", port: 443, relayAuth: "fixture" };
const target = "https://generativelanguage.googleapis.com/v1beta";

test("Hermes empty streams keep each account's route across A → B → B → A", async (t) => {
  const oldBypass = process.env.NO_PROXY;
  process.env.NO_PROXY = "googleapis.com";
  t.after(() => {
    if (oldBypass === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = oldBypass;
  });
  await setProxyForLevel("key", "retry-b", relay);
  const credentials = { connectionId: "retry-a" };
  const next = { connectionId: "retry-b" };
  const loop = deps(credentials, next, []);
  loop.provider = hermes;
  loop.maxRetries = 3;
  const routes: unknown[] = [];
  loop.executeProviderRequest = async () => {
    routes.push([
      credentials.connectionId,
      isDirectFetchContext(),
      resolveProxyForRequest(target).proxyUrl,
    ]);
    if (routes.length === 1) {
      await setProxyForLevel("key", "retry-b", { ...relay, host: "rotated.invalid" });
    } else if (routes.length === 2) {
      next.connectionId = "retry-a";
    }
    return { response: sse(routes.length === 3 ? CONTENT : MUTE) };
  };
  const sink: AppliedProxySink = { proxy: null };
  const result = await runWithAppliedProxyCapture(sink, () =>
    runWithDirectFetchContext(() => runEmptyTurnRetryLoop(loop))
  );
  assert.equal(sink.proxy, null);
  assert.equal(sink.retryRoute, undefined);
  assert.deepEqual(routes, [
    ["retry-b", false, "https://retry-b.invalid"],
    ["retry-b", false, "https://retry-b.invalid"],
    ["retry-a", true, null],
  ]);
  assert.equal(await result.providerResponse.text(), CONTENT);
  assert.equal(credentials.connectionId, "retry-a");
});

test("a retry resolves B with the caller's key, not B's default relay", async () => {
  const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
  const { createProxy } = await import("../../src/lib/db/proxies.ts");
  const { updateSettings } = await import("../../src/lib/db/settings.ts");
  const { createApiKey, updateApiKeyPermissions } = await import("../../src/lib/db/apiKeys.ts");
  const row = await createProviderConnection({
    provider: hermes,
    authType: "oauth",
    name: "B",
    proxyEnabled: true,
    perKeyProxyEnabled: true,
  });
  const connectionId = String(row.id);
  await updateSettings({ perKeyProxyEnabled: true });
  await setProxyForLevel("key", connectionId, relay);
  const proxy = await createProxy({
    name: "Key route",
    host: "key.invalid",
    type: "socks5",
    port: 1080,
  });
  assert.ok(proxy);
  const { id } = await createApiKey("retry-key", "fixture");
  await updateApiKeyPermissions(id, { proxyId: proxy.id });
  const loop = deps({ connectionId: "key-a" }, { connectionId }, []);
  loop.provider = hermes;
  loop.routing = {
    leased: false,
    forcedConnectionId: null,
    apiKey: { id, allowedConnections: ["key-a", connectionId] },
  };
  const seen: unknown[] = [];
  loop.executeProviderRequest = async () => {
    seen.push(resolveProxyForRequest(target).proxyUrl);
    return { response: sse(CONTENT) };
  };
  const sink: AppliedProxySink = { proxy: null };
  await runWithAppliedProxyCapture(sink, () =>
    runWithDirectFetchContext(() => runEmptyTurnRetryLoop(loop))
  );
  assert.deepEqual(seen, ["socks5://key.invalid:1080"]);
  assert.equal(sink.retryRoute?.level, "apiKey");
  assert.equal(sink.retryRoute?.levelId, id);
});

test("a retry cannot widen the effective connection scope or the key's allowlist", async () => {
  for (const [scope, key] of [
    [["a"], ["a", "b"]],
    [["a", "b"], ["a"]],
    [["a"], ["b"]],
    [[], ["a", "b"]],
  ]) {
    const seen: Array<Record<string, unknown>> = [];
    const loop = deps({ connectionId: "a" }, { connectionId: "b" }, seen);
    loop.provider = hermes;
    loop.routing = {
      leased: false,
      forcedConnectionId: null,
      apiKey: { allowedConnections: key },
      allowedConnections: scope,
    };
    const result = await runEmptyTurnRetryLoop(loop);
    assert.deepEqual(seen, []);
    assert.equal(result.adopted, false);
  }
});

test("a retry cannot return to an account that failed earlier in the request", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const loop = deps({ connectionId: "a" }, { connectionId: "b" }, seen);
  loop.provider = "agy-acp";
  loop.routing = {
    leased: false,
    forcedConnectionId: null,
    apiKey: null,
    excludedConnectionIds: ["b"],
  };
  const result = await runEmptyTurnRetryLoop(loop);
  assert.equal(result.adopted, false);
  assert.deepEqual(seen, []);
});

test("an unavailable retry route leaves the original stream and credentials untouched", async () => {
  const { createProxyAndAssign } = await import("../../src/lib/db/proxies.ts");
  await createProxyAndAssign(
    { name: "Offline", type: "http", host: "offline.invalid", port: 8080, status: "inactive" },
    { scope: "account", scopeId: "offline-b" }
  );
  const credentials = { connectionId: "direct-a", original: true };
  const seen: Array<Record<string, unknown>> = [];
  const loop = deps(credentials, { connectionId: "offline-b" }, seen);
  loop.provider = hermes;
  const result = await runWithDirectFetchContext(() => runEmptyTurnRetryLoop(loop));
  assert.deepEqual(seen, []);
  assert.equal(result.adopted, false);
  assert.deepEqual(credentials, { connectionId: "direct-a", original: true });
  assert.equal(await result.providerResponse.text(), MUTE);
});

test("only an adopted retry can replace the session pin it observed", async () => {
  const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
  const { updateSettings } = await import("../../src/lib/db/settings.ts");
  const { getSessionAccountAffinity } = await import("../../src/lib/db/sessionAccountAffinity.ts");
  const { getProviderCredentials } = await import("../../src/sse/services/auth.ts");
  const provider = "gemini";
  const model = "gemini-2.5-flash";
  const ttl = 60_000;
  await updateSettings({ sessionAffinityTtlMs: ttl });
  const ids: string[] = [];
  for (const name of ["a", "b", "c"]) {
    const row = await createProviderConnection({
      provider,
      authType: "apikey",
      name,
      apiKey: `fixture-affinity-${name}`,
      isActive: true,
      testStatus: "active",
    });
    ids.push(String(row.id));
  }
  const [a, b, c] = ids;
  for (const outcome of ["rejected", "adopted", "concurrent"]) {
    const sessionKey = `retry-affinity-${outcome}`;
    const pin = () => getSessionAccountAffinity(sessionKey, provider, ttl)?.connectionId;
    await getProviderCredentials(provider, null, [a], model, { sessionKey });
    assert.equal(pin(), a);
    const credentials = { connectionId: a };
    const loop = deps(credentials, {}, []);
    delete loop.getProviderCredentials;
    loop.provider = provider;
    loop.model = model;
    loop.currentModel = model;
    loop.routing = {
      leased: false,
      forcedConnectionId: null,
      apiKey: null,
      sessionKey,
      allowedConnections: [a, b],
    };
    const dispatched: unknown[] = [];
    loop.executeProviderRequest = async () => {
      dispatched.push([
        credentials.connectionId,
        pin(),
        Object.values(credentials).some((value) => typeof value === "function"),
      ]);
      if (outcome === "concurrent") {
        await getProviderCredentials(provider, null, [c], model, { sessionKey });
      }
      return {
        response: outcome === "rejected" ? new Response(null, { status: 503 }) : sse(CONTENT),
      };
    };
    const result = await runEmptyTurnRetryLoop(loop);
    assert.deepEqual(dispatched, [[b, a, false]], outcome);
    assert.equal(result.adopted, outcome !== "rejected");
    assert.equal(credentials.connectionId, result.adopted ? b : a);
    assert.equal(await result.providerResponse.text(), result.adopted ? CONTENT : MUTE);
    assert.equal(pin(), outcome === "concurrent" ? c : credentials.connectionId);
  }
});

test("a rejected ACP redispatch rolls back the applied route and the account", async () => {
  const { connectionProxyEnv } = await import("../../open-sse/services/agyCliProxy.ts");
  await setProxyForLevel("key", "acp-b", { type: "socks5", host: "acp-b.invalid", port: 1080 });
  const credentials = { connectionId: "acp-a", original: true };
  const loop = deps(credentials, { connectionId: "acp-b" }, []);
  loop.provider = "agy-acp";
  const seen: unknown[] = [];
  loop.executeProviderRequest = async () => {
    const env = await connectionProxyEnv(credentials.connectionId);
    seen.push([credentials.connectionId, env.HTTPS_PROXY]);
    throw new Error("retry failed");
  };
  const sink = { proxy: null };
  const result = await runWithAppliedProxyCapture(sink, () =>
    runWithDirectFetchContext(() => runEmptyTurnRetryLoop(loop))
  );
  assert.deepEqual(seen, [["acp-b", "socks5://acp-b.invalid:1080"]]);
  assert.equal(result.adopted, false);
  assert.equal(sink.proxy, null);
  assert.deepEqual(credentials, { connectionId: "acp-a", original: true });
  assert.equal(await result.providerResponse.text(), MUTE);
});

test("a broken JSON retry leaves the drained ACP response and account available", async () => {
  const credentials = { connectionId: "original", original: true };
  const loop = deps(credentials, { connectionId: "broken-json" }, []);
  loop.provider = "agy-acp";
  let attempts = 0;
  loop.executeProviderRequest = async () => {
    attempts++;
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("upstream dropped"));
      },
    });
    return { response: new Response(broken, { headers: { "content-type": "application/json" } }) };
  };
  const result = await runEmptyTurnRetryLoop(loop);
  assert.equal(attempts, 1);
  assert.equal(result.adopted, false);
  assert.equal(await result.providerResponse.text(), MUTE);
  assert.deepEqual(credentials, { connectionId: "original", original: true });
});

test("a failed return to A keeps B's explicit direct stream and attribution", async () => {
  const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
  const row = await createProviderConnection({
    provider: "agy-acp",
    authType: "none",
    name: "Direct B",
    proxyEnabled: false,
  });
  const credentials = { connectionId: "relay-a" };
  const next = { connectionId: String(row.id) };
  const loop = deps(credentials, next, []);
  loop.provider = "agy-acp";
  loop.maxRetries = 2;
  const seen: unknown[] = [];
  loop.executeProviderRequest = async () => {
    seen.push([credentials.connectionId, isDirectFetchContext()]);
    next.connectionId = "relay-a";
    return { response: seen.length === 1 ? sse(MUTE) : new Response(null, { status: 503 }) };
  };
  const sink: AppliedProxySink = { proxy: null };
  const result = await runWithAppliedProxyCapture(sink, () =>
    runWithProxyContext(relay, () => runEmptyTurnRetryLoop(loop))
  );
  assert.deepEqual(seen, [
    [row.id, true],
    ["relay-a", false],
  ]);
  assert.equal(credentials.connectionId, row.id);
  assert.equal(sink.proxy, null);
  assert.equal(sink.retryRoute?.level, "direct");
  assert.equal(await result.providerResponse.text(), MUTE);
});

test("an unassigned account inherits neither a previous relay nor a forced direct route", async () => {
  const seen: unknown[] = [];
  const run = () => {
    const loop = deps({ connectionId: "assigned-a" }, { connectionId: "unassigned-b" }, []);
    loop.provider = hermes;
    loop.executeProviderRequest = async () => {
      seen.push(isUnassignedFetchContext());
      return { response: sse(CONTENT) };
    };
    return runEmptyTurnRetryLoop(loop);
  };
  await runWithProxyContext(relay, run, { accountPinned: true });
  await runWithDirectFetchContext(run);
  assert.deepEqual(seen, [true, true]);
});

test("the retry runs on the next connection's credentials only", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const credentials = {
    connectionId: "conn-A",
    apiKey: "key-A",
    copilotSessionToken: "session-of-A",
    routing: { leaseId: "lease-of-A" },
  };
  const next = { connectionId: "conn-B", apiKey: "key-B" };
  const result = await runEmptyTurnRetryLoop(deps(credentials, next, seen));
  assert.equal(result.adopted, true);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], { connectionId: "conn-B", apiKey: "key-B" });
});

test("a rejected retry restores the original credentials in full", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const credentials = {
    connectionId: "conn-A",
    apiKey: "key-A",
    copilotSessionToken: "session-of-A",
  };
  const original = { ...credentials };
  const loopDeps = deps(credentials, { connectionId: "conn-B", apiKey: "key-B" }, seen);
  loopDeps.executeProviderRequest = async () => {
    seen.push({ ...credentials });
    throw new Error("retry failed");
  };
  const result = await runEmptyTurnRetryLoop(loopDeps);
  assert.equal(result.adopted, false);
  assert.deepEqual(credentials, original);
});
