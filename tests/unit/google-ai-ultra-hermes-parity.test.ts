import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const dir = mkdtempSync(join(tmpdir(), "hermes-parity-"));
process.env.DATA_DIR = dir;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";
const { resetDbInstance } = await import("../../src/lib/db/core.ts");
const { createProviderConnection, getProviderConnectionById } =
  await import("../../src/lib/db/providers.ts");
const { findExistingOAuthConnectionMatch, buildOAuthTokenUpdate } =
  await import("../../src/lib/oauth/connectionPersistence.ts");
const { googleAiUltra } = await import("../../src/lib/oauth/providers/googleAiUltra.ts");
const { generateDpopJwk } = await import("../../open-sse/services/googleAiUltraAuth.ts");
const { GoogleAiUltraExecutor } = await import("../../open-sse/executors/googleAiUltra.ts");
const { refreshAndUpdateCredentialsWithResolver } =
  await import("../../src/lib/usage/providerLimits/credentialRefresh.ts");
const { testOAuthConnection } = await import("../../src/app/api/providers/[id]/test/route.ts");
const listing = await import("../../src/lib/providers/mergeProviderModelListing.ts");
const { googleAiUltraProvider } =
  await import("../../open-sse/config/providers/registry/google-ai-ultra-hermes/index.ts");
const provider = "google-ai-ultra-hermes";
const email = "fixture@example.invalid";

test.after(async () => {
  const { closeCallLogSaves } = await import("../../src/lib/usage/callLogs.ts");
  await closeCallLogSaves(5_000);
  resetDbInstance();
  rmSync(dir, { recursive: true, force: true });
});

test("registry rows stay in Models when legacy custom overlays and stale sync data exist", () => {
  const registryModels = googleAiUltraProvider.models;
  const syncedModels = registryModels.slice(1).map(({ id, name }) => ({ id, name }));
  const customModels = [
    ...registryModels.map(({ id }) => ({ id, name: id, source: "imported" })),
    { id: "obsolete", source: "auto-sync" },
    { id: "user-model", source: "manual" },
  ];
  const merged = listing.mergeProviderModelListing({
    providerId: provider,
    registryModels,
    syncedModels,
    customModels,
    syncedCatalogAuthoritative: true,
  });
  assert.deepEqual(
    merged.map(({ id, name, source }) => [id, name, source]),
    registryModels.map(({ id, name }) => [id, name, "system"])
  );
  const visible = listing.customModelsForDisplay(
    provider,
    [...customModels, { id: registryModels[0].id, source: "manual" }],
    syncedModels.map(({ id }) => id)
  );
  assert.deepEqual(visible, [{ id: "user-model", source: "manual" }]);
  assert.equal(listing.customModelsForDisplay("other", customModels, []), customModels);
});

test("the OAuth health probe uses real usage status, never marks an unsupported connection valid", async (t) => {
  const status = [200, 401, 429];
  const seen: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    seen.push(`${init.method} ${url} ${new Headers(init.headers).get("authorization")}`);
    return Response.json({ remainingPercentage: 60 }, { status: status.shift() });
  });
  const connection = {
    provider,
    accessToken: "fixture",
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
  };
  assert.equal((await testOAuthConnection(connection)).valid, true);
  const rejected = await testOAuthConnection(connection);
  assert.equal(rejected.valid, false);
  assert.equal(rejected.statusCode, 401);
  const busy = await testOAuthConnection(connection);
  assert.equal(busy.diagnosis?.code, "probe_inconclusive");
  assert.deepEqual(
    seen,
    Array(3).fill(
      "GET https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota Bearer fixture"
    )
  );
});

test("a live probe retries one premature Hermes 401 using only the selected account", async (t) => {
  const before = process.env.GOOGLE_AI_ULTRA_CLIENT_ID;
  process.env.GOOGLE_AI_ULTRA_CLIENT_ID = "local-fixture";
  t.after(() => {
    if (before === undefined) delete process.env.GOOGLE_AI_ULTRA_CLIENT_ID;
    else process.env.GOOGLE_AI_ULTRA_CLIENT_ID = before;
  });
  const row = await createProviderConnection({
    provider,
    authType: "oauth",
    accessToken: "old-probe",
    refreshToken: "probe-rotation",
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
    providerSpecificData: { sub: "probe", dpopPrivateJwk: generateDpopJwk(), autoSync: false },
  });
  const seen: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (String(url) === "https://oauth2.googleapis.com/token") {
      seen.push("rotate");
      return Response.json(
        { access_token: "new-probe", refresh_token: "rotated-probe", expires_in: 3600 },
        { headers: { "dpop-nonce": "next" } }
      );
    }
    const bearer = new Headers(init.headers).get("authorization") || "";
    seen.push(bearer);
    return new Response(null, { status: bearer === "Bearer old-probe" ? 401 : 200 });
  });
  const result = await testOAuthConnection(row);
  assert.equal(result.valid, true);
  assert.equal(result.refreshed, true);
  assert.deepEqual(seen, ["Bearer old-probe", "rotate", "Bearer new-probe"]);
  const saved = await getProviderConnectionById(String(row?.id));
  assert.equal(saved?.refreshToken, "rotated-probe");
  assert.equal((saved?.providerSpecificData as Record<string, unknown>).dpopNonce, "next");
});

