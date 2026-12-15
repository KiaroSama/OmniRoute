/**
 * Google AI Ultra — the Interactions endpoint Hermes speaks.
 *
 * Ultra plan tokens cannot call `generateContent` (403 insufficient scopes);
 * they only work on `interactions:createPerUserQuota`, with bare model ids and
 * a step-typed request. This executor translates OpenAI chat requests to that
 * wire, stays stateless (`store: false`), and maps the step stream back to
 * OpenAI chunks. Auth, DPoP and refresh live in `googleAiUltraAuth.ts`.
 */
import { BaseExecutor, type ExecuteInput, type ExecutorExecuteResult } from "./base.ts";
import {
  googleAiUltraProvider,
  HERMES_INTERACTIONS_URL as INTERACTIONS_URL,
  hermesRequestMetadata,
} from "../config/providers/registry/google-ai-ultra-hermes/index.ts";
import {
  rememberSignatures,
  replaySignatures,
  signatureScope,
  SKIP_SIGNATURE,
} from "./googleAiUltraSignatures.ts";
import { FORMATS } from "../translator/formats.ts";
import { getAccessToken, runWithOnPersist } from "../services/tokenRefresh.ts";
import { errorResponse, sanitizeErrorMessage } from "../utils/error.ts";
import { parseCacheReadCounter } from "../utils/reportedCounter.ts";
import { deriveUsageEvidence } from "../utils/usageEvidence.ts";

const USER_AGENT = "hermes-agent";
const DEFAULT_MAX_OUTPUT_TOKENS = 32_768;
const THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh"];
const EFFORT_SUFFIXES = [...THINKING_LEVELS, "max"];

function resolveEffort(model: string, effort: unknown) {
  const requested = effort === "max" ? "xhigh" : String(effort);
  const index = THINKING_LEVELS.indexOf(requested);
  const spec = googleAiUltraProvider.models.find((item) => item.id === model);
  if (index === -1) return spec?.defaultThinkingEffort;
  const distance = (level: string) => Math.abs(THINKING_LEVELS.indexOf(level) - index);
  return (
    spec?.supportedThinkingEfforts?.reduce((best, level) =>
      distance(level) < distance(best) ? level : best
    ) ?? requested
  );
}
const IMAGE_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/heic",
  "image/heif",
  "image/gif",
  "image/bmp",
  "image/tiff",
]);

type Json = Record<string, unknown>;

function record(value: unknown): Json {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
}

function textOf(item: unknown): string {
  if (typeof item === "string") return item;
  const block = record(item);
  return block.type === "text" && typeof block.text === "string" ? block.text : "";
}

function coerceText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(textOf).join("");
}

const MEDIA_TYPES = new Set(["image", "document", "audio", "video"]);

function mediaUrl(block: Json, source: Json, kind: string) {
  const link = block[`${kind}_url`];
  const url = typeof link === "string" ? link : record(link).url;
  return url ?? source.file_data ?? block.file_data ?? source.file_url ?? source.url ?? block.uri;
}

function inlineMedia(block: Json, source: Json, type: string, data: unknown, mime: unknown) {
  if (typeof data !== "string" || !data) return null;
  if (!mime && source.format && type === "audio") mime = `audio/${source.format}`;
  if (!mime && MEDIA_TYPES.has(String(block.type))) return block;
  if (typeof mime !== "string") throw new Error("Missing media MIME type");
  const media = mime === "application/pdf" ? "document" : mime.split("/")[0];
  const supported =
    IMAGE_MIME.has(mime) || mime === "application/pdf" || /^(audio|video)\/[\w.+-]+$/.test(mime);
  if (!supported) throw new Error("Unsupported media MIME type");
  return { type: media, mime_type: mime, data };
}

