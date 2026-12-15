import { invalidate } from "./batchStatusCache";
import type { ManagedCliRuntimeItem } from "./managedCliRuntimes";

export interface ManagedCliUpdateEffects {
  runtimeCacheInvalidated: boolean;
  clientVersionRefreshed: boolean;
}

/** A local executable update does not change the version advertised to providers. */
export function applyManagedCliUpdateEffects(item: ManagedCliRuntimeItem): ManagedCliUpdateEffects {
  invalidate(item.id);
  return { runtimeCacheInvalidated: true, clientVersionRefreshed: false };
}
