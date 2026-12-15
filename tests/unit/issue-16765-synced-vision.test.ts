import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-vision-16765-"));
process.env.DATA_DIR = dataDir;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";
const core = await import("../../src/lib/db/core.ts");
const models = await import("../../src/lib/db/models.ts");
const route = await import("../../src/app/api/provider-models/route.ts");
const { getResolvedModelCapabilities } = await import("../../src/lib/modelCapabilities.ts");
const { importManagedModels } = await import("../../src/lib/providerModels/managedModelImport.ts");
const { createProviderConnection, createProviderNode } =
  await import("../../src/lib/db/providers.ts");
const provider = "openai-compatible-chat-16765";
const modelId = "ali/text-only-fixture-16765";
const input = { provider, model: modelId };
const put = (supportsVision: boolean | null, providerId = provider, id = modelId) =>
  route.PUT(
    new Request("http://localhost/api/provider-models", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: providerId, modelId: id, supportsVision }),
    })
  );

async function resetOverride(providerId: string, id: string, removed: boolean): Promise<void> {
  const query = new URLSearchParams({ provider: providerId, model: id, resetOverride: "true" });
  const response = await route.DELETE(
    new Request(`http://localhost/api/provider-models?${query}`, { method: "DELETE" })
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.resetOverride, true);
  assert.equal(body.removed, removed);
}

test.beforeEach(() => {
  core.resetDbInstance();
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
});
test.after(() => {
  core.resetDbInstance();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("ACP keeps manual vision choices after adoption until PUT or DELETE resets them", async () => {
  const providerId = "agy-acp";
  const agyHome = "aaaaaaaaaaaaaaaa";
  const connection = await createProviderConnection({
    provider: providerId,
    name: "Legacy vision",
    authType: "none",
    isActive: true,
    providerSpecificData: { agyHome, agyStorage: "file" },
  });
  const enabled = "gemini-4-carbon-high";
  const disabled = "gemini-4-neon-high";
  const changed = "gemini-4-hydrogen-high";
  const endpoint = "gemini-4-carbon-medium";
  const imported = "gemini-4-neon-medium";
  const cleared = "gemini-4-hydrogen-medium";
  const rows = [
    { id: enabled, source: "manual", supportsVision: true },
    {
      id: disabled,
      source: "manual",
      supportsVision: false,
      endpointCapabilitySource: "operator",
    },
    { id: changed, source: "manual", supportsVision: true },
    { id: endpoint, source: "imported", supportsVision: true },
    { id: imported, source: "imported", supportsVision: false },
    { id: cleared, source: "manual", supportsVision: false },
  ];
  await models.replaceCustomModels(providerId, rows);
  await models.updateCustomModel(providerId, endpoint, { supportedEndpoints: ["responses"] });
  models.mergeModelCompatOverride(providerId, changed, { supportsVision: false });
  const sync = (expectedAgyHome = agyHome) =>
    importManagedModels({
      providerId,
      connectionId: String(connection.id),
      expectedAgyHome,
      mode: "sync",
      fetchedModels: rows.map(({ id }) => ({ id, offeredByAccount: true, supportsVision: true })),
    });
  await assert.rejects(sync("bbbbbbbbbbbbbbbb"), { status: 409 });
  assert.deepEqual(models.getModelCompatOverrides(providerId), [
    { id: changed, supportsVision: false },
  ]);
  for (let pass = 0; pass < 2; pass++) {
    if (pass === 1) assert.equal((await put(null, providerId, cleared)).status, 200);
    await sync();
    core.resetDbInstance();
    const saved = models.getModelCompatOverrides(providerId);
    const vision = (id: string) => saved.find((row) => row.id === id)?.supportsVision;
    assert.equal(vision(enabled), true);
    assert.equal(vision(disabled), false);
    assert.equal(vision(changed), false);
    assert.equal(vision(endpoint), undefined);
    assert.equal(vision(imported), undefined);
    assert.equal(vision(cleared), pass === 0 ? false : undefined);
    for (const model of [disabled, changed]) {
      const resolved = getResolvedModelCapabilities({ provider: providerId, model });
      assert.equal(resolved.supportsVision, false);
    }
  }
  assert.equal(models.getCustomModelVisionOverride(providerId, disabled), null);
  const reset = getResolvedModelCapabilities({ provider: providerId, model: cleared });
  assert.equal(reset.supportsVision, true);

  const custom = await models.getCustomModels(providerId);
  assert.ok(Array.isArray(custom));
  assert.ok(!custom.some(({ id }) => id === disabled || id === enabled));
  models.mergeModelCompatOverride(providerId, disabled, { normalizeToolCallId: true });
  for (const id of [disabled, enabled]) {
    await resetOverride(providerId, id, true);
    core.resetDbInstance();
    const saved = models.getModelCompatOverrides(providerId);
    assert.equal(saved.find((row) => row.id === id)?.supportsVision, undefined);
    assert.equal(saved.find((row) => row.id === disabled)?.normalizeToolCallId, true);
    assert.equal(saved.find((row) => row.id === changed)?.supportsVision, false);
    const catalog = await models.getSyncedAvailableModels(providerId);
    assert.equal(catalog.find((row) => row.id === id)?.supportsVision, true);
    const resolved = getResolvedModelCapabilities({ provider: providerId, model: id });
    assert.equal(resolved.supportsVision, true);
    await resetOverride(providerId, id, false);
  }
});

test("DELETE reset clears both stored vision IDs without deleting the synced alias", async () => {
  await createProviderNode({
    id: provider,
    type: "openai-compatible",
    name: "Node",
    prefix: "node",
  });
  const prefixed = `node/${modelId}`;
  await models.replaceSyncedAvailableModelsForConnection(provider, "synced", [
    { id: modelId, name: "Synced model" },
  ]);
  await models.setModelAlias("keep", `${provider}/${modelId}`);
  models.mergeModelCompatOverride(provider, prefixed, { supportsVision: true });
  models.mergeModelCompatOverride(provider, modelId, { supportsVision: false });

  await resetOverride(provider, prefixed, true);
  await resetOverride(provider, prefixed, false);
  core.resetDbInstance();
  assert.deepEqual(models.getModelCompatOverrides(provider), []);
  assert.equal((await models.getModelAliases()).keep, `${provider}/${modelId}`);
  assert.equal((await models.getSyncedAvailableModels(provider))[0]?.id, modelId);
});

for (const providerId of ["agy-acp", "google-ai-ultra-hermes"]) {
  test(`${providerId} saves built-in vision settings before import`, async () => {
    const id = providerId === "agy-acp" ? "gemini-4-hydrogen-high" : "gemini-4-hydrogen";
    const target = { provider: providerId, model: id };
    const automatic = getResolvedModelCapabilities(target).supportsVision;
    for (const value of [true, false, null]) {
      assert.equal((await put(value, providerId, id)).status, 200);
      core.resetDbInstance();
      const response = await route.GET(
        new Request(`http://localhost/api/provider-models?provider=${providerId}`)
      );
      assert.equal(response.status, 200);
      const { models: custom, modelCompatOverrides } = await response.json();
      const matches = (row: { id: string }) => row.id === id;
      const saved = modelCompatOverrides.find(matches)?.supportsVision;
      assert.equal(saved, value ?? undefined);
      assert.equal(custom.find(matches)?.supportsVision ?? saved, value ?? undefined);
      assert.equal(getResolvedModelCapabilities(target).supportsVision, value ?? automatic);
    }
  });

  test(`${providerId} preserves a vision choice through repeated sync and a database reopen`, async () => {
    const connection = await createProviderConnection({
      provider: providerId,
      name: "Vision fixture",
      isActive: true,
      ...(providerId === "agy-acp"
        ? {
            authType: "none",
            providerSpecificData: { agyHome: "aaaaaaaaaaaaaaaa", agyStorage: "file" },
          }
        : { authType: "oauth" }),
    });
    const id = "gemini-4-hydrogen";
    const target = { provider: providerId, model: id };
    const url = "http://localhost/api/provider-models";
    for (const [i, value] of [false, true, false, null].entries()) {
      const method = i === 0 ? "POST" : "PUT";
      const saved = await route[method](
        new Request(url, {
          method,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ provider: providerId, modelId: id, supportsVision: value }),
        })
      );
      assert.equal(saved.status, 200);
      for (let pass = 0; pass < 2; pass++) {
        await importManagedModels({
          providerId,
          connectionId: String(connection.id),
          mode: "sync",
          fetchedModels: [{ id, name: "Hydrogen", offeredByAccount: true, supportsVision: true }],
        });
      }
      core.resetDbInstance();
      const catalog = await models.getSyncedAvailableModels(providerId);
      assert.equal(catalog.find((row) => row.id === id)?.supportsVision, true);
      const response = await route.GET(new Request(`${url}?provider=${providerId}`));
      assert.equal(response.status, 200);
      const { modelCompatOverrides } = await response.json();
      const override = modelCompatOverrides.find((row: { id: string }) => row.id === id);
      assert.equal(override?.supportsVision, value ?? undefined);
      assert.equal(getResolvedModelCapabilities(target).supportsVision, value ?? true);
    }
  });
}

