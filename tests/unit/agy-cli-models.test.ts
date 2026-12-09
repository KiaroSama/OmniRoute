/**
 * agyCliModels.ts — the catalog on the ACP transport.
 *
 * The fixture is the real stdout of `agy models` (agy 1.5.24): tab-separated
 * `id<TAB>name`, with the "Fetching available models..." progress line on
 * stderr and therefore never in this stream.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  clearAgyModelCache,
  parseAgyModelsOutput,
  readAgyCliModels,
  agyAccountContext,
  isCachedAgyNativeModel,
  toDiscoveryModels,
} from "../../open-sse/services/agyCliModels.ts";

const REAL_MODELS = [
  "gemini-4-neon-high\tGemini 4 Neon (High)",
  "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
  "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
  "gemini-pro-orchestrator-high\tOrchestrator (Pro) (High)",
  "claude-opus-5-5\tClaude Opus 5.5",
  "",
].join("\r\n");

test("the catalog parses as id/name pairs", () => {
  const models = parseAgyModelsOutput(REAL_MODELS);
  assert.equal(models.length, 5);
  assert.deepEqual(models[0], { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" });
  assert.deepEqual(models[4], { id: "claude-opus-5-5", name: "Claude Opus 5.5" });
});

test("progress and malformed lines never become models", () => {
  const models = parseAgyModelsOutput(
    [
      "Fetching available models...",
      "not a model\twith a space in the id",
      "unstructured",
      "",
      "\t",
    ].join("\n")
  );
  // "not a model" has whitespace in the id, so the two non-`Fetching` lines are
  // both rejected; the progress line is skipped by name.
  assert.deepEqual(models, []);
});

test("duplicate ids are listed once", () => {
  const models = parseAgyModelsOutput("m\tA\nm\tA (again)\n");
  assert.equal(models.length, 1);
  assert.equal(models[0].name, "A");
});

test("the catalog is read once per connection and cached", async () => {
  clearAgyModelCache();
  let calls = 0;
  const options = {
    connectionId: "conn-1",
    providerSpecificData: { transport: "acp" },
    binary: "/fake/agy",
    inspect: async () => [],
    run: async () => {
      calls += 1;
      return REAL_MODELS;
    },
    now: () => 5_000_000,
  };

  const first = await readAgyCliModels(options);
  assert.equal(first.models.length, 4);
  assert.equal(first.failure, undefined);
  assert.equal(calls, 1);

  const second = await readAgyCliModels({ ...options, now: () => 5_000_000 + 1000 });
  assert.equal(second.models.length, 4);
  assert.equal(calls, 1, "a second read inside the TTL must not spawn");

  // Another connection is a different catalog: the cache is per connection,
  // never the provider-wide live-model cache HTTP users share.
  const other = await readAgyCliModels({ ...options, connectionId: "conn-2" });
  assert.equal(calls, 2);
  assert.equal(other.models.length, 4);
});

test("an explicit refresh bypasses the cache", async () => {
  clearAgyModelCache();
  let calls = 0;
  const run = async () => {
    calls += 1;
    return REAL_MODELS;
  };
  await readAgyCliModels({
    connectionId: "conn-3",
    binary: "/fake/agy",
    inspect: async () => [],
    run,
    now: () => 1,
  });
  await readAgyCliModels({
    connectionId: "conn-3",
    binary: "/fake/agy",
    inspect: async () => [],
    run,
    now: () => 2,
    forceRefresh: true,
  });
  assert.equal(calls, 2);
});

test("a CLI failure is reported, never a silent empty catalog", async () => {
  clearAgyModelCache();
  const result = await readAgyCliModels({
    connectionId: "conn-4",
    binary: "/fake/agy",
    inspect: async () => [],
    run: async () => {
      throw new Error("agy exited 1: not signed in");
    },
  });
  assert.deepEqual(result.models, []);
  assert.match(result.failure ?? "", /not signed in/);
});

test("dedicated ACP model reads require a registered home", async () => {
  const run = async () => {
    assert.fail("model discovery must not use the host's default CLI sign-in");
  };
  for (const agyHome of [undefined, "../unregistered"]) {
    const result = await readAgyCliModels({
      connectionId: "native-acp",
      provider: "agy-acp",
      providerSpecificData: { agyHome },
      binary: "/fake/agy",
      run,
    });
    assert.deepEqual(result.models, []);
    assert.match(result.failure ?? "", /account home/i);
  }
});

test("the discovery response keeps the CLI's ids and names", () => {
  assert.deepEqual(toDiscoveryModels(parseAgyModelsOutput(REAL_MODELS)), [
    { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
    { id: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
    { id: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
    { id: "gemini-pro-orchestrator-high", name: "Orchestrator (Pro) (High)" },
    { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
  ]);
});

test("ACP discovery advertises only the account's exact offered native models", async () => {
  clearAgyModelCache();
  const options = {
    connectionId: "verified-account",
    binary: "/fake/agy",
    provider: "agy-acp",
    authType: "none",
    providerSpecificData: { agyHome: "acphome01" },
    run: async () => REAL_MODELS,
  };
  const first = await readAgyCliModels({
    ...options,
    inspect: async () => [
      { value: "opaque/native:option", name: "Orchestrator (Pro) (High)" },
      { value: "gemini-pro-orchestrator", name: "Enterprise Orchestrator" },
    ],
  });
  assert.deepEqual(toDiscoveryModels(first.models), [
    {
      id: "opaque/native:option",
      name: "Orchestrator (Pro) (High)",
      nativeOrchestrator: { composition: "provider-defaults", roleCustomization: false },
    },
    {
      id: "gemini-pro-orchestrator",
      name: "Enterprise Orchestrator",
      nativeOrchestrator: {
        composition: "enterprise-fixed",
        roleCustomization: false,
        planner: "Gemini 4 Carbon (High)",
        executor: "Gemini 4 Hydrogen (High)",
      },
    },
  ]);
  const refreshed = await readAgyCliModels({
    ...options,
    forceRefresh: true,
    inspect: async () => [{ value: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }],
  });
  assert.deepEqual(refreshed.models, [{ id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }]);
  const { agyHomeOf } = await import("../../open-sse/services/agyCliPlatform.ts");
  assert.equal(
    isCachedAgyNativeModel(
      options.connectionId,
      "opaque/native:option",
      options.binary,
      agyHomeOf(options),
      agyAccountContext(options.provider, options.authType)
    ),
    true,
    "retired opaque values retain native classification for explicit refusal"
  );
});

test("a failed native catalog inspection exposes ordinary CLI models only", async () => {
  clearAgyModelCache();
  const catalog = await readAgyCliModels({
    connectionId: "fixture-catalog-refused",
    binary: "/fake/agy",
    run: async () => REAL_MODELS,
    inspect: async () => {
      throw new Error("fixture unavailable");
    },
  });
  assert.equal(catalog.nativeUnavailable, true);
  assert.equal(catalog.models.length, 4);
  assert.ok(catalog.models.every((model) => !model.id.includes("orchestrator")));
});

test("account, authentication and executable identity partition the cached catalog", async () => {
  clearAgyModelCache();
  let inspections = 0;
  const options = {
    connectionId: "fixture-reconfigured",
    provider: "agy",
    binary: "/fake/agy",
    authType: "oauth",
    providerSpecificData: { agyHome: "acphome01" },
    run: async () => REAL_MODELS,
    inspect: async () => [{ value: `opaque-${++inspections}`, name: "Orchestrator" }],
  };
  await readAgyCliModels(options);
  await readAgyCliModels(options);
  assert.equal(inspections, 1);
  const changedAuth = await readAgyCliModels({ ...options, authType: "none" });
  assert.equal(changedAuth.models[0]?.id, "opaque-2");
  const changedBinary = await readAgyCliModels({
    ...options,
    authType: "none",
    binary: "/fake/new",
  });
  assert.equal(changedBinary.models[0]?.id, "opaque-3");
  const changedHome = await readAgyCliModels({
    ...options,
    providerSpecificData: { agyHome: "acphome02" },
  });
  assert.equal(changedHome.models[0]?.id, "opaque-4");
});
