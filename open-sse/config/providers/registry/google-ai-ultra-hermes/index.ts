import type { RegistryEntry, RegistryModel } from "../../shared.ts";

type HermesModel = RegistryModel & { defaultThinkingEffort: string };

export const HERMES_INTERACTIONS_URL =
  "https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota";

/**
 * Google AI Ultra — the Hermes desktop client's Google access.
 *
 * Ultra tokens only answer on the Interactions endpoint with bare model ids, so
 * this provider speaks OpenAI in/out through its own executor instead of the
 * gemini `generateContent` surface. Sign-in and refresh live in
 * `src/lib/oauth/providers/googleAiUltra.ts` and
 * `open-sse/services/googleAiUltraAuth.ts`.
 */
export const googleAiUltraProvider: Omit<RegistryEntry, "models"> & { models: HermesModel[] } = {
  id: "google-ai-ultra-hermes",
  alias: "gau",
  format: "openai",
  executor: "google-ai-ultra-hermes",
  baseUrl: HERMES_INTERACTIONS_URL,
  authType: "oauth",
  authHeader: "bearer",
  defaultContextLength: 1048576,
  // The endpoint serves exactly these ids; its `/models` refuses a user token
  // (403 ACCESS_TOKEN_SCOPE_INSUFFICIENT), and Hermes' own client hardcodes the
  // same list. Ids are bare: the caller's `reasoning_effort` picks the
  // thinking level, and the executor falls back to each model's default.
  models: [
    {
      id: "gemini-4-hydrogen",
      name: "Gemini 4 Hydrogen",
      toolCalling: true,
      supportsVision: true,
      supportsReasoning: true,
      defaultThinkingEffort: "high",
      supportedThinkingEfforts: ["low", "medium", "high", "xhigh"],
      supportsXHighEffort: true,
    },
    {
      id: "gemini-4-carbon",
      name: "Gemini 4 Carbon",
      toolCalling: true,
      supportsVision: true,
      supportsReasoning: true,
      defaultThinkingEffort: "medium",
      supportedThinkingEfforts: ["low", "medium", "high"],
    },
    {
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      toolCalling: true,
      supportsVision: true,
      supportsReasoning: true,
      defaultThinkingEffort: "high",
      supportedThinkingEfforts: ["low", "medium", "high", "xhigh"],
      supportsXHighEffort: true,
    },
    {
      id: "gemini-3.5-flash-lite",
      name: "Gemini 3.5 Flash-Lite",
      toolCalling: true,
      supportsVision: true,
      supportsReasoning: true,
      defaultThinkingEffort: "low",
      supportedThinkingEfforts: ["minimal", "low", "medium", "high"],
    },
    {
      id: "gemini-flash-lite-latest",
      name: "Gemini Flash-Lite (Latest)",
      toolCalling: true,
      supportsVision: true,
      supportsReasoning: true,
      defaultThinkingEffort: "low",
      supportedThinkingEfforts: ["minimal", "low", "medium", "high"],
    },
  ],
};

/** The Interactions input carries signed history. Only catalog values belong in diagnostics. */
export function hermesRequestMetadata(value: unknown) {
  if (!value || typeof value !== "object" || !("model" in value)) return {};
  const model = googleAiUltraProvider.models.find((item) => item.id === value.model);
  if (!model) return {};
  const config = "generation_config" in value ? value.generation_config : null;
  const level =
    config && typeof config === "object" && "thinking_level" in config
      ? config.thinking_level
      : undefined;
  return {
    model: model.id,
    ...(typeof level === "string" &&
      model.supportedThinkingEfforts?.includes(level) && {
        generation_config: { thinking_level: level },
      }),
  };
}