for (const legacy of [true, false]) {
  test(`clearing the manual vision override also clears legacy ${legacy}, preserving other flags`, async () => {
    const original = getResolvedModelCapabilities(input).supportsVision;
    models.mergeModelCompatOverride(provider, modelId, {
      supportsVision: legacy,
      normalizeToolCallId: true,
    });
    assert.equal(getResolvedModelCapabilities(input).supportsVision, legacy);
    assert.equal((await put(true)).status, 200);
    assert.equal(getResolvedModelCapabilities(input).supportsVision, true);
    assert.equal((await put(null)).status, 200);
    const compat = models.getModelCompatOverrides(provider).find((row) => row.id === modelId);
    assert.equal(compat?.supportsVision, undefined);
    assert.equal(compat?.normalizeToolCallId, true);
    assert.equal(getResolvedModelCapabilities(input).supportsVision, original);
  });
}

test("PUT resets a nested model ID to its synced vision setting after a database reopen", async () => {
  await models.replaceSyncedAvailableModelsForConnection(provider, "synced", [
    { id: modelId, name: "Synced model", supportsVision: true },
  ]);
  assert.equal(getResolvedModelCapabilities(input).supportsVision, true);

  for (const value of [false, true, false, null]) {
    assert.equal((await put(value)).status, 200);
    assert.equal(getResolvedModelCapabilities(input).supportsVision, value ?? true);
    core.resetDbInstance();
    const rows = await models.getCustomModels(provider);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, modelId);
    assert.equal(rows[0].supportsVision, value ?? undefined);
    const compat = models.getModelCompatOverrides(provider).find((row) => row.id === modelId);
    assert.equal(compat?.supportsVision, value ?? undefined);
    const catalog = await models.getSyncedAvailableModels(provider);
    assert.equal(catalog.find((row) => row.id === modelId)?.supportsVision, true);
    assert.equal(getResolvedModelCapabilities(input).supportsVision, value ?? true);
  }
});
