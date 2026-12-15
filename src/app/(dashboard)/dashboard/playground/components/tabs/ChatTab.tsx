"use client";

import ChatHistory from "../ChatHistory";
import FollowUpQueue from "./FollowUpQueue";
import { useFollowUps } from "../../hooks/useFollowUps";
import {
  createChatThread,
  hasPendingWork,
  type ChatThread,
  type ChatScope,
  type ChatMessage as Message,
  type Delivery,
} from "@/lib/playground/chatThread";
import Badge from "@/shared/components/Badge";
import Button from "@/shared/components/Button";
import Icon from "@/shared/components/Icon";
import Notice from "@/shared/components/Notice";
import { Spinner } from "@/shared/components/Loading";

// src/app/(dashboard)/dashboard/playground/components/tabs/ChatTab.tsx

import { useState, useSyncExternalStore } from "react";
import { useTranslations } from "next-intl";
import MarkdownMessage from "../MarkdownMessage";
import TokenCostCounter from "../TokenCostCounter";
import ImageResultsInline, {
  extractPlaygroundImageResults,
  type PlaygroundImageResult,
} from "../ImageResultsInline";
import { useStreamMetrics } from "../../hooks/useStreamMetrics";
import { getModelPricing } from "@/lib/playground/types";
import type { ConfigState } from "../StudioConfigPane";
import {
  PLAYGROUND_IMAGE_STREAM_HEADER,
  restorePlaygroundImageResponse,
} from "@/shared/utils/playgroundImageStream";
import type { StreamMetrics } from "@/shared/schemas/playground";
import { trackCodexUsage, readProfile, dispatchPower } from "@/shared/reasoning/codexPower";
import { CodexUsageLine, readPower } from "@/shared/components/CodexPowerControls";
import { buildReasoningRequestFields } from "../reasoningControlUtils";
import {
  buildNativeCodexPlaygroundRequest,
  buildNonChatRequestBody,
  formatNonChatResponse,
  isChatCompletionsEndpoint,
  isNativeCodexPlaygroundModel,
  lastUserContent,
  readStreamError,
  resolveChatTabRequestPath,
} from "./chatTabEndpointRequest";

interface ChatTabProps {
  configState: ConfigState;
  thread?: ChatThread;
  onMetricsUpdate?: (metrics: StreamMetrics) => void;
}

function chatPricing(model: string) {
  return readProfile(model) ? undefined : (getModelPricing(model) ?? undefined);
}

/**
 * ChatTab — refactor of ChatPlayground.tsx with:
 * - System prompt from the config pane (configState.systemPrompt)
 * - Markdown rendering via MarkdownMessage (F1)
 * - Token/cost per message via useStreamMetrics (F5)
 * - Regenerate button
 */