function mediaContent(item: unknown): Json | null {
  const block = record(item);
  const kind = String(block.type ?? "")
    .replace(/^input_/, "")
    .replace(/_url$/, "");
  const type = kind === "file" ? "document" : kind;
  if (!MEDIA_TYPES.has(type)) return null;
  const source = record(block.source ?? block.file ?? block.input_audio);
  const url = mediaUrl(block, source, kind);
  let data = source.data ?? block.data;
  let mime = source.media_type ?? block.mime_type;
  if (typeof url === "string") {
    if (/^https?:\/\//i.test(url)) {
      const parsed = new URL(url);
      if (parsed.username || parsed.password)
        throw new Error("Media URLs cannot include credentials");
      return { type, uri: url };
    }
    const match = /^data:([^;,]{1,100});base64,/i.exec(url);
    if (!match) throw new Error("Unsupported media URL");
    mime = match[1].toLowerCase();
    data = url.slice(match[0].length);
  }
  return inlineMedia(block, source, type, data, mime);
}

function contentBlocks(content: unknown): Json[] {
  if (!Array.isArray(content)) {
    const text = coerceText(content);
    return text ? [{ type: "text", text }] : [];
  }
  return content.flatMap<Json>((item) => {
    const text = textOf(item);
    if (text) return [{ type: "text", text }];
    const media = mediaContent(item);
    return media ? [media] : [];
  });
}

function callArguments(toolCall: Json): Json {
  const raw = record(toolCall.function).arguments;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Json;
  if (typeof raw !== "string" || !raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : { _value: parsed };
  } catch {
    return { _raw: raw };
  }
}

function toolSignature(source: Json): string | null {
  const google = record(record(source.extra_content).google);
  return typeof google.thought_signature === "string" && google.thought_signature
    ? google.thought_signature
    : null;
}

function isToolResultPart(value: unknown): boolean {
  const part = record(value);
  if (part.type === "text") return typeof part.text === "string";
  return (
    MEDIA_TYPES.has(String(part.type)) &&
    (typeof part.data === "string" || typeof part.uri === "string")
  );
}

function toolResultValue(content: unknown): unknown {
  if (Array.isArray(content)) {
    if (!content.length) return "[]";
    const parts = content.map((item) => mediaContent(item) ?? item);
    if (!parts.every(isToolResultPart)) return JSON.stringify(content);
    if (parts.some((item) => record(item).type !== "text")) return parts;
  } else if (content && typeof content === "object") {
    return content;
  }
  const text = Array.isArray(content) ? content.map(textOf).join("\n") : coerceText(content);
  const first = text.trimStart()[0];
  if (first !== "{" && first !== "[") return text;
  try {
    const parsed: unknown = JSON.parse(text);
    // Interactions reserves arrays for typed content, not arbitrary lists returned by tools.
    if (!Array.isArray(parsed)) return parsed;
    const parts = parsed.map((item) => mediaContent(item) ?? item);
    return parts.length && parts.every(isToolResultPart) ? parts : text;
  } catch {
    return text;
  }
}

function functionResult(message: Json, names: Map<string, string>): Json {
  const callId = String(message.tool_call_id ?? "");
  const content = message.content;
  const marked = typeof content === "string" && /^\[tool_error: true\](?:\n|$)/.test(content);
  const result = toolResultValue(marked ? content.slice("[tool_error: true]\n".length) : content);
  const step: Json = { type: "function_result", call_id: callId, result };
  if (marked || message.is_error === true) step.is_error = true;
  const name = names.get(callId) || message.name;
  if (typeof name === "string" && name) step.name = name;
  return step;
}

