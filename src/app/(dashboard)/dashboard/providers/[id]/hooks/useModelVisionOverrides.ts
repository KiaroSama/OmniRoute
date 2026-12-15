"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNotificationStore } from "@/store/notificationStore";
import { formatProviderModelsErrorResponse, providerText } from "../providerPageHelpers";

function parseVisionOverrides(body: unknown): Record<string, boolean> {
  const values: Record<string, boolean> = Object.create(null);
  if (!body || typeof body !== "object") return values;
  const data = body as Record<string, unknown>;
  // Custom model values override legacy compatibility values, matching runtime policy.
  for (const rows of [data.modelCompatOverrides, data.models]) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (typeof row?.id === "string" && typeof row.supportsVision === "boolean") {
        values[row.id] = row.supportsVision;
      }
    }
  }
  return values;
}

async function readVisionOverrides(provider: string): Promise<Record<string, boolean> | null> {
  try {
    const response = await fetch(`/api/provider-models?provider=${encodeURIComponent(provider)}`, {
      cache: "no-store",
    });
    if (!response.ok) return null;
    return parseVisionOverrides(await response.json());
  } catch {
    return null;
  }
}

type OverrideState = {
  provider: string;
  values: Record<string, boolean>;
  // GETs have no version. Protect edited IDs for this mount, or the whole catalog after Clear All.
  localIds: ReadonlySet<string> | null;
};

function initialVisionState(provider: string): OverrideState {
  return { provider, values: Object.create(null), localIds: new Set() };
}

type VisionChange = { modelId: string; value: boolean | null };
const listeners = new Set<(provider: string, change: VisionChange | null) => void>();

// A successful edit in a sibling panel supersedes older reads. Null means Clear All.
export function notifyVisionChange(provider: string, change: VisionChange | null) {
  for (const listener of listeners) listener(provider, change);
}

function applyVisionOverride(values: Record<string, boolean>, { modelId, value }: VisionChange) {
  if (value === null) delete values[modelId];
  else values[modelId] = value;
}

function mergeVisionRead(current: OverrideState, provider: string, read: Record<string, boolean>) {
  if (current.provider !== provider || current.localIds === null) return current;
  const values: Record<string, boolean> = Object.assign(Object.create(null), read);
  for (const modelId of current.localIds) {
    applyVisionOverride(values, { modelId, value: current.values[modelId] ?? null });
  }
  return { ...current, values };
}

function useVisionValues(provider: string) {
  const [state, setState] = useState(() => initialVisionState(provider));
  if (state.provider !== provider) setState(initialVisionState(provider));
  const pendingRead = useRef<symbol | null>(null);
  const refresh = useCallback(async () => {
    const request = Symbol();
    pendingRead.current = request;
    const values = await readVisionOverrides(provider);
    if (pendingRead.current !== request) return;
    pendingRead.current = null;
    if (values) setState((current) => mergeVisionRead(current, provider, values));
  }, [provider]);
  useEffect(() => {
    const onChange = (changedProvider: string, change: VisionChange | null) => {
      if (changedProvider !== provider) return;
      if (!change) pendingRead.current = null;
      setState((current) => {
        if (current.provider !== provider) return current;
        if (!change) return { provider, values: Object.create(null), localIds: null };
        const values: Record<string, boolean> = Object.assign(Object.create(null), current.values);
        applyVisionOverride(values, change);
        const localIds = current.localIds && new Set(current.localIds).add(change.modelId);
        return { provider, values, localIds };
      });
    };
    listeners.add(onChange);
    const load = async () => {
      await refresh();
    };
    void load();
    return () => {
      pendingRead.current = null;
      listeners.delete(onChange);
    };
  }, [provider, refresh]);
  return { overrides: state.provider === provider ? state.values : {}, refresh };
}

export function useModelVisionOverrides(
  provider: string,
  t: (key: string, values?: Record<string, unknown>) => string,
  onModelsChanged?: () => void
) {
  const { overrides, refresh } = useVisionValues(provider);
  const [saving, setSaving] = useState<{ scope: { provider: string }; modelId: string } | null>(
    null
  );
  const providerScope = useMemo(() => ({ provider }), [provider]);
  const scopeRef = useRef(providerScope);
  const pendingScopeRef = useRef<{ provider: string } | null>(null);
  const notify = useNotificationStore();
  useEffect(() => {
    scopeRef.current = providerScope;
    return () => {
      scopeRef.current = { provider: "" };
    };
  }, [providerScope]);
  const save = useCallback(
    async (modelId: string, value: boolean | null): Promise<boolean> => {
      const scope = scopeRef.current;
      // One write per provider scope prevents stale overlapping refreshes from winning.
      if (pendingScopeRef.current === scope) return false;
      pendingScopeRef.current = scope;
      const isCurrent = () => scopeRef.current === scope && scope.provider === provider;
      const request = { scope, modelId };
      setSaving(request);
      try {
        const response = await fetch("/api/provider-models", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ provider, modelId, supportsVision: value }),
        });
        if (!isCurrent()) return false;
        if (!response.ok) throw new Error(await formatProviderModelsErrorResponse(response));
        notifyVisionChange(provider, { modelId, value });
        await refresh();
        if (!isCurrent()) return false;
        notify.success(
          providerText(t, "savedModelEndpointSettings", "Saved model endpoint settings")
        );
        onModelsChanged?.();
        return true;
      } catch (error) {
        if (!isCurrent()) return false;
        notify.error(
          error instanceof Error && error.message
            ? error.message
            : providerText(
                t,
                "failedSaveModelEndpointSettings",
                "Failed to save model endpoint settings"
              )
        );
        return false;
      } finally {
        if (isCurrent()) {
          pendingScopeRef.current = null;
          setSaving((current) => (current === request ? null : current));
        }
      }
    },
    [provider, notify, t, onModelsChanged, refresh]
  );
  return {
    overrides,
    savingModelId: saving?.scope === providerScope ? saving.modelId : null,
    save,
  };
}