test("Claude hook context, tool media and explicit effort survive the Hermes conversion", async (t) => {
  const { claudeToOpenAIRequest } =
    await import("../../open-sse/translator/request/claude-to-openai.ts");
  const wire: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    wire.push(JSON.parse(String(init.body)));
    return Response.json({ status: "completed", steps: [] });
  });
  const model = "gemini-4-neon";
  const messages = [
    { role: "user", content: "initial" },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "render", name: "inspect", input: {} }],
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "render",
          is_error: true,
          content: [
            { type: "text", text: "partial output" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
            { type: "document", source: { type: "url", url: "https://example.test/report.pdf" } },
          ],
        },
      ],
    },
    { role: "system", content: "hook" },
  ];
  for (const effort of [{ reasoning_effort: "low" }, { reasoning: { effort: "low" } }]) {
    const body = claudeToOpenAIRequest(model, { system: "prefix", messages, ...effort }, false, {
      _provider: provider,
      _targetFormat: "openai",
    });
    const response = await new GoogleAiUltraExecutor().execute({
      model,
      body,
      stream: false,
      credentials: { accessToken: "fixture" },
    });
    assert.ok(!(response instanceof Response) && response.response.ok);
    const actual = wire.at(-1)!;
    assert.equal((actual.generation_config as Record<string, unknown>).thinking_level, "low");
    const steps = actual.input as Record<string, unknown>[];
    assert.deepEqual(steps.slice(-2), [
      {
        type: "function_result",
        name: "inspect",
        call_id: "render",
        is_error: true,
        result: [
          { type: "text", text: "partial output" },
          { type: "image", mime_type: "image/png", data: "AAAA" },
          { type: "document", uri: "https://example.test/report.pdf" },
        ],
      },
      { type: "system_input", content: [{ type: "text", text: "hook" }] },
    ]);
  }
});

test("Hermes logs requested and sent Carbon effort only with explicit opt-in", async (t) => {
  const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
  const { getDbInstance } = await import("../../src/lib/db/core.ts");
  const { waitForCallLogSaves } = await import("../../src/lib/usage/callLogs.ts");
  const key = "OMNIROUTE_LOG_ALL_REASONING_EFFORT";
  const previous = process.env[key];
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.match(String(url), /interactions:createPerUserQuota$/);
    sent.push(JSON.parse(String(init.body)).generation_config.thinking_level);
    return Response.json({
      status: "completed",
      steps: [{ type: "model_output", content: [{ type: "text", text: "OK" }] }],
      usage: {
        total_input_tokens: 40_000,
        total_cached_tokens: 38_000,
        total_output_tokens: 2,
        total_tokens: 40_002,
      },
    });
  });
  const model = "gemini-4-carbon";
  for (const optedIn of [false, true]) {
    if (optedIn) process.env[key] = "true";
    else delete process.env[key];
    const correlationId = `hermes-effort-${optedIn}`;
    const body = {
      model,
      max_tokens: 128,
      stream: false,
      thinking: { type: "adaptive" },
      output_config: { effort: "max" },
      messages: [{ role: "user", content: "history ".repeat(12_000) + correlationId }],
    };
    const result = await handleChatCore({
      body,
      correlationId,
      modelInfo: { provider, model },
      credentials: { accessToken: "fixture", providerSpecificData: {} },
      log: { debug() {}, info() {}, warn() {}, error() {} },
      clientRawRequest: {
        endpoint: "/v1/messages",
        body: structuredClone(body),
        headers: new Headers({ accept: "application/json" }),
      },
    } as Parameters<typeof handleChatCore>[0]);
    assert.ok(!(result instanceof Response) && result.response?.ok);
    const reply = await result.response.json();
    assert.equal(reply.content[0].text, "OK");
    assert.equal(reply.usage.input_tokens, 2_000);
    assert.equal(reply.usage.cache_read_input_tokens, 38_000);
    assert.ok(await waitForCallLogSaves(5_000));
    const row = getDbInstance()
      .prepare(
        `SELECT tokens_in, tokens_cache_read, reasoning_effort_requested, reasoning_effort_upstream,
                json_extract(context_token_counts, '$.messages') > 0 AS counted_messages
         FROM call_logs WHERE correlation_id = ? AND provider = ? AND path = '/v1/messages'`
      )
      .get(correlationId, provider);
    assert.deepEqual(row, {
      tokens_in: 40_000,
      tokens_cache_read: 38_000,
      counted_messages: 1,
      reasoning_effort_requested: optedIn ? "max" : null,
      reasoning_effort_upstream: optedIn ? "high" : null,
    });
  }
  assert.deepEqual(sent, ["high", "high"]);
});