function assistantSteps(message: Json, names: Map<string, string>, scope?: string): Json[] {
  const steps: Json[] = [];
  const replayed = new Set<string>();
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls.map(record) : [];
  const text = contentBlocks(message.content).filter((block) => block.type === "text");
  const pushThoughts = (signatures: string[]) => {
    for (const signature of signatures) {
      if (replayed.has(signature)) continue;
      replayed.add(signature);
      steps.push({ type: "thought", signature });
    }
  };
  const signed = calls.map((call) => replaySignatures(scope, call.id, toolSignature(call)));
  const leading = signed.find((entry) => entry.thoughts.length);
  pushThoughts(
    leading?.thoughts ?? replaySignatures(undefined, null, toolSignature(message)).thoughts
  );
  if (calls.length && !steps.length && !signed[0]?.own) pushThoughts([SKIP_SIGNATURE]);
  if (text.length) steps.push({ type: "model_output", content: text });
  for (const [index, call] of calls.entries()) {
    const fn = record(call.function);
    const name = typeof fn.name === "string" ? fn.name : "";
    const id = typeof call.id === "string" && call.id ? call.id : `call_${names.size}`;
    names.set(id, name);
    const { thoughts, own } = signed[index];
    pushThoughts(thoughts);
    steps.push({
      type: "function_call",
      id,
      name,
      arguments: callArguments(call),
      ...(own ? { signature: own } : {}),
    });
  }
  return steps;
}

function buildSteps(messages: unknown, scope?: string): { steps: Json[]; system: string | null } {
  const system: string[] = [];
  const steps: Json[] = [];
  const names = new Map<string, string>();
  for (const raw of Array.isArray(messages) ? messages : []) {
    const message = record(raw);
    const role = typeof message.role === "string" ? message.role : "user";
    if (role === "system" || role === "developer") {
      const text = coerceText(message.content);
      if (!steps.length) system.push(text);
      else if (text) steps.push({ type: "system_input", content: [{ type: "text", text }] });
    } else if (role === "tool" || role === "function") {
      steps.push(functionResult(message, names));
    } else if (role === "assistant") {
      steps.push(...assistantSteps(message, names, scope));
    } else {
      const blocks = contentBlocks(message.content);
      if (blocks.length) steps.push({ type: "user_input", content: blocks });
    }
  }
  const joined = system.filter(Boolean).join("\n").trim();
  return { steps, system: joined || null };
}

function toolsOf(tools: unknown): Json[] {
  const out: Json[] = [];
  for (const raw of Array.isArray(tools) ? tools : []) {
    const fn = record(record(raw).function);
    if (typeof fn.name !== "string" || !fn.name) continue;
    const entry: Json = { type: "function", name: fn.name };
    if (typeof fn.description === "string" && fn.description) entry.description = fn.description;
    if (fn.parameters && typeof fn.parameters === "object") entry.parameters = fn.parameters;
    out.push(entry);
  }
  return out;
}

function toolChoiceOf(choice: unknown): Json | null {
  if (typeof choice === "string") {
    if (choice === "auto") return { allowed_tools: { mode: "auto" } };
    if (choice === "required" || choice === "any") return { allowed_tools: { mode: "any" } };
    if (choice === "none") return { allowed_tools: { mode: "none" } };
    return null;
  }
  const name = record(choice).function;
  const fnName = typeof record(name).name === "string" ? String(record(name).name) : "";
  return fnName ? { allowed_tools: { mode: "any", tools: [fnName] } } : null;
}

function responseFormatOf(format: unknown): Json | null {
  const spec = record(format);
  if (spec.type !== "json_object" && spec.type !== "json_schema") return null;
  const schema = record(record(spec.json_schema).schema);
  const out: Json = { type: "text", mime_type: "application/json" };
  if (Object.keys(schema).length > 0) out.schema = schema;
  return out;
}

function bareModel(model: string): { model: string; effort: string | null } {
  for (const suffix of EFFORT_SUFFIXES) {
    if (model.endsWith(`-${suffix}`)) {
      return { model: model.slice(0, -(suffix.length + 1)), effort: suffix };
    }
  }
  return { model, effort: null };
}

