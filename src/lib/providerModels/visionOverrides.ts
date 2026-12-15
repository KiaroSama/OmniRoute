import { getModelCompatOverrides, mergeModelCompatOverride } from "@/lib/db/models";

export function resetCompatVisionOverrides(provider: string, modelIds: readonly string[]): boolean {
  let removed = false;
  for (const { id, supportsVision } of getModelCompatOverrides(provider)) {
    if (typeof supportsVision !== "boolean" || !modelIds.includes(id)) continue;
    mergeModelCompatOverride(provider, id, { supportsVision: null });
    removed = true;
  }
  return removed;
}

export function persistManualVision(
  provider: string,
  modelId: string,
  model: { source?: unknown; supportsVision?: unknown },
  source: unknown,
  supportsVision: unknown
): void {
  // Adding an existing ID returns the stored row without changing its metadata.
  if (source && source !== "manual") return;
  if (model.source !== "manual" || model.supportsVision !== supportsVision) return;
  if (typeof supportsVision === "boolean")
    mergeModelCompatOverride(provider, modelId, { supportsVision });
}

/** Clearing the operator override must not expose an older manual compat value. */
export function clearLegacyVisionOverride(
  provider: string,
  modelId: string,
  updates: Record<string, unknown>
): void {
  if (updates.supportsVision !== null) return;
  mergeModelCompatOverride(provider, modelId, { supportsVision: null });
}