test("a no-log Hermes request omits the conversation from the pending preview", async (t) => {
  const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
  const { getPendingById } = await import("../../src/lib/usage/usageHistory.ts");
  const model = "gemini-4-carbon";
  const connectionId = "hermes-private-preview";
  const text = "pending-preview-fixture";
  const body = { model, stream: false, messages: [{ role: "user", content: text }] };
  let preview: string | undefined;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.ok(String(init.body).includes(text));
    const entry = [...getPendingById().values()].find((row) => row.connectionId === connectionId);
    preview = JSON.stringify(entry);
    return Response.json({
      status: "completed",
      steps: [{ type: "model_output", content: [{ type: "text", text: "OK" }] }],
    });
  });
  const result = await handleChatCore({
    body,
    connectionId,
    modelInfo: { provider, model },
    credentials: { connectionId, accessToken: "fixture", providerSpecificData: {} },
    log: { debug() {}, info() {}, warn() {}, error() {} },
    clientRawRequest: {
      endpoint: "/v1/chat/completions",
      body: structuredClone(body),
      headers: new Headers({ "x-omniroute-no-log": "true" }),
    },
  } as Parameters<typeof handleChatCore>[0]);
  assert.ok(!(result instanceof Response) && result.response?.ok);
  assert.ok(preview);
  assert.ok(!preview.includes(text));
});

test("Hermes keeps hooks between a call and its real result on the Interactions wire", async (t) => {
  const { translateRequest } = await import("../../open-sse/translator/index.ts");
  const model = "gemini-4-neon";
  const messages = [
    { role: "user", content: "start" },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "op", name: "inspect", input: {} }],
    },
    { role: "system", content: "hook" },
    {
      role: "user",
      content: [
        { type: "text", text: "before" },
        { type: "tool_result", tool_use_id: "op", content: "denied", is_error: true },
        { type: "text", text: "after" },
      ],
    },
  ];
  const translate = (history: typeof messages) =>
    translateRequest(
      "claude",
      "openai",
      model,
      { system: "prefix", messages: history },
      false,
      {},
      provider
    );
  assert.throws(() => translate(messages.slice(0, 3)), { statusCode: 400 });
  const wire: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    wire.push(JSON.parse(String(init.body)));
    return Response.json({ status: "completed", steps: [] });
  });
  await new GoogleAiUltraExecutor().execute({
    model,
    body: translate(messages),
    stream: false,
    credentials: { accessToken: "fixture" },
  });
  assert.equal(wire.length, 1);
  assert.equal(wire[0].system_instruction, "prefix");
  const steps = wire[0].input as Record<string, unknown>[];
  assert.equal(steps.at(-5)?.type, "function_call");
  assert.deepEqual(steps.slice(-4), [
    { type: "system_input", content: [{ type: "text", text: "hook" }] },
    { type: "user_input", content: [{ type: "text", text: "before" }] },
    { type: "function_result", name: "inspect", call_id: "op", result: "denied", is_error: true },
    { type: "user_input", content: [{ type: "text", text: "after" }] },
  ]);
});

test("Hermes accepts a mixed Responses failure without guessing a missing ID", async () => {
  const { translateRequest } = await import("../../open-sse/translator/index.ts");
  const { convertResponsesApiFormat } =
    await import("../../open-sse/translator/helpers/responsesApiHelper.ts");
  const call = { type: "function_call", name: "read", call_id: "r1", arguments: "{}" };
  const result = { role: "tool", tool_call_id: "r1", content: "denied", is_error: true };
  const model = "gemini-4-neon";
  for (const translate of [
    (body: Record<string, unknown>) =>
      translateRequest("openai-responses", "openai", model, body, false, {}, provider),
    (body: Record<string, unknown>) => convertResponsesApiFormat(body, null, provider, model),
  ]) {
    const { messages } = translate({ input: [call, result] });
    assert.ok(Array.isArray(messages));
    assert.deepEqual(messages.at(-1), result);
    assert.throws(() => translate({ input: [call, { ...result, tool_call_id: undefined }] }), {
      statusCode: 400,
    });
  }
});

