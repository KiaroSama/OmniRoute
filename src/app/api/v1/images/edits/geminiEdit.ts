import type { ImageProviderConfig } from "@omniroute/open-sse/config/imageRegistry.ts";
import { handleImageGeneration } from "@omniroute/open-sse/handlers/imageGeneration.ts";
import { GEMINI_IMAGE_MAX_REFERENCES } from "@omniroute/open-sse/handlers/imageGeneration/providers/geminiInline.ts";
import type { ImageComboDispatchResult } from "@omniroute/open-sse/services/imageCombo.ts";
import {
  isAccountProxyLevel,
  runWithDirectFetchContext,
  runWithProxyContext,
} from "@omniroute/open-sse/utils/proxyFetch.ts";
import { hasBlockingProxyAssignment } from "@/lib/db/proxies";
import { resolveProxyForConnection } from "@/lib/db/settings";
import {
  runImageRequestWithAccounting,
  type ImageRequestAccounting,
} from "@/lib/usage/imageRequestAccounting";
import { executeImageWithCredentialFallback } from "@/sse/services/imageCredentialRetry";
import * as log from "@/sse/utils/logger";
import type { EditInput } from "./editInput.ts";

type GeminiEditInput = Omit<EditInput, "model">;

export function isGeminiEdit(
  config: ImageProviderConfig | null
): config is ImageProviderConfig & { id: "antigravity"; format: "gemini-image" } {
  return config?.id === "antigravity" && config.format === "gemini-image";
}

export function geminiEditError(input: GeminiEditInput): string | null {
  if (input.hasMask) return "Antigravity image edits do not support masks";
  if (input.imageInputCount > GEMINI_IMAGE_MAX_REFERENCES) {
    return `Antigravity image edit supports at most ${GEMINI_IMAGE_MAX_REFERENCES} reference images`;
  }
  return null;
}

export function runGeminiEdit(
  resolvedModel: string,
  input: GeminiEditInput,
  signal: AbortSignal,
  allowedConnections: string[] | null,
  accounting: ImageRequestAccounting,
  comboName?: string
) {
  const { provider, apiKeyInfo } = accounting;
  const body = {
    model: resolvedModel,
    prompt: input.prompt,
    size: input.size ?? undefined,
    response_format: input.responseFormat ?? undefined,
    n: 1,
    referenceImages: input.images,
  };
  const cancelled = {
    success: false,
    status: 499,
    error: "Image request cancelled",
    retryable: false,
  };

  async function attempt(credentials: {
    connectionId?: string;
  }): Promise<ImageComboDispatchResult> {
    if (signal.aborted) return cancelled;
    const dispatch = () => handleImageGeneration({ body, credentials, log, signal, isEdit: true });
    const connectionId = credentials?.connectionId;
    if (!connectionId) return dispatch();
    const unavailable = {
      success: false,
      status: 503,
      error: "Image edit proxy error",
      retryable: false,
    };
    try {
      const route = await resolveProxyForConnection(
        connectionId,
        apiKeyInfo?.id ?? undefined,
        provider
      );
      if ("directBy" in route && route.directBy) return await runWithDirectFetchContext(dispatch);
      if (!route.proxy && hasBlockingProxyAssignment(connectionId, provider, comboName)) {
        return unavailable;
      }
      // A probe must not discard an in-flight paid edit and trigger a second dispatch.
      return await runWithProxyContext(route.proxy, dispatch, {
        noFastFail: true,
        accountPinned: isAccountProxyLevel(route.level),
      });
    } catch {
      return unavailable;
    }
  }

  return executeImageWithCredentialFallback({
    provider,
    requestedModel: resolvedModel,
    credentials: accounting.credentials,
    allowedConnections,
    execute: (credentials) =>
      runImageRequestWithAccounting({ ...accounting, credentials }, async () => {
        const result = await attempt(credentials);
        return signal.aborted ? cancelled : result;
      }),
  });
}
