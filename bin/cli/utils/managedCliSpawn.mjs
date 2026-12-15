import path from "node:path";
import { resolveDataDir } from "../data-dir.mjs";
import {
  getManagedCliDefinition,
  hasManagedCliOverride,
  readManagedCliInstallation,
} from "../../../src/shared/services/managedCliRuntimeCore.mjs";
import { buildManagedCliInvocation } from "../../../src/shared/services/managedCliInvocation.mjs";

/**
 * Prefer an explicit binary even when it is missing; never silently switch tools.
 * @returns {{ command: string, shell: true|undefined, argsPrefix?: string[] } | null}
 */
export function resolvePreferredCliSpawn(toolId, platform = process.platform, env = process.env) {
  const definition = getManagedCliDefinition(toolId);
  if (!definition) return null;
  const command = env[definition.envBinKey]?.trim();
  if (!command) return resolveManagedCliSpawn(toolId, platform, env);
  const paths = platform === "win32" ? path.win32 : path.posix;
  const shim = platform === "win32" && /\.(?:cmd|bat)$/i.test(command);
  if (
    (!paths.isAbsolute(command) && !/^[A-Za-z0-9_+@.-]+$/.test(command)) ||
    command.includes("\0") ||
    /[\r\n\t]/.test(command) ||
    (shim && /["%&|<>^!()]/.test(command))
  ) {
    throw new Error(`Invalid executable path in ${definition.envBinKey}`);
  }
  return { command, shell: shim || undefined };
}

/** Resolve only OmniRoute-owned installations; explicit operator choices win. */
export function resolveManagedCliSpawn(toolId, platform = process.platform, env = process.env) {
  const definition = getManagedCliDefinition(toolId);
  if (!definition || hasManagedCliOverride(definition, env)) return null;
  const installation = readManagedCliInstallation(
    toolId,
    path.resolve(env.DATA_DIR?.trim() || resolveDataDir(), "cli-runtimes"),
    platform
  );
  if (!installation) return null;
  try {
    return {
      ...buildManagedCliInvocation(installation, definition, { platform }),
      shell: undefined,
    };
  } catch {
    // A corrupt or unsupported managed entry must not suppress external discovery.
    return null;
  }
}