function buildRequest(input: ExecuteInput, scope?: string): Json {
  const body = record(input.body);
  const { model, effort } = bareModel(input.model);
  const { steps, system } = buildSteps(body.messages, scope);
  const tools = toolsOf(body.tools);
  const thinkingLevel = resolveEffort(
    model,
    effort ??
      body.reasoning_effort ??
      record(body.output_config).effort ??
      record(body.reasoning).effort
  );
  const maxTokens =
    Number(body.max_tokens) || Number(body.max_completion_tokens) || DEFAULT_MAX_OUTPUT_TOKENS;
  const generation: Json = { max_output_tokens: maxTokens };
  if (thinkingLevel) {
    generation.thinking_level = thinkingLevel;
    generation.thinking_summaries = "auto";
  }
  if (body.stop)
    generation.stop_sequences = Array.isArray(body.stop) ? body.stop : [String(body.stop)];
  const choice = tools.length > 0 ? toolChoiceOf(body.tool_choice) : null;
  if (choice) generation.tool_choice = choice;
  if (input.stream && tools.length) generation.stream_function_call_arguments = true;
  const request: Json = { model, input: steps, store: false, generation_config: generation };
  if (system) request.system_instruction = system;
  if (tools.length > 0) request.tools = tools;
  const format = responseFormatOf(body.response_format);
  if (format && !(choice && (choice.allowed_tools as Json)?.mode === "any")) {
    request.response_format = format;
  }
  return request;
}

// Interactions reports cumulative snapshots. A later event can omit any counter.
function collectUsage(value: unknown, counts: Record<string, number>) {
  const source = record(value);
  for (const key of [
    "total_input_tokens",
    "total_cached_tokens",
    "total_output_tokens",
    "total_thought_tokens",
    "total_tokens",
  ]) {
    const count = parseCacheReadCounter(source[key]);
    if (count !== null) counts[key] = count;
  }
}

function usageOf(usage: unknown, counts: Record<string, number> = {}): Json {
  collectUsage(usage, counts);
  const input = counts.total_input_tokens;
  const cached = counts.total_cached_tokens;
  const output = counts.total_output_tokens;
  const thoughts = counts.total_thought_tokens;
  const receipt: Json = {
    prompt_tokens: input,
    completion_tokens: output === undefined ? thoughts : output + (thoughts ?? 0),
    total_tokens: counts.total_tokens,
    ...(cached !== undefined && { prompt_tokens_details: { cached_tokens: cached } }),
    ...(thoughts !== undefined && { completion_tokens_details: { reasoning_tokens: thoughts } }),
  };
  if (output === undefined && thoughts !== undefined)
    receipt.usage_evidence = deriveUsageEvidence({ ...receipt, completion_tokens: undefined });
  return receipt;
}

const LIMITED = new Set(["incomplete", "budget_exceeded", "requires_continuation"]);
function validStatus(status: unknown): status is string {
  return (
    typeof status === "string" &&
    (status === "completed" || status === "requires_action" || LIMITED.has(status))
  );
}

function finishReason(status: string, hasTools: boolean): string {
  if (LIMITED.has(status)) return "length";
  return hasTools || status === "requires_action" ? "tool_calls" : "stop";
}

function stepText(step: Json): string {
  return Array.isArray(step.content) ? step.content.map(textOf).join("") : "";
}

function thoughtText(step: Json): string {
  return Array.isArray(step.summary)
    ? step.summary
        .map((part) => ((record(part).type ?? "text") === "text" ? textOf(part) : ""))
        .join("")
    : "";
}

function messageOf(interaction: Json): Json {
  const text: string[] = [];
  const reasoning: string[] = [];
  const toolCalls: Json[] = [];
  let signature: string | null = null;
  let textSignature: string | null = null;
  for (const raw of Array.isArray(interaction.steps) ? interaction.steps : []) {
    const step = record(raw);
    if (step.type === "thought") {
      reasoning.push(thoughtText(step));
      if (typeof step.signature === "string" && step.signature) signature = step.signature;
    } else if (step.type === "model_output") {
      const pieces = stepText(step);
      text.push(pieces);
      if (pieces) textSignature = signature ?? textSignature;
    } else if (step.type === "function_call" && typeof step.name === "string" && step.name) {
      toolCalls.push({
        id: typeof step.id === "string" && step.id ? step.id : `call_${toolCalls.length}`,
        type: "function",
        function: { name: step.name, arguments: JSON.stringify(step.arguments ?? {}) },
        ...(signature ? { extra_content: { google: { thought_signature: signature } } } : {}),
      });
    }
  }
  const joinedReasoning = reasoning.join("") || null;
  const message: Json = {
    role: "assistant",
    content: text.join(""),
    tool_calls: toolCalls.length > 0 ? toolCalls : null,
    reasoning,
    reasoning_content: joinedReasoning,
  };
  const finalSignature = text.some(Boolean)
    ? textSignature
    : toolCalls.length > 0
      ? null
      : signature;
  message.extra_content = { google: { thought_signature: finalSignature } };
  const status = typeof interaction.status === "string" ? interaction.status : "completed";
  return {
    message,
    finish: finishReason(status, toolCalls.length > 0),
    usage: usageOf(interaction.usage),
  };
}

