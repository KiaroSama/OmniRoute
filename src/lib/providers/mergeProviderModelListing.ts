import { GPT_6_3_ASTRA } from "@omniroute/open-sse/config/gpt62Models.ts";
/**
 * Pure merge of registry / synced / custom model rows for the provider detail
 * dashboard (and thus Test All targets). Server-confirmed authoritative catalogs
 * exclude retired static/imported rows while preserving operator-owned models.
 */

import { googleAiUltraProvider } from "@omniroute/open-sse/config/providers/registry/google-ai-ultra-hermes/index.ts";
import { appendSyncedEffortVariants } from "@omniroute/open-sse/utils/syncedEffortVariants";
import { ensureCursorAutoCatalogEntry } from "@/lib/providerModels/cursorAutoCatalog";
import { mergeModelsWithCustomPrecedence } from "@/lib/providers/modelMetadataPrecedence";
import {
  isDiscoveryImportedCustomSource,
  providerIsCursor,
  providerUsesCuratedModelsOnly,
  providerUsesExclusiveSyncedListing,
} from "@/lib/providers/modelListingCapability";

export type ProviderListingModel = {
  id: string;
  name?: string;
  source?: string;
  [key: string]: unknown;
};

/** Apply the same membership rule to compatible/passthrough rows, including alias-only rows. */
export function filterUnavailableModelRows<T extends { modelId: string }>(
  rows: T[],
  syncedModels: Array<{ id?: string }>,
  customModels: Array<{ id?: string; source?: string }>,
  authoritative: boolean
): T[] {
  if (!authoritative) return rows;
  const allowed = new Set([
    ...syncedModels.map((model) => model.id),
    ...customModels.filter((model) => model.source !== "imported").map((model) => model.id),
  ]);
  return rows.filter((row) => allowed.has(row.modelId));
}

export type MergeProviderModelListingInput = {
  providerId: string;
  registryModels: Array<{ id: string; name?: string }>;
  syncedModels: Array<{ id: string; name?: string; [key: string]: unknown }>;
  customModels: Array<{ id: string; name?: string; source?: string; [key: string]: unknown }>;
  usesCuratedModelsOnly?: boolean;
  syncedCatalogAuthoritative?: boolean;
};

function normalizeCustomSource(source: unknown): "imported" | "custom" {
  return source === "imported" ? "imported" : "custom";
}

function dedupeById(models: ProviderListingModel[]): ProviderListingModel[] {
  const deduped = new Map<string, ProviderListingModel>();
  for (const m of models) {
    if (m.id && !deduped.has(m.id)) deduped.set(m.id, m);
  }
  return Array.from(deduped.values());
}

function visibleCodexModel(model: ProviderListingModel) {
  return (
    model.id !== GPT_6_3_ASTRA || (model.visibility !== "hide" && model.supportedInApi !== false)
  );
}

function codexVariants(models: ProviderListingModel[]) {
  return appendSyncedEffortVariants(
    models.filter(visibleCodexModel).map((model) => ({ ...model, owned_by: "codex" }))
  );
}

function visibleLiveAstra(model?: ProviderListingModel) {
  return model?.discoverySource === "live" && visibleCodexModel(model);
}

export function customModelsForDisplay<T extends { id?: string; source?: string }>(
  providerId: string,
  rows: T[],
  syncedIds: readonly string[]
): T[] {
  if (providerId !== googleAiUltraProvider.id) return rows;
  const standard = new Set([...googleAiUltraProvider.models.map(({ id }) => id), ...syncedIds]);
  return rows.filter(
    (row) => row.id && !standard.has(row.id) && !isDiscoveryImportedCustomSource(row.source)
  );
}

