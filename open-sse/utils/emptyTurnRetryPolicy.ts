/**
 * True when the request's latest turn carries submitted tool results — i.e.
 * this turn is a post-tool continuation, the case where a degenerate empty
 * upstream turn silently breaks an agentic loop (#13600). Only tool results
 * AFTER the most recent assistant turn count: an earlier, already-answered tool
 * exchange in the history must not arm the retry (and its buffering) on every
 * later follow-up. Messages appended after the tool results (a user or system
 * note) keep the turn a continuation. The client body is the reliable signal:
 * it holds the results the client submitted even when a translation step
 * mangled them upstream. Format-agnostic markers: OpenAI `role:"tool"`/
 * `"function"` messages, Claude `tool_result` content blocks, Responses
 * `function_call_output` input items, Gemini `functionResponse` parts.
 */
export function requestFollowsToolCalls(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const messages = (body as { messages?: unknown }).messages;
  if (Array.isArray(messages)) {
    return hasToolResultAfterLatestAssistant(messages, isChatAssistantTurn, isChatToolResult);
  }
  const input = (body as { input?: unknown }).input;
  if (Array.isArray(input)) {
    return hasToolResultAfterLatestAssistant(
      input,
      isResponsesAssistantItem,
      (item) => readField(item, "type") === "function_call_output"
    );
  }
  const contents = (body as { contents?: unknown }).contents;
  if (Array.isArray(contents)) {
    return hasToolResultAfterLatestAssistant(
      contents,
      (entry) => readField(entry, "role") === "model",
      isGeminiFunctionResponse
    );
  }
  return false;
}

function readField(value: unknown, key: string): unknown {
  return value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}

/** Walk back from the newest entry: a tool result before any assistant turn wins. */
function hasToolResultAfterLatestAssistant(
  entries: unknown[],
  isAssistantTurn: (entry: unknown) => boolean,
  isToolResult: (entry: unknown) => boolean
): boolean {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (isToolResult(entry)) return true;
    if (isAssistantTurn(entry)) return false;
  }
  return false;
}

function isChatAssistantTurn(message: unknown): boolean {
  return readField(message, "role") === "assistant";
}

function isChatToolResult(message: unknown): boolean {
  const role = readField(message, "role");
  if (role === "tool" || role === "function") return true;
  const content = readField(message, "content");
  return (
    Array.isArray(content) && content.some((part) => readField(part, "type") === "tool_result")
  );
}

function isResponsesAssistantItem(item: unknown): boolean {
  return readField(item, "role") === "assistant" || readField(item, "type") === "function_call";
}

function isGeminiFunctionResponse(entry: unknown): boolean {
  const parts = readField(entry, "parts");
  return Array.isArray(parts) && parts.some((part) => readField(part, "functionResponse") != null);
}

type RetryCredentialSelector = (
  provider: string,
  excludeConnectionId: string | null,
  allowedConnections: string[] | null,
  requestedModel: string | null,
  options: {
    sessionKey?: string | null;
    excludeConnectionIds?: string[] | null;
    preferredConnectionIds: string[] | null;
  }
) => Promise<unknown>;

export type RetryRouting = {
  leased: boolean;
  forcedConnectionId: string | null;
  apiKey: {
    id?: string;
    allowedConnections?: unknown;
    allowedQuotas?: unknown;
    preferredConnections?: unknown;
  } | null;
  allowedConnections?: string[] | null;
  excludedConnectionIds?: string[] | null;
  comboName?: string | null;
  sessionKey?: string | null;
};

export function usesAccountRetryRoute(provider: string): boolean {
  return provider === "google-ai-ultra-hermes" || provider === "agy-acp";
}

function nonEmptyIds(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const ids = value.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
  return ids.length > 0 ? ids : null;
}

export async function pickEmptyTurnRetryCredentials(
  select: RetryCredentialSelector,
  input: RetryRouting & {
    provider: string;
    model: string | null;
    current: Record<string, unknown>;
  }
): Promise<Record<string, unknown> | null> {
  const keyIds = nonEmptyIds(input.apiKey?.allowedConnections);
  const scope = input.allowedConnections;
  const allowed = scope && keyIds ? scope.filter((id) => keyIds.includes(id)) : (scope ?? keyIds);
  // An explicit empty intersection would mean unrestricted selection to getProviderCredentials.
  if (allowed?.length === 0) return null;
  const eligible = (id: unknown) =>
    typeof id === "string" &&
    id.trim().length > 0 &&
    (!allowed || allowed.includes(id)) &&
    !input.excludedConnectionIds?.includes(id);
  const currentId =
    typeof input.current.connectionId === "string" ? input.current.connectionId : null;
  if (input.forcedConnectionId && input.forcedConnectionId !== currentId) return null;
  if (input.leased || input.forcedConnectionId || nonEmptyIds(input.apiKey?.allowedQuotas)) {
    return eligible(currentId) ? input.current : null;
  }
  const options = {
    sessionKey: input.sessionKey,
    excludeConnectionIds: input.excludedConnectionIds,
    preferredConnectionIds: nonEmptyIds(input.apiKey?.preferredConnections),
  };
  const pick = async (exclude: string | null) => {
    const result = await select(input.provider, exclude, allowed, input.model, options).catch(
      () => null
    );
    if (!result || typeof result !== "object" || Array.isArray(result)) return null;
    const credentials = result as Record<string, unknown>;
    return eligible(credentials.connectionId) ? credentials : null;
  };
  // A single eligible account can replay itself. Hard exclusions still apply on this second pick.
  return (await pick(currentId)) ?? (currentId ? pick(null) : null);
}

export function swapCredentialsInPlace(
  target: Record<string, unknown>,
  next: Record<string, unknown>
): () => void {
  if (next === target) return () => undefined;
  const previous = { ...target };
  const replace = (values: Record<string, unknown>) => {
    for (const key of Object.keys(target)) {
      if (!Object.hasOwn(values, key)) delete target[key];
    }
    Object.assign(target, values);
  };
  replace(next);
  return () => replace(previous);
}
