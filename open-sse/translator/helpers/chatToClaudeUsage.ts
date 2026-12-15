import { mergeCacheCreationFields, readCacheWriteUsage } from "../../utils/cacheWriteUsage.ts";
import { isTopLevelCacheWriteOnly } from "../../utils/pickCacheCreationTokens.ts";
import type { UsageLike } from "../../utils/usageTracking.ts";
import { readChatCacheReadCounter } from "./chatCacheRead.ts";

// First numeric value among `candidates`, else 0. Used to read usage fields
// that upstreams report under either Chat Completions or Responses naming.
function firstNumber(...candidates: unknown[]): number {
  for (const value of candidates) {
    if (typeof value === "number") return value;
  }
  return 0;
}

// Normalize an upstream usage block to prompt/output/cache counters, accepting
// both OpenAI chat-completions naming (prompt_tokens / completion_tokens /
// prompt_tokens_details) and Responses naming (input_tokens / output_tokens /
// input_tokens_details): several OpenAI-compatible upstreams report the latter,
// and the rest of the pipeline (stream.ts usage aggregation, usageTracking.ts,
// openai-responses.ts) already reads both.
function readUsageCounters(usage: UsageLike) {
  const promptDetails = usage.prompt_tokens_details;
  const inputDetails = usage.input_tokens_details;
  return {
    promptTokens: firstNumber(usage.prompt_tokens, usage.input_tokens),
    outputTokens: firstNumber(usage.completion_tokens, usage.output_tokens),
    reportedCacheReadTokens: readChatCacheReadCounter(usage),
    reportedCacheCreation: isTopLevelCacheWriteOnly(usage)
      ? null
      : readCacheWriteUsage(usage).total,
    writeInPrompt:
      (promptDetails?.cache_creation_in_prompt ?? inputDetails?.cache_creation_in_prompt) !== false,
    reasoningTokens: firstNumber(
      usage.completion_tokens_details?.reasoning_tokens ??
        usage.output_tokens_details?.reasoning_tokens ??
        usage.reasoning_tokens
    ),
  };
}

export function projectChatToClaudeUsage(usage: UsageLike, previous?: UsageLike): UsageLike {
  const {
    promptTokens,
    outputTokens,
    reportedCacheReadTokens,
    reportedCacheCreation,
    writeInPrompt,
    reasoningTokens,
  } = readUsageCounters(usage);

  const cacheReadTokens = Math.max(0, Math.min(promptTokens, reportedCacheReadTokens ?? 0));
  const remainingPrompt = Math.max(0, promptTokens - cacheReadTokens);
  const creationFields = mergeCacheCreationFields(previous, usage);
  // #2215 reports cache creation outside prompt_tokens. Only clip inclusive writes.
  const cacheCreationTokens =
    writeInPrompt && reportedCacheCreation !== null
      ? Math.min(remainingPrompt, reportedCacheCreation)
      : reportedCacheCreation;
  const clippedCreation = cacheCreationTokens !== reportedCacheCreation;
  if (clippedCreation) {
    // The provider's tier split does not describe the clipped total.
    delete creationFields.cache_creation;
    delete creationFields.cache_creation_input_tokens;
  }

  const result: UsageLike = {
    ...creationFields,
    input_tokens: remainingPrompt - (writeInPrompt ? (cacheCreationTokens ?? 0) : 0),
    output_tokens: outputTokens,
  };

  // A reported zero is evidence of no cached input, not an unknown count.
  if (reportedCacheReadTokens === 0 || cacheReadTokens > 0) {
    result.cache_read_input_tokens = cacheReadTokens;
  }

  if (cacheCreationTokens !== null && (!clippedCreation || cacheCreationTokens > 0)) {
    result.cache_creation_input_tokens = cacheCreationTokens;
  }

  // Reasoning is already included in output_tokens — never add it on top. Keep the
  // count on the shared state so streaming usage accounting (tokens_reasoning) does
  // not lose it on this pivot; message_delta strips it from the client payload.
  if (reasoningTokens > 0) {
    result.reasoning_tokens = reasoningTokens;
  }
  return result;
}