function mergeHermesCatalog(input: MergeProviderModelListingInput): ProviderListingModel[] {
  // Hermes discovery is the registry. A stale synced list must not hide a catalog model.
  const synced = new Map(input.syncedModels.map((model) => [model.id, model]));
  const overlays = new Map(input.customModels.map((model) => [model.id, model]));
  const catalog = input.registryModels.length ? input.registryModels : googleAiUltraProvider.models;
  return catalog.map((model) => {
    const override = overlays.get(model.id);
    return {
      ...model,
      ...synced.get(model.id),
      ...override,
      name: override?.name && override.name !== model.id ? override.name : model.name || model.id,
      source: "system",
    };
  });
}

export function mergeProviderModelListing(
  input: MergeProviderModelListingInput
): ProviderListingModel[] {
  if (input.providerId === googleAiUltraProvider.id) return mergeHermesCatalog(input);
  const curated =
    input.usesCuratedModelsOnly === true || providerUsesCuratedModelsOnly(input.providerId);
  const synced = curated ? [] : input.syncedModels.filter((m) => m?.id);
  // Curated only means "no upstream discovery endpoint" — the registry catalog is the
  // whole lineup and there is nothing to sync. It does NOT mean the operator may not add
  // ids by hand, so operator rows are kept for every provider (#18018); only rows a
  // discovery sync imported are dropped on a curated provider (#8451).
  const custom = input.customModels.filter(
    (m) => m?.id && !(curated && isDiscoveryImportedCustomSource(m.source))
  );

  const exclusive =
    !curated &&
    (input.syncedCatalogAuthoritative ??
      (providerUsesExclusiveSyncedListing(input.providerId) && synced.length > 0));

  if (exclusive) {
    const cursor = providerIsCursor(input.providerId);
    const registryById = new Map(input.registryModels.map((model) => [model.id, model]));
    const liveModels = synced.map((model) => ({
      ...(registryById.get(model.id) || {}),
      ...model,
      id: model.id,
      name: model.name || model.id,
      owned_by: cursor ? "cursor" : input.providerId,
      source: "imported",
    }));
    const withAuto =
      cursor && liveModels.length > 0 ? ensureCursorAutoCatalogEntry(liveModels) : liveModels;
    const liveIds = new Set(withAuto.map((model) => model.id));
    const normalizedCustom = custom
      .filter((model) => model.source !== "imported" || liveIds.has(model.id))
      .map((model) => ({
        ...model,
        id: model.id,
        name: model.name || model.id,
        source: normalizeCustomSource(model.source),
      }));
    const exclusiveMerged = dedupeById(mergeModelsWithCustomPrecedence(withAuto, normalizedCustom));
    // Codex is exclusive since #15132, but the tier variants #13224 derives from the
    // account's own discovered reasoning levels are live data, not static aliases:
    // keep them, as /v1/models does.
    return input.providerId === "codex" ? codexVariants(exclusiveMerged) : exclusiveMerged;
  }

  const syncedById = new Map(synced.map((model) => [model.id, model]));
  const builtInModels = input.registryModels
    .filter(
      (model) =>
        input.providerId !== "codex" ||
        model.id !== GPT_6_3_ASTRA ||
        visibleLiveAstra(syncedById.get(model.id))
    )
    .map((model) => ({
      ...model,
      ...(input.providerId === "codex" ? syncedById.get(model.id) : {}),
      source: "system",
    }));
  const registryIds = new Set(builtInModels.map((model) => model.id));
  const syncedExtras = synced
    .filter((model) => model.id && !registryIds.has(model.id))
    .map((model) => ({
      ...model,
      id: model.id,
      name: model.name || model.id,
      source: "imported",
    }));
  const normalizedCustom = custom.map((model) => ({
    ...model,
    id: model.id,
    name: model.name || model.id,
    source: normalizeCustomSource(model.source),
  }));

  const merged = dedupeById(
    mergeModelsWithCustomPrecedence([...builtInModels, ...syncedExtras], normalizedCustom)
  );
  return input.providerId === "codex" ? codexVariants(merged) : merged;
}