test("Hermes replays parallel calls across hooks and pairs mixed custom replies by ID", async (t) => {
  const { translateRequest } = await import("../../open-sse/translator/index.ts");
  const { convertResponsesApiFormat } =
    await import("../../open-sse/translator/helpers/responsesApiHelper.ts");
  const model = "gemini-4-neon";
  const a = { type: "function_call", call_id: "a", name: "read", arguments: "{}" };
  const b = { type: "custom_tool_call", call_id: "b", name: "draw", input: "circle" };
  const hook = { type: "message", role: "system", content: "hook" };
  const replyB = { role: "tool", tool_call_id: "b", content: "denied", is_error: true };
  const replyA = { type: "function_call_output", call_id: "a", output: "ok" };
  const input = [a, hook, b, replyB, replyA];
  const chatA = {
    role: "assistant",
    content: [],
    tool_calls: [{ type: "function", id: "a", function: { name: "read", arguments: "{}" } }],
  };
  const data = { output: "ok", files: ["a"] };
  const chatReply = { role: "tool", tool_call_id: "b", content: JSON.stringify(data) };
  const mixed = [b, hook, chatA, chatReply, replyA];
  const withText = { ...chatA, content: [{ type: "output_text", text: "new turn" }] };
  const request = (body: Record<string, unknown>) =>
    translateRequest("openai-responses", "openai", model, body, false, {}, provider);
  assert.throws(() => request({ input: [b, hook, withText, chatReply, replyA] }), {
    statusCode: 400,
  });
  const wire: Record<string, unknown>[][] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    wire.push(JSON.parse(String(init.body)).input);
    return Response.json({ status: "completed", steps: [] });
  });
  for (const translate of [
    request,
    (body: Record<string, unknown>) => convertResponsesApiFormat(body, null, provider, model),
  ]) {
    for (const invalid of [
      input.slice(0, -1),
      [...input, replyB],
      [a, hook, a, replyA],
      [b, { type: "function_call_output", call_id: "b", output: "wrong type" }],
    ])
      assert.throws(() => translate({ input: invalid }), { statusCode: 400 });
    const replay = async (items: unknown[]) => {
      await new GoogleAiUltraExecutor().execute({
        model,
        body: translate({ input: structuredClone(items) }),
        stream: false,
        credentials: { accessToken: "fixture" },
      });
      return wire.at(-1)?.filter((step) => step.type !== "thought");
    };
    assert.deepEqual(await replay(input), [
      { type: "function_call", id: "a", name: "read", arguments: {} },
      { type: "system_input", content: [{ type: "text", text: "hook" }] },
      { type: "function_call", id: "b", name: "draw", arguments: { input: "circle" } },
      { type: "function_result", name: "draw", call_id: "b", result: "denied", is_error: true },
      { type: "function_result", name: "read", call_id: "a", result: "ok" },
    ]);
    const wrapped = {
      type: "custom_tool_call_output",
      call_id: "b",
      output: '{"output":"drawn","metadata":{"ok":true}}',
    };
    const { messages } = translate({ input: [b, wrapped] });
    assert.ok(Array.isArray(messages));
    assert.equal(messages.at(-1)?.content, "drawn");
    assert.deepEqual(await replay(mixed), [
      { type: "function_call", id: "b", name: "draw", arguments: { input: "circle" } },
      { type: "system_input", content: [{ type: "text", text: "hook" }] },
      { type: "function_call", id: "a", name: "read", arguments: {} },
      { type: "function_result", name: "draw", call_id: "b", result: data },
      { type: "function_result", name: "read", call_id: "a", result: "ok" },
    ]);
  }
  assert.equal(wire.length, 4);
});

test("Responses file links reach Hermes as documents alongside the prompt", async (t) => {
  const { openaiResponsesToOpenAIRequest } =
    await import("../../open-sse/translator/request/openai-responses.ts");
  const uri = "https://example.test/brief.pdf";
  const model = "gemini-4-neon";
  const input = [
    {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "Read this" },
        { type: "input_file", file_url: uri },
      ],
    },
  ];
  const body = openaiResponsesToOpenAIRequest(model, { input }, false, {}) as Record<
    string,
    unknown
  >;
  const requests: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)).input);
    return Response.json({ status: "completed", steps: [] });
  });
  await new GoogleAiUltraExecutor().execute({
    model,
    body,
    stream: false,
    credentials: { accessToken: "fixture" },
  });
  assert.deepEqual(requests, [
    [
      {
        type: "user_input",
        content: [
          { type: "text", text: "Read this" },
          { type: "document", uri },
        ],
      },
    ],
  ]);
});