export default function ChatTab({ configState, onMetricsUpdate, thread: provided }: ChatTabProps) {
  const t = useTranslations("playground");
  const powerText = useTranslations("codexPower");
  const streamMetrics = useStreamMetrics(chatPricing(configState.model));

  const [local] = useState(() => createChatThread());
  const thread = provided ?? local;
  const state = useSyncExternalStore(thread.subscribe, thread.getSnapshot, thread.getSnapshot);
  const { messages, loading, error, responseStatus, responseDuration } = state;
  const setMessages = (next: (prev: Message[]) => Message[]) =>
    thread.update({ messages: next(thread.getSnapshot().messages) });
  const setError = (error: string | null) => thread.update({ error });
  // Build the messages array for the API, prepending system prompt
  function buildApiMessages(
    chatMessages: Message[]
  ): Array<{ role: Message["role"]; content: string }> {
    const out: Array<{ role: Message["role"]; content: string }> = [];
    if (configState.systemPrompt.trim()) {
      out.push({ role: "system", content: configState.systemPrompt });
    }
    out.push(
      ...chatMessages
        .filter(
          (m) =>
            m.role !== "system" &&
            !(m.delivery && !["sending", "applied", "acknowledged"].includes(m.delivery)) &&
            !(m.role === "assistant" && m.images?.length && !m.content.trim())
        )
        .map((m) => ({
          role: m.role,
          content: m.content,
        }))
    );
    return out;
  }

  // Build the request body from configState + messages
  function buildRequestBody(chatMessages: Message[]): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: configState.model,
      messages: buildApiMessages(chatMessages),
      stream: true,
    };

    const p = configState.params;
    if (p.temperature !== 1.0) body.temperature = p.temperature;
    if (p.max_tokens !== 1024) body.max_tokens = p.max_tokens;
    if (p.top_p !== 1.0) body.top_p = p.top_p;
    if (p.presence_penalty !== 0) body.presence_penalty = p.presence_penalty;
    if (p.frequency_penalty !== 0) body.frequency_penalty = p.frequency_penalty;
    if (p.seed !== null) body.seed = p.seed;
    if (p.stop.trim()) body.stop = p.stop;
    if (p.jsonMode) body.response_format = { type: "json_object" };

    // #6241: fold the canonical effort / thinking params onto the body — gated to models that
    // support thinking (via the resolved reasoning spec) and to valid effort tiers.
    Object.assign(
      body,
      buildReasoningRequestFields(
        { effort: p.effort, thinking: p.thinking },
        configState.reasoning ?? { show: false, effortOptions: [] }
      )
    );

    return body;
  }

  const doSend = async (
    chatMessages: Message[],
    controller: AbortController,
    selection?: ChatScope,
    appendIndex?: number
  ): Promise<Delivery> => {
    const startTime = Date.now();
    const user = chatMessages.at(-1);
    const targetIndex = appendIndex ?? chatMessages.length;
    const assistantId = crypto.randomUUID();
    const revision = thread.context();

    try {
      const fetchHeaders: Record<string, string> = { "Content-Type": "application/json" };
      if (selection) {
        fetchHeaders["X-OmniRoute-Connection"] = selection.connectionId;
        fetchHeaders["X-OmniRoute-Playground-Account"] = selection.accountId;
        fetchHeaders["x-omniroute-session-id"] = thread.getSnapshot().id;
      }
      const chatEndpoint = isChatCompletionsEndpoint(configState.endpoint);
      const nativeBridge = isNativeCodexPlaygroundModel(configState.model);
      const imageEndpoint = configState.endpoint === "images" && !nativeBridge;
      const nativeCodexTurnId = nativeBridge ? crypto.randomUUID() : "";
      if (nativeBridge) fetchHeaders.Originator = "codex_omniroute_playground";
      if (imageEndpoint) fetchHeaders[PLAYGROUND_IMAGE_STREAM_HEADER] = "1";
      const requestBody = nativeBridge
        ? buildNativeCodexPlaygroundRequest({
            model: configState.model,
            messages: buildApiMessages(chatMessages),
            threadId: thread.getSnapshot().id,
            turnId: nativeCodexTurnId,
            maxOutputTokens: configState.params.max_tokens,
          })
        : chatEndpoint
          ? buildRequestBody(chatMessages)
          : buildNonChatRequestBody(
              configState.endpoint,
              lastUserContent(chatMessages),
              configState.model
            );

      const choice = readProfile(configState.model);
      const responses = !!choice && configState.endpoint === "responses";
      const requested = choice?.speed || configState.params.codexSpeed || "";
      const connectionId = fetchHeaders["X-OmniRoute-Connection"] || configState.chatConnectionId;
      if (connectionId) fetchHeaders["X-OmniRoute-Connection"] = connectionId;
      if (choice && (chatEndpoint || responses)) {
        const literal = configState.power?.literal;
        const effort = (!literal && choice.effort) || configState.params.effort || "";
        if (effort || requested || configState.power?.live) {
          try {
            const fresh = await readPower(configState.model, controller.signal, connectionId);
            controller.signal.throwIfAborted();
            if (!fresh || fresh.live === false || fresh.revision !== configState.power?.revision)
              throw Error(powerText("stale"));
            dispatchPower(fresh, effort, requested);
            fetchHeaders["X-OmniRoute-Power-Revision"] = fresh.revision;
          } catch {
            setError(controller.signal.aborted ? t("requestCancelled") : powerText("stale"));
            return "unsent" as const;
          }
        }
        delete requestBody.effort;
        delete requestBody.thinking;
        if (responses) {
          delete requestBody.query;
          requestBody.input = buildApiMessages(chatMessages);
          requestBody.stream = true;
          requestBody.max_output_tokens = configState.params.max_tokens;
          if (effort && (!choice.effort || literal)) requestBody.reasoning = { effort };
        } else {
          requestBody.stream_options = { include_usage: true };
          if (effort && (!choice.effort || literal)) requestBody.reasoning_effort = effort;
        }
        if (requested && !choice.speed) requestBody.service_tier = requested;
      }
      const usage = choice
        ? trackCodexUsage(
            configState.model,
            requested,
            String(requestBody.service_tier ?? choice.speed),
            startTime,
            configState.power?.plan,
            {
              resolvedModel: configState.power?.resolvedModel,
              sentModel: String(requestBody.model),
            }
          )
        : null;
      const saveUsage = (index: number) => {
        if (!usage?.hasUsage()) return;
        const metrics = { ...streamMetrics.metrics, costUsd: null, codexUsage: usage.result() };
        setMessages((prev) =>
          prev.map((message, i) => (i === index ? { ...message, metrics } : message))
        );
      };

      // Admission can await multiple checks. Never publish a turn for a
      // different account or configuration while those checks are pending.
      if (
        controller.signal.aborted ||
        thread.getSnapshot().selection !== selection ||
        thread.context() !== revision
      ) {
        setError(t("followUps.review"));
        return "unsent";
      }
      streamMetrics.start();
      thread.update({
        pendingReply: assistantId,
        messages: [...chatMessages, { id: assistantId, role: "assistant", content: "" }],
      });
      let res = await fetch(
        nativeBridge ? "/api/v1/responses" : resolveChatTabRequestPath(configState.endpoint),
        {
          method: "POST",
          headers: fetchHeaders,
          body: JSON.stringify(requestBody),
          signal: controller.signal,
        }
      );
      const nativeCodex = nativeBridge || responses;
      if (imageEndpoint) {
        res = await restorePlaygroundImageResponse(res, controller.signal);
      }

      controller.signal.throwIfAborted();
      thread.update({ responseStatus: res.status });

      if (res.status === 409 && res.headers.get("x-omniroute-power-rejected") === "1") {
        setError(powerText("stale"));
        setMessages(() => messages);
        streamMetrics.reset();
        return "unsent" as const;
      }
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        usage?.ingest(errData);
        saveUsage(targetIndex - 1);
        const errMsg: string =
          (errData as { error?: { message?: string } }).error?.message ||
          t("httpError", { status: res.status });
        setError(errMsg);
        setMessages((prev) => prev.slice(0, targetIndex));
        streamMetrics.reset();
        if (res.status === 401 || res.status === 403) return "denied";
        return res.status >= 400 && res.status < 500 && res.status !== 408 ? "failed" : "unknown";
      }
      if (user) thread.mark(user.id, "acknowledged");

      if (!chatEndpoint && !nativeCodex) {
        const rawText = await res.text();
        let images: PlaygroundImageResult[] = [];
        if (configState.endpoint === "images") {
          try {
            images = extractPlaygroundImageResults(JSON.parse(rawText));
          } catch {
            // Preserve the raw response below when the image payload is not valid JSON.
          }
        }
        setMessages((prev) => {
          const next = [...prev];
          const idx = appendIndex !== undefined ? appendIndex : next.length - 1;
          next[idx] = {
            ...next[idx],
            content: images.length > 0 ? "" : formatNonChatResponse(rawText),
            images: images.length > 0 ? images : undefined,
          };
          return next;
        });
        streamMetrics.reset();
        return "applied";
      }

      let finished = false;
      let waiting = false;
      let denied = false;
      let firstChunk = true;
      const reader = res.body?.getReader();
      const decoder = new TextDecoder();
      let assistantResponse = "";
      let usageData: { prompt_tokens?: number; completion_tokens?: number } | undefined;
      // KEA-9392: a turn that fails after the response is committed to 200 reports the failure
      // as a `data:` frame. Keep the first one; it is shown once the stream ends.
      let streamError: { message: string | null } | null = null;
      // A network chunk can end mid-line: keep the tail until its newline arrives, or a frame
      // split across two reads (an error body is the longest one) is never parsed.
      let buffered = "";

      if (reader) {
        while (true) {
          const { done, value } = await reader.read();
          controller.signal.throwIfAborted();
          if (!done && firstChunk) {
            streamMetrics.onFirstChunk();
            firstChunk = false;
          }

          buffered += done ? decoder.decode() : decoder.decode(value, { stream: true });
          const lines = buffered.split("\n");
          buffered = done ? "" : (lines.pop() ?? "");

          for (const rawLine of lines) {
            const line = rawLine.trimEnd();
            if (line === "data: [DONE]") {
              finished = true;
              continue;
            }
            if (line.startsWith("data: ")) {
              try {
                const parsed = JSON.parse(line.slice(6)) as {
                  type?: string;
                  delta?: string;
                  choices?: Array<{
                    delta?: { content?: string; tool_calls?: unknown[] };
                    finish_reason?: string;
                  }>;
                  error?: { code?: string; type?: string };
                  usage?: { prompt_tokens?: number; completion_tokens?: number };
                  response?: {
                    usage?: { input_tokens?: number; output_tokens?: number };
                  };
                };
                streamError ??= readStreamError(parsed);
                const reason = parsed.choices?.[0]?.finish_reason;
                if (reason === "stop" || parsed.type === "response.completed") finished = true;
                if (
                  reason === "tool_calls" ||
                  reason === "function_call" ||
                  parsed.choices?.[0]?.delta?.tool_calls?.length
                )
                  waiting = true;
                if (
                  reason === "content_filter" ||
                  ["permission_denied", "policy_denied", "access_denied"].includes(
                    parsed.error?.code ?? parsed.error?.type ?? ""
                  )
                )
                  denied = true;
                const delta = nativeCodex
                  ? parsed.type === "response.output_text.delta"
                    ? (parsed.delta ?? "")
                    : ""
                  : (parsed.choices?.[0]?.delta?.content ?? "");
                if (delta) {
                  assistantResponse += delta;
                  streamMetrics.onChunk(1);
                  setMessages((prev) => {
                    const next = [...prev];
                    const idx = appendIndex !== undefined ? appendIndex : next.length - 1;
                    next[idx] = { ...next[idx], content: assistantResponse };
                    return next;
                  });
                }
                usage?.ingest(parsed);
                if (parsed.usage) {
                  usageData = parsed.usage;
                } else if (nativeCodex && parsed.response?.usage) {
                  usageData = {
                    prompt_tokens: parsed.response.usage.input_tokens,
                    completion_tokens: parsed.response.usage.output_tokens,
                  };
                }
              } catch {
                // ignore lines that are not JSON (SSE comments are skipped above)
              }
            }
          }
          if (done) break;
        }
      }

      if (streamError || !assistantResponse)
        saveUsage(assistantResponse ? targetIndex : targetIndex - 1);

      // KEA-9392: never end a turn silently. An in-band failure, or a stream that closed
      // without any content, is reported; an answer that never started is removed so no empty
      // bubble is left (what already streamed is kept, as on Stop).
      if (denied || waiting || streamError || !assistantResponse || !finished) {
        if (denied || waiting || (!finished && !streamError && assistantResponse)) {
          if (!assistantResponse) setMessages((prev) => prev.slice(0, targetIndex));
          const status = denied ? "denied" : waiting ? "waiting" : "unknown";
          setError(t(`followUps.${status}`));
          streamMetrics.reset();
          return status;
        }
        setError(streamError ? (streamError.message ?? t("streamFailed")) : t("emptyResponse"));
        if (!assistantResponse) setMessages((prev) => prev.slice(0, targetIndex));
        streamMetrics.reset();
        return "unknown";
      }

      const metricsSnapshot = streamMetrics.finish(usageData);
      const messageMetrics = usage?.hasUsage()
        ? { ...metricsSnapshot, costUsd: null, codexUsage: usage.result() }
        : metricsSnapshot;

      // Attach metrics to the assistant message
      setMessages((prev) => {
        const next = [...prev];
        const idx = appendIndex !== undefined ? appendIndex : next.length - 1;
        next[idx] = { ...next[idx], metrics: messageMetrics };
        return next;
      });

      onMetricsUpdate?.(messageMetrics);
      return "applied";
    } catch {
      if (!thread.getSnapshot().messages[targetIndex]?.content)
        setMessages((prev) => prev.slice(0, targetIndex));
      setError(controller.signal.aborted ? t("requestCancelled") : t("followUps.unknown"));
      streamMetrics.reset();
      return controller.signal.aborted ? "stopped" : "unknown";
    } finally {
      thread.update({ responseDuration: Date.now() - startTime });
    }
  };

  const actions = useFollowUps(thread, state, configState, doSend);
  const handleClear = () => {
    if (loading || state.queue.length) return;
    thread.clear();
    streamMetrics.reset();
  };
  const lastMessage = messages.at(-1);

  return (
    <div
      className="flex min-h-0 flex-col h-full"
      data-desktop-busy={hasPendingWork(state) ? "true" : undefined}
    >
      {/* Status bar */}
      <div className="flex flex-wrap items-center justify-between gap-1 px-4 py-2 border-b border-border bg-bg-alt text-xs text-text-muted">
        <div className="flex items-center gap-2">
          <Icon name="chat" size={16} />
          <span className="font-medium">{t("tabChat")}</span>
          {responseStatus !== null && (
            <Badge size="sm" variant={responseStatus < 400 ? "success" : "error"}>
              {responseStatus}
            </Badge>
          )}
          {responseDuration !== null && <span>{responseDuration}ms</span>}
        </div>
        <div className="flex items-center gap-2">
          {canRegenerate(lastMessage, loading, state.queue.length) && (
            <Button
              variant="ghost"
              size="sm"
              icon="refresh"
              onClick={() => actions.regenerate(messages.length - 1)}
              tone="muted"
              className="text-xs"
              title={t("regenerateLastResponse")}
            >
              {t("regenerate")}
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={handleClear}
            disabled={loading || !!state.queue.length}
            className="text-text-muted hover:text-error"
            title={t("clearChat")}
            aria-label={t("clearChat")}
            icon="delete"
          />
        </div>
      </div>

      {/* Messages area */}
      <ChatHistory key={state.id} thread={thread} id={state.id} messages={messages}>
        {messages.length === 0 && !loading && (
          <div className="flex items-center justify-center h-full text-text-muted text-sm">
            <div className="text-center space-y-2">
              <Icon name="chat" size={48} className="text-text-muted/30" />
              <p>{t("startConversation")}</p>
              {!configState.model && (
                <p className="text-warning text-xs">{t("setModelInConfigFirst")}</p>
              )}
            </div>
          </div>
        )}

        {messages.map((msg) => {
          if (
            msg.role === "system" ||
            (msg.role === "assistant" && !msg.content && !msg.images?.length)
          )
            return null;
          return (
            <div
              key={msg.id}
              data-chat-entry={msg.id}
              className={`flex flex-col max-w-[85%] ${
                msg.role === "user" ? "ms-auto items-end" : "me-auto items-start"
              }`}
            >
              <span className="ci-eyebrow mb-1 px-1" data-size="3xs">
                {t(`role.${msg.role}`)}
              </span>
              <div
                className={`max-w-full px-4 py-2.5 rounded-2xl text-sm ${
                  msg.role === "user"
                    ? "bg-primary text-accent-foreground rounded-tr-sm"
                    : "bg-bg-alt border border-border text-text-main rounded-tl-sm"
                }`}
              >
                {msg.images?.length ? (
                  <ImageResultsInline images={msg.images} />
                ) : msg.role === "assistant" ? (
                  <MarkdownMessage content={msg.content} />
                ) : (
                  <span dir="auto" className="block whitespace-pre-wrap [overflow-wrap:anywhere]">
                    {msg.content}
                  </span>
                )}
              </div>
              {msg.role === "user" && msg.delivery && (
                <span className="mt-1 text-xs text-text-muted">
                  {t(`followUps.${msg.delivery}`)}
                </span>
              )}
              {/* Token/cost per message */}
              {msg.metrics && (
                <div className="mt-1 px-1">
                  <TokenCostCounter
                    tokensIn={msg.metrics.tokensIn}
                    tokensOut={msg.metrics.tokensOut}
                    costUsd={msg.metrics.costUsd}
                  />
                  <CodexUsageLine metrics={msg.metrics} />
                </div>
              )}
            </div>
          );
        })}

        {/* Loading indicator */}
        {showLoading(lastMessage, loading) && (
          <div className="flex flex-col max-w-[85%] me-auto items-start">
            <span className="ci-eyebrow mb-1 px-1" data-size="3xs">
              {t("role.assistant")}
            </span>
            <div
              role="status"
              className="px-4 py-2 rounded-2xl text-sm bg-bg-alt border border-border rounded-tl-sm text-text-muted flex items-center gap-2"
            >
              <Spinner decorative size="sm" />
              {t("generating")}
            </div>
          </div>
        )}

        {error && <Notice variant="critical">{error}</Notice>}
      </ChatHistory>

      <FollowUpQueue key={`composer-${state.id}`} thread={thread} state={state} actions={actions} />
    </div>
  );
}

function canRegenerate(last: Message | undefined, loading: boolean, queued: number) {
  return !loading && !queued && last?.role === "assistant" && !last.delivery;
}

function showLoading(last: Message | undefined, loading: boolean) {
  return loading && (last?.role !== "assistant" || !last.content);
}