const PARALLEL_ERROR =
  "Google AI Ultra returned parallel calls when only one tool call was allowed";

function completionResponse(
  model: string,
  interaction: Json,
  scope?: string,
  serial = false
): Response {
  if (!Array.isArray(interaction.steps) || !validStatus(interaction.status)) {
    return errorResponse(502, "Google AI Ultra returned an invalid or failed interaction");
  }
  if (
    serial &&
    interaction.steps.filter((step) => record(step).type === "function_call").length > 1
  ) {
    return errorResponse(502, PARALLEL_ERROR);
  }
  const { message, finish, usage } = messageOf(interaction);
  rememberSignatures(scope, interaction.steps.map(record));
  const envelope = {
    id: `chatcmpl-${Math.random().toString(36).slice(2, 14)}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: finish }],
    usage,
  };
  return new Response(JSON.stringify(envelope), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function streamChunk(
  model: string,
  delta: Json,
  finish: string | null = null,
  usage: Json | null = null
) {
  return `data: ${JSON.stringify({
    id: "chatcmpl-stream",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  })}\n\n`;
}

function parseUpstreamEvent(payload: string): Json | null {
  try {
    const parsed = JSON.parse(payload);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Json) : null;
  } catch {
    return null;
  }
}

function sseResponse(upstream: Response, model: string, scope?: string, serial = false): Response {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const reader = upstream.body?.getReader();
  let closed = false;
  let released = false;
  const stream = new ReadableStream<Uint8Array>({
    cancel(reason) {
      closed = true;
      if (released || !reader) return undefined;
      return reader.cancel(reason).catch(() => undefined);
    },
    async start(controller) {
      const push = (text: string) => {
        if (!closed) controller.enqueue(encoder.encode(text));
      };
      const done = () => {
        if (closed) return;
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        closed = true;
        controller.close();
      };
      const steps = new Map<number, Json>();
      let signature: string | null = null;
      let outputSignature: string | null = null;
      let toolCalls = 0;
      let checkpoint: Json | undefined;
      const counts: Record<string, number> = {};
      const emitSignature = () => {
        if (!signature || signature === outputSignature) return;
        outputSignature = signature;
        push(
          streamChunk(model, {
            content: null,
            extra_content: { google: { thought_signature: signature } },
          })
        );
      };
      const toolDelta = (slot: Json, args: string, first: boolean) => {
        push(
          streamChunk(model, {
            content: null,
            tool_calls: [
              {
                index: slot.index,
                id: slot.id,
                ...(first
                  ? { type: "function", function: { name: slot.name, arguments: args } }
                  : { function: { arguments: args } }),
                ...(first && signature
                  ? { extra_content: { google: { thought_signature: signature } } }
                  : {}),
              },
            ],
          })
        );
      };
      const finish = (interaction: Json) => {
        const status = interaction.status ?? checkpoint?.status;
        if (!validStatus(status))
          throw new Error("Google AI Ultra interaction failed or was cancelled");
        for (const entry of steps.values()) {
          if (entry.type === "function_call" && !entry.sent) toolDelta(entry, "{}", false);
        }
        rememberSignatures(scope, steps.values());
        push(
          streamChunk(
            model,
            { content: null },
            finishReason(status, toolCalls > 0),
            usageOf(interaction.usage, counts)
          )
        );
        done();
      };
      const handle = (event: Json) => {
        const type = event.event_type;
        if (type === "error") throw new Error("Google AI Ultra stream failed");
        if (type === "interaction.status_update") {
          if (event.status === "failed" || event.status === "cancelled")
            throw new Error("Google AI Ultra interaction failed or was cancelled");
          collectUsage(event.usage, counts);
          checkpoint = event;
          return;
        }
        const index = Number(event.index) || 0;
        if (type === "step.start") {
          const step = record(event.step);
          const entry: Json = { type: step.type, signature: step.signature };
          steps.set(index, entry);
          if (step.type === "thought") {
            if (typeof step.signature === "string" && step.signature) signature = step.signature;
            const text = thoughtText(step);
            if (text) push(streamChunk(model, { content: null, reasoning_content: text }));
          } else if (step.type === "model_output") {
            emitSignature();
            for (const block of Array.isArray(step.content) ? step.content : []) {
              const text = textOf(block);
              if (text) push(streamChunk(model, { content: text }));
            }
          } else if (step.type === "function_call") {
            if (serial && toolCalls) throw new Error(PARALLEL_ERROR);
            entry.index = toolCalls;
            entry.id = typeof step.id === "string" && step.id ? step.id : `call_${toolCalls}`;
            entry.name = typeof step.name === "string" ? step.name : "";
            toolCalls += 1;
            const args =
              step.arguments &&
              typeof step.arguments === "object" &&
              Object.keys(step.arguments).length > 0
                ? JSON.stringify(step.arguments)
                : "";
            entry.sent = Boolean(args);
            toolDelta(entry, args, true);
          }
          return;
        }
        if (type === "step.delta") {
          const entry = steps.get(index);
          const delta = record(event.delta);
          if (!entry) return;
          if (delta.type === "text" && typeof delta.text === "string" && delta.text) {
            const key = entry.type === "thought" ? "reasoning_content" : "content";
            push(streamChunk(model, { content: null, [key]: delta.text }));
          } else if (delta.type === "thought_summary") {
            const text = textOf(delta.content);
            if (text) push(streamChunk(model, { content: null, reasoning_content: text }));
          } else if (
            delta.type === "thought_signature" &&
            typeof delta.signature === "string" &&
            delta.signature
          ) {
            entry.signature = delta.signature;
            if (entry.type !== "function_call") signature = delta.signature;
            if (entry.type === "model_output") emitSignature();
          } else if (
            delta.type === "arguments_delta" &&
            entry.type === "function_call" &&
            delta.arguments
          ) {
            entry.sent = true;
            toolDelta(entry, String(delta.arguments), false);
          }
          return;
        }
        if (type === "step.stop") {
          const entry = steps.get(index);
          if (entry?.type === "function_call" && !entry.sent) {
            entry.sent = true;
            toolDelta(entry, "{}", false);
          }
          return;
        }
        if (type === "interaction.completed") finish(record(event.interaction));
      };
      try {
        if (!reader) throw new Error("Empty Google AI Ultra stream");
        let buffer = "";
        read: while (!closed) {
          const { done: eof, value } = await reader.read();
          buffer += decoder.decode(value, { stream: !eof });
          const lines = buffer.split("\n");
          buffer = eof ? "" : lines.pop()!;
          for (const line of lines) {
            if (closed) break read;
            if (!line.startsWith("data:")) continue;
            const payload = line.slice(5).trim();
            if (payload === "[DONE]") break read;
            const event = parseUpstreamEvent(payload);
            if (!event) throw new Error("Malformed Google AI Ultra stream event");
            handle(event);
          }
          if (eof) break;
        }
        if (!closed) {
          if (checkpoint && LIMITED.has(String(checkpoint.status))) finish(checkpoint);
          else throw new Error("Google AI Ultra stream ended before interaction.completed");
        }
      } catch (error) {
        const message = sanitizeErrorMessage(
          error instanceof Error ? error.message : String(error)
        );
        push(`data: ${JSON.stringify({ error: { message, type: "stream_error" } })}\n\n`);
        done();
      } finally {
        if (!released && reader) {
          await reader.cancel().catch(() => undefined);
          released = true;
          reader.releaseLock();
        }
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
  });
}

async function upstreamError(response: Response): Promise<Response> {
  const text = await response.text().catch(() => "");
  let message = text;
  try {
    const parsed = record(JSON.parse(text));
    const error = record(parsed.error ?? parsed[0]);
    if (typeof error.message === "string" && error.message) message = error.message;
  } catch {
    /* keep the raw body */
  }
  return errorResponse(response.status, `Google AI Ultra: ${sanitizeErrorMessage(message)}`);
}

export class GoogleAiUltraExecutor extends BaseExecutor {
  constructor() {
    super("google-ai-ultra-hermes", {
      id: "google-ai-ultra-hermes",
      baseUrl: INTERACTIONS_URL,
      format: FORMATS.OPENAI,
      timeoutMs: 3_600_000,
    });
  }

  async refreshCredentials(
    credentials: Parameters<BaseExecutor["refreshCredentials"]>[0],
    log: Parameters<BaseExecutor["refreshCredentials"]>[1]
  ) {
    return getAccessToken("google-ai-ultra-hermes", credentials, log);
  }

  /**
   * @executorRecovery native
   * @executorRecoveryReason Speaks the proprietary Google AI Ultra Interactions wire format instead of standard OpenAI/Gemini chat payloads, so BaseExecutor reasoning/budget recovery rewrites are inapplicable and retries/errors are handled per interaction step.
   * @executorRecoveryTest tests/unit/google-ai-ultra-executor.test.ts
   */
  override async execute(input: ExecuteInput): Promise<ExecutorExecuteResult> {
    let credentials = input.credentials;
    if (credentials.refreshToken && (!credentials.accessToken || this.needsRefresh(credentials))) {
      try {
        const updated = await runWithOnPersist(
          input.onCredentialsRefreshed
            ? async (patch) => {
                await input.onCredentialsRefreshed!(patch);
              }
            : null,
          () => this.refreshCredentials(credentials, input.log || null)
        );
        if (updated && "accessToken" in updated && updated.accessToken) {
          credentials = { ...credentials, ...updated };
        }
      } catch {
        input.log?.warn?.("TOKEN", "google-ai-ultra-hermes proactive refresh failed");
      }
    }
    const token = credentials.accessToken;
    if (!token)
      return errorResponse(401, "Google AI Ultra connection has no access token. Sign in again.");

    const scope = signatureScope(credentials.connectionId, input.model);
    let body: Json;
    try {
      body = buildRequest(input, scope);
    } catch (error) {
      return errorResponse(
        400,
        sanitizeErrorMessage(error instanceof Error ? error.message : String(error))
      );
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": USER_AGENT,
      ...(input.stream ? { Accept: "text/event-stream" } : { Accept: "application/json" }),
      ...(input.upstreamExtraHeaders ?? {}),
    };
    let response: Response;
    try {
      response = await this.dispatchRequest(
        INTERACTIONS_URL,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ ...body, stream: input.stream }),
          signal: input.signal ?? undefined,
        },
        credentials
      );
    } catch (error) {
      return errorResponse(
        502,
        `Google AI Ultra connection failed: ${sanitizeErrorMessage(error instanceof Error ? error.message : String(error))}`
      );
    }
    if (!response.ok) return upstreamError(response);
    const serial = record(input.body).parallel_tool_calls === false;
    const translated = input.stream
      ? sseResponse(response, input.model, scope, serial)
      : completionResponse(
          input.model,
          record(await response.json().catch(() => ({}))),
          scope,
          serial
        );
    return {
      response: translated,
      model: body.model,
      transformedBody: hermesRequestMetadata(body),
    };
  }
}

export const googleAiUltraExecutor = new GoogleAiUltraExecutor();
