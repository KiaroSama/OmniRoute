import {
  DEFAULT_THINKING_CLAUDE_SIGNATURE,
  DEFAULT_THINKING_GEMINI_SIGNATURE,
} from "../config/defaultThinkingSignature.ts";
import {
  buildGeminiThoughtSignatureKey,
  getGeminiThoughtSignature,
  isValidBasicGeminiThoughtSignature,
  scopeGeminiThoughtSignatureNamespace,
  storeGeminiThoughtSignature,
} from "../services/geminiThoughtSignatureStore.ts";

export const SKIP_SIGNATURE = "skip_thought_signature_validator";
const placeholders = new Set([
  SKIP_SIGNATURE,
  DEFAULT_THINKING_CLAUDE_SIGNATURE,
  DEFAULT_THINKING_GEMINI_SIGNATURE,
]);

function real(value: unknown): value is string {
  return typeof value === "string" && !!value && !placeholders.has(value) && !/[:,\s]/.test(value);
}

function signatureKey(scope: string | undefined, id: unknown) {
  if (!scope || typeof id !== "string" || !id) return null;
  return buildGeminiThoughtSignatureKey(scope, id);
}

export function signatureScope(connectionId: string | undefined, model: string) {
  return connectionId?.trim()
    ? scopeGeminiThoughtSignatureNamespace(connectionId, model)
    : undefined;
}

function callSignature(
  scope: string,
  id: unknown,
  turn: string | undefined,
  signature: string | undefined
) {
  const key = signatureKey(scope, id);
  if (!key || !(turn || signature)) return null;
  const value = signature || turn?.includes(",") ? `gaip1:${turn ?? ""}:${signature ?? ""}` : turn;
  return { key, value };
}

/** Commit only completed provider output. Never associate a request's unsigned history with another turn. */
export function rememberSignatures(
  scope: string | undefined,
  steps: Iterable<Record<string, unknown>>
) {
  if (!scope) return;
  let thoughts: string[] = [];
  let turn: string | undefined;
  for (const step of steps) {
    const signature = real(step.signature) ? step.signature : undefined;
    if ((step.type === "thought" || step.type === "model_output") && signature) {
      thoughts.push(signature);
    } else if (step.type === "function_call") {
      // Parallel calls may share a single preceding thought. A call's own signature is never shared.
      if (thoughts.length) turn = thoughts.join(",");
      const entry = callSignature(scope, step.id, turn, signature);
      if (entry) storeGeminiThoughtSignature(entry.key, entry.value);
      thoughts = [];
    } else if (
      step.type === "user_input" ||
      step.type === "function_result" ||
      step.type === "system_input"
    ) {
      turn = undefined;
      thoughts = [];
    }
  }
}

export function replaySignatures(scope: string | undefined, id: unknown, supplied: unknown) {
  const key = signatureKey(scope, id);
  const saved = key ? getGeminiThoughtSignature(key) : null;
  if (saved?.startsWith("gaip1:")) {
    const [, list, own, extra] = saved.split(":");
    if (extra === undefined && own !== undefined) {
      return { thoughts: list.split(",").filter(real), own: real(own) ? own : undefined };
    }
  }
  // Unknown client metadata can belong to a different provider or account.
  const signature = real(saved)
    ? saved
    : !scope && real(supplied) && isValidBasicGeminiThoughtSignature(supplied)
      ? supplied
      : null;
  return { thoughts: signature ? [signature] : [], own: undefined };
}
