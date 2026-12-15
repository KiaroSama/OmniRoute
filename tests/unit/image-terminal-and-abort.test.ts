import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CALL_LOG_SETTLE_TIMEOUT_MS } from "../helpers/callLogSettle.ts";

const dataDir = mkdtempSync(join(tmpdir(), "omniroute-image-terminal-"));
process.env.DATA_DIR = dataDir;
process.env.API_KEY_SECRET = "image-terminal-test-only";
const { getDbInstance, resetDbInstance } = await import("../../src/lib/db/core.ts");
const { createApiKey, resetApiKeyState, updateApiKeyPermissions } =
  await import("../../src/lib/db/apiKeys.ts");
const { createCombo } = await import("../../src/lib/db/combos.ts");
const { setProxyForLevel } = await import("../../src/lib/db/settings.ts");
const { getActiveProxyContext, isDirectFetchContext } =
  await import("../../open-sse/utils/proxyFetch.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
const { waitForCallLogSaves } = await import("../../src/lib/usage/callLogs.ts");
const { executeImageWithCredentialFallback } =
  await import("../../src/sse/services/imageCredentialRetry.ts");
const { handleImageGeneration } = await import("../../open-sse/handlers/imageGeneration.ts");
const { POST } = await import("../../src/app/api/v1/images/edits/route.ts");

const model = "antigravity/gemini-3.1-flash-image";
const credentials = { connectionId: "fixture", projectId: "project", accessToken: "fixture" };
const originalFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test.after(async () => {
  try {
    assert.equal(await waitForCallLogSaves(CALL_LOG_SETTLE_TIMEOUT_MS), true);
  } finally {
    resetApiKeyState();
    resetDbInstance();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("a terminal image result wins over both authentication and quota rotation", async () => {
  for (const status of [401, 429]) {
    const failure = { success: false, status, error: "Individual quota reached", retryable: false };
    const { result } = await executeImageWithCredentialFallback({
      provider: "antigravity",
      requestedModel: model,
      credentials,
      execute: async () => failure,
      selectNextCredentials: async () => assert.fail("A terminal result must not select a sibling"),
    });
    assert.equal(result, failure);
  }
});

test("Gemini rejects masked input, respects terminal 401 and skips cancelled fetches", async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return Response.json({ error: { message: "Rejected", retryable: false } }, { status: 401 });
  };
  const request = { body: { model, prompt: "draw a bird" }, credentials, log: null };
  const masked = await handleImageGeneration({
    ...request,
    body: {
      ...request.body,
      image: "data:image/png;base64,AQ==",
      mask: "data:image/png;base64,Ag==",
    },
  });
  assert.ok("status" in masked && masked.status === 400);
  assert.ok("retryable" in masked && masked.retryable === false);
  const rejected = await handleImageGeneration(request);
  assert.ok("status" in rejected && rejected.status === 401);
  assert.ok("retryable" in rejected && rejected.retryable === false);
  const cancelled = await handleImageGeneration({ ...request, signal: AbortSignal.abort() });
  assert.ok("status" in cancelled && cancelled.status === 499);
  assert.ok("retryable" in cancelled && cancelled.retryable === false);
  assert.equal(calls, 1);
});

const references = Array.from({ length: 14 }, (_, i) =>
  Buffer.from([0x89, 0x50, 0x4e, 0x47, i]).toString("base64")
);
const images = references.map((value) => `data:image/png;base64,${value}`);

function seedAccount(name: string, proxyEnabled = false) {
  return createProviderConnection({
    provider: "antigravity",
    authType: "oauth",
    name,
    accessToken: `fixture-${name}`,
    projectId: `${name}-project`,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    isActive: true,
    testStatus: "active",
    proxyEnabled,
    providerSpecificData: { quotaPreflightEnabled: false },
  });
}

function postEdit(
  key: string,
  target: string,
  extra: Record<string, unknown> = {},
  signal?: AbortSignal
) {
  return POST(
    new Request("http://localhost/api/v1/images/edits", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: target, images, prompt: "combine these", ...extra }),
      signal,
    })
  );
}