test("Google sign-in normalizes identity and rejects unidentifiable accounts", () => {
  const fixture = {
    dpop_jwk: generateDpopJwk(),
    dpop_nonce: "",
    access_token: "fixture",
    refresh_token: "fixture-refresh",
  };
  const claims = { sub: "subject", email: ` ${email.toUpperCase()} `, name: " Sample " };
  const token = `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.fixture`;
  const mapped = googleAiUltra.mapTokens({ ...fixture, id_token: token }, null);
  assert.equal(mapped.email, email);
  assert.equal(mapped.displayName, "Sample");
  assert.equal(mapped.providerSpecificData.sub, claims.sub);
  assert.throws(() => googleAiUltra.mapTokens(fixture, null), /identity/i);
});

test("subject outranks email, and a targeted account cannot be replaced by a different sign-in", () => {
  const first = {
    id: "one",
    authType: "oauth",
    provider,
    email,
    providerSpecificData: { sub: "first" },
  };
  const second = { ...first, id: "two", providerSpecificData: { sub: "second" } };
  const legacy = { ...first, id: "old", providerSpecificData: {} };
  const match = (incoming: Record<string, unknown>, id?: string) =>
    findExistingOAuthConnectionMatch([legacy, first, second], provider, incoming, id);
  assert.equal(match({ ...second, email: "changed@example.invalid" })?.id, "two");
  assert.equal(match({ providerSpecificData: second.providerSpecificData })?.id, "two");
  assert.equal(match(second, "two")?.id, "two");
  assert.throws(() => match(first, "two"), /different account/i);
  assert.throws(() => match(first, "missing"), /not found/i);
  assert.equal(findExistingOAuthConnectionMatch([first], provider, second), undefined);
  assert.equal(
    findExistingOAuthConnectionMatch([legacy], provider, { email: ` ${email.toUpperCase()} ` })?.id,
    "old"
  );
  const updated = buildOAuthTokenUpdate(
    {
      ...second,
      name: email,
      providerSpecificData: { sub: "second", autoSync: true, dpopPrivateJwk: { kid: "new" } },
    },
    null,
    {
      ...second,
      name: "My label",
      providerSpecificData: { sub: "second", autoSync: false, dpopNonce: "old", customSetting: 4 },
    }
  );
  assert.equal(updated.name, "My label");
  assert.deepEqual(updated.providerSpecificData, {
    sub: "second",
    autoSync: false,
    customSetting: 4,
    dpopPrivateJwk: { kid: "new" },
  });
});

test("quota preflight does not rotate a still-usable Hermes access token near expiry", async () => {
  const connection = {
    id: "valid",
    provider,
    accessToken: "fixture",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const result = await refreshAndUpdateCredentialsWithResolver(connection, async () =>
    assert.fail("a fresh token needs no refresh executor")
  );
  assert.equal(result.refreshed, false);
});

test("database deduplication and credential refresh are account-specific", async (t) => {
  const create = (sub: string, mail?: string) =>
    createProviderConnection({
      provider,
      authType: "oauth",
      email: mail,
      accessToken: `fixture-${sub}`,
      providerSpecificData: { sub, autoSync: false },
    });
  const a = await create("account-a", email);
  const b = await create("account-b", email);
  assert.ok(a && b);
  assert.notEqual(a.id, b.id);
  assert.equal((await create("account-b"))?.id, b.id);
  const executor = new GoogleAiUltraExecutor();
  t.mock.method(executor, "refreshCredentials", async () => ({
    accessToken: "fixture-rotated",
    refreshToken: "fixture-refresh",
    expiresIn: 3600,
    providerSpecificData: { dpopNonce: "next" },
  }));
  const { connection } = await refreshAndUpdateCredentialsWithResolver(
    { id: String(a.id), provider, providerSpecificData: { sub: "account-a", autoSync: false } },
    async () => executor,
    { force: true }
  );
  assert.equal(connection.providerSpecificData?.dpopNonce, "next");
  assert.equal(connection.providerSpecificData?.autoSync, false);
  const saved = await getProviderConnectionById(String(a.id));
  assert.equal((saved?.providerSpecificData as Record<string, unknown>).dpopNonce, "next");
  assert.equal((await getProviderConnectionById(String(b.id)))?.accessToken, "fixture-account-b");
});