test("Gemini edits reject masks, cancel fetch and attribute 14 references once", async () => {
  const connection = await seedAccount("image-edits");
  const key = await createApiKey("Image test", "image-edit-test", [], {
    allowedConnections: [String(connection.id)],
  });
  const edit = (extra: Record<string, unknown> = {}, signal?: AbortSignal) =>
    postEdit(key.key, model, extra, signal);
  const controller = new AbortController();
  const calls: RequestInit[] = [];
  globalThis.fetch = async (_url, options = {}) => {
    assert.ok(isDirectFetchContext(), "the selected account has proxy routing disabled");
    calls.push(options);
    if (!controller.signal.aborted) {
      controller.abort(new Error("private cancellation reason"));
      options.signal?.throwIfAborted();
    }
    const parts = [{ inlineData: { data: "aW1hZ2U=" } }];
    return Response.json({ candidates: [{ content: { parts } }] });
  };
  for (const mask of [{ mask: images[0] }, { mask_url: images[0] }]) {
    const response = await edit(mask);
    assert.equal(response.status, 400);
    assert.match(await response.text(), /mask/i);
  }
  assert.equal(calls.length, 0);
  const { POST: generate } =
    await import("../../src/app/api/v1/providers/[provider]/images/generations/route.ts");
  const scoped = await generate(
    new Request("http://localhost/api/v1/providers/antigravity/images/generations", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key.key}` },
      body: JSON.stringify({ model, prompt: "draw a bird" }),
      signal: AbortSignal.abort(),
    }),
    { params: Promise.resolve({ provider: "antigravity" }) }
  );
  assert.equal(scoped.status, 499);
  assert.equal(calls.length, 0);
  const cancelled = await edit({}, controller.signal);
  assert.equal(cancelled.status, 499);
  assert.doesNotMatch(await cancelled.text(), /private cancellation reason/);
  assert.equal(calls[0].signal?.aborted, true);
  assert.equal((await edit()).status, 200);
  assert.equal(calls.length, 2);
  const contents = JSON.parse(String(calls[1].body)).request.contents;
  const parts: { inlineData?: { data: string } }[] = contents[0].parts;
  assert.deepEqual(
    parts.slice(0, -1).map((part) => part.inlineData?.data),
    references
  );
  assert.equal(await waitForCallLogSaves(CALL_LOG_SETTLE_TIMEOUT_MS), true);
  const db = getDbInstance();
  assert.deepEqual(
    db
      .prepare("SELECT endpoint, connection_id FROM usage_history WHERE api_key_id = ?")
      .all(key.id),
    [{ endpoint: "/v1/images/edits", connection_id: connection.id }]
  );
  assert.deepEqual(
    db
      .prepare("SELECT path, connection_id FROM call_logs WHERE status = 200 AND api_key_id = ?")
      .all(key.id),
    [{ path: "/v1/images/edits", connection_id: connection.id }]
  );
});

test("Gemini combo edits enforce key and account scope and bill one 14-image edit", async () => {
  const first = await seedAccount("combo-first", true);
  const next = await seedAccount("combo-next");
  await setProxyForLevel("key", String(first.id), {
    type: "http",
    host: "combo-first.invalid",
    port: 8080,
  });
  const name = "gemini-edits";
  await createCombo({
    name,
    strategy: "priority",
    models: [
      { model, connectionId: first.id },
      { model: "antigravity/gemini-3-pro-image", connectionId: next.id },
    ],
  });
  const key = await createApiKey("Scoped edit", "combo-test", [], {
    allowedConnections: [String(next.id)],
  });
  const denied = await createApiKey("Blocked model", "combo-test");
  await updateApiKeyPermissions(denied.id, { blockedModels: ["antigravity/*"] });
  const calls: RequestInit[] = [];
  const controller = new AbortController();
  globalThis.fetch = async (_url, options = {}) => {
    calls.push(options);
    assert.ok(isDirectFetchContext());
    if (!controller.signal.aborted) controller.abort(new Error("private cancellation reason"));
    const parts = [{ inlineData: { data: "aW1hZ2U=" } }];
    return Response.json({ candidates: [{ content: { parts } }] });
  };
  assert.equal((await postEdit(denied.key, name)).status, 403);
  for (const extra of [
    { mask: images[0] },
    { mask_url: images[0] },
    { images: [...images, images[0]] },
  ]) {
    const response = await postEdit(key.key, name, extra);
    assert.equal(response.status, 400);
    assert.match(await response.text(), "images" in extra ? /at most 14/ : /mask/i);
  }
  assert.equal(calls.length, 0);
  const aborted = await postEdit(key.key, name, {}, controller.signal);
  assert.equal(aborted.status, 499);
  assert.doesNotMatch(await aborted.text(), /private cancellation reason/);
  assert.equal(calls[0].signal?.aborted, true);
  const response = await postEdit(key.key, name);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data[0].b64_json, "aW1hZ2U=");
  assert.equal(calls.length, 2);
  for (const call of calls) {
    const body = JSON.parse(String(call.body));
    assert.equal(body.project, "combo-next-project");
    assert.equal(body.model, "gemini-3-pro-image");
    const parts: { inlineData?: { data: string } }[] = body.request.contents[0].parts;
    assert.deepEqual(
      parts.slice(0, -1).map((part) => part.inlineData?.data),
      references
    );
  }
  assert.equal(await waitForCallLogSaves(CALL_LOG_SETTLE_TIMEOUT_MS), true);
  const db = getDbInstance();
  assert.deepEqual(
    db
      .prepare(
        "SELECT endpoint, connection_id, combo_strategy FROM usage_history WHERE api_key_id = ?"
      )
      .all(key.id),
    [{ endpoint: "/v1/images/edits", connection_id: next.id, combo_strategy: "priority" }]
  );
  assert.deepEqual(
    db
      .prepare("SELECT path, connection_id FROM call_logs WHERE status = 200 AND api_key_id = ?")
      .all(key.id),
    [{ path: "/v1/images/edits", connection_id: next.id }]
  );

  const both = await createApiKey("Pinned edits", "combo-test", [], {
    allowedConnections: [String(first.id), String(next.id)],
  });
  for (const terminal of [true, false]) {
    const attempted: string[] = [];
    globalThis.fetch = async (_url, options = {}) => {
      const body = JSON.parse(String(options.body));
      const proxy = getActiveProxyContext() as { host?: string } | null;
      const route = isDirectFetchContext() ? "direct" : proxy?.host;
      attempted.push(`${route}/${body.project}/${body.model}`);
      if (attempted.length === 1) {
        const error = { message: "Rejected", ...(terminal && { retryable: false }) };
        return Response.json({ error }, { status: 401 });
      }
      const parts = [{ inlineData: { data: "aW1hZ2U=" } }];
      return Response.json({ candidates: [{ content: { parts } }] });
    };
    assert.equal((await postEdit(both.key, name)).status, terminal ? 401 : 200);
    assert.deepEqual(attempted, [
      "combo-first.invalid/combo-first-project/gemini-3.1-flash-image",
      ...(terminal ? [] : ["direct/combo-next-project/gemini-3-pro-image"]),
    ]);
  }
});
