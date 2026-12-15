import { inheritModelAvailabilityEvidence } from "../../services/modelAvailabilityEvidence.ts";
import { retainOrchestrationAttemptResponse } from "../../services/orchestrationRequest.ts";
import type { HttpAttemptSelection } from "../../utils/providerHttpAttempts.ts";
/**
 * Flush-empty-retry loop, extracted from chatCore so the credential swap
 * and its rollback live in one place (#14715).
 *
 * The loop retries an empty upstream turn on a different connection. The
 * original connection must survive a retry that is rejected: the caller
 * keeps the original response in that case, so later usage, call-log, and
 * rate-limit writes have to stay on the connection that produced it.
 */
import { getProviderCredentials as defaultGetProviderCredentials } from "@/sse/services/auth";
import { resolveAssignedConnectionDecision } from "../../services/connectionProxyFetch.ts";
import { proxyConfigToUrl } from "../../utils/proxyDispatcher.ts";
import {
  currentAppliedProxySink,
  isAccountProxyLevel,
  runWithAppliedProxyCapture,
  runWithDirectFetchContext,
  runWithoutProxyContext,
  runWithProxyContext,
} from "../../utils/proxyFetch.ts";
import { convertJsonBodyWithinCap } from "./jsonBodyToSse.ts";
import { ensureStreamReadiness } from "../../utils/streamReadiness.ts";
import {
  formatBufferedVerdictLog,
  judgeBufferedTurn,
  readBoundedResponseOutcome,
  FLUSH_EMPTY_RETRY_MAX_BYTES,
  pickEmptyTurnRetryCredentials,
  swapCredentialsInPlace,
  usesAccountRetryRoute,
  type RetryRouting,
} from "../../utils/emptyTurnRetry.ts";
import { noteBufferedVerdictOutcome } from "./emptyTurnResilienceNotes.ts";
import { hasTrustedEmptyTurn } from "../../utils/emptyTurnPolicy.ts";
import { recordEmptyTurn } from "../../utils/emptyTurnStats.ts";
import { STREAM_RECOVERY } from "../../config/constants.ts";

type LoggerLike = {
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  debug?: (...args: unknown[]) => void;
} | null;

type Verdict = ReturnType<typeof judgeBufferedTurn>;

export interface EmptyTurnRetryDeps {
  upstreamHttpSelection?: HttpAttemptSelection | null;
  providerResponse: Response;
  credentials: Record<string, unknown>;
  provider: string;
  currentModel: string;
  model: string;
  targetFormat: string;
  clientResponseFormat: string;
  /** Re-read on every iteration: the client can disconnect between retries. */
  isAborted: () => boolean;
  signal?: AbortSignal;
  timeoutMs: number;
  maxTimeoutMs: number;
  maxRetries?: number;
  translatedBody: unknown;
  /** The body already captured for the original request; returned unchanged when no retry is adopted. */
  finalBody: unknown;
  providerUrl: string;
  providerHeaders: Record<string, string>;
  correlationId: string | null;
  traceId: string | null;
  log: LoggerLike;
  getProviderCredentials?: typeof defaultGetProviderCredentials;
  /**
   * Routing constraints of the original selection (#14715): a managed lease or a
   * pinned connection replays itself, and the key's connection allowlist bounds
   * the retry. Absent = no constraint (the connection that served the turn is
   * still excluded first).
   */
  routing?: RetryRouting;
  executeProviderRequest: (model: string, allowDedup: boolean) => Promise<unknown>;
  noteOutcome?: typeof noteBufferedVerdictOutcome;
  logTargetRequest: (url: string, headers: Record<string, string>, body: unknown) => void;
  captureBody: (body: unknown) => unknown;
}

export interface EmptyTurnRetryResult {
  upstreamHttpSelection?: HttpAttemptSelection | null;
  providerResponse: Response;
  finalBody: unknown;
  adopted: boolean;
}

export async function runEmptyTurnRetryLoop(
  deps: EmptyTurnRetryDeps
): Promise<EmptyTurnRetryResult> {
  const maxRetries = deps.maxRetries ?? STREAM_RECOVERY.EMPTY_TURN_RETRY_MAX;
  const note = deps.noteOutcome ?? noteBufferedVerdictOutcome;
  // Named `getProviderCredentials` so the hard-session-lease inventory still sees this call site.
  const getProviderCredentials = deps.getProviderCredentials ?? defaultGetProviderCredentials;
  let providerResponse = deps.providerResponse;
  let upstreamHttpSelection = deps.upstreamHttpSelection ?? null;
  let finalBody: unknown = deps.finalBody;
  let adopted = false;
  const routes = usesAccountRetryRoute(deps.provider)
    ? {
        originalId: deps.credentials.connectionId,
        originalProxy: currentAppliedProxySink()?.proxy ?? null,
        decisions: new Map<string, RetryDecision>(),
      }
    : null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const read = await readBoundedResponseOutcome(
      providerResponse,
      FLUSH_EMPTY_RETRY_MAX_BYTES,
      deps.timeoutMs
    );
    const verdict: Verdict =
      read.kind === "text" && !deps.isAborted() && hasTrustedEmptyTurn(providerResponse)
        ? { kind: "pass", why: "native execution completed normally" }
        : judgeBufferedTurn(read, deps.targetFormat, deps.clientResponseFormat, deps.isAborted());
    if (verdict.kind === "pass") {
      notePass(deps, note, verdict);
      break;
    }
    // Use the model ID threaded into the SSE transform for both counters.
    recordEmptyTurn({ model: deps.model, source: "buffered_retry" });
    if (attempt >= maxRetries) {
      noteBudgetExhausted(deps, note, verdict);
      break;
    }
    const adoptedRetry = await attemptRetry(
      deps,
      providerResponse,
      getProviderCredentials,
      note,
      verdict,
      routes,
      read.kind === "text"
    );
    if (!adoptedRetry) break;
    providerResponse = adoptedRetry.response;
    upstreamHttpSelection = adoptedRetry.upstreamHttpSelection ?? null;
    finalBody = adoptedRetry.body;
    adopted = true;
  }

  return { providerResponse, finalBody, adopted, upstreamHttpSelection };
}

function notePass(
  deps: EmptyTurnRetryDeps,
  note: typeof noteBufferedVerdictOutcome,
  verdict: Verdict
): void {
  const line = formatBufferedVerdictLog(verdict, deps.correlationId ?? "", deps.traceId ?? "");
  deps.log?.[line.level]?.("FLUSH_EMPTY_RETRY", line.line);
  note(verdict, null, false);
}

function noteBudgetExhausted(
  deps: EmptyTurnRetryDeps,
  note: typeof noteBufferedVerdictOutcome,
  verdict: Verdict
): void {
  deps.log?.warn?.("FLUSH_EMPTY_RETRY", "retry budget exhausted, falling back to current behavior");
  note(verdict, null, true);
}

interface AdoptedRetry {
  upstreamHttpSelection?: HttpAttemptSelection | null;
  response: Response;
  body: unknown;
}

type RetryDecision = Awaited<ReturnType<typeof resolveAssignedConnectionDecision>>;

interface RetryRoutes {
  originalId: unknown;
  originalProxy: unknown;
  decisions: Map<string, RetryDecision>;
}

async function resolveRetryRoute(
  deps: EmptyTurnRetryDeps,
  routes: RetryRoutes,
  connectionId: string
): Promise<RetryDecision | null> {
  const cached = routes.decisions.get(connectionId);
  if (cached) return cached;
  try {
    const decision = await resolveAssignedConnectionDecision(
      connectionId,
      deps.routing?.apiKey?.id,
      deps.provider,
      { comboName: deps.routing?.comboName, sessionKey: deps.routing?.sessionKey }
    );
    const unassigned = decision.level === "direct" && decision.proxy == null;
    if (!decision.directBy && !unassigned && !proxyConfigToUrl(decision.proxy)) {
      deps.log?.warn?.("FLUSH_EMPTY_RETRY", "invalid retry route");
      return null;
    }
    routes.decisions.set(connectionId, decision);
    return decision;
  } catch {
    deps.log?.warn?.("FLUSH_EMPTY_RETRY", "retry route unavailable");
    return null;
  }
}

async function attemptRetry(
  deps: EmptyTurnRetryDeps,
  currentResponse: Response,
  getProviderCredentials: typeof defaultGetProviderCredentials,
  note: typeof noteBufferedVerdictOutcome,
  verdict: Verdict,
  routes: RetryRoutes | null,
  drained: boolean
): Promise<AdoptedRetry | null> {
  deps.log?.warn?.(
    "FLUSH_EMPTY_RETRY",
    `${"reason" in verdict ? verdict.reason : "empty turn"}, bounded retry through the normal credential path`
  );
  note(
    verdict,
    { level: "warn", line: "reason" in verdict ? verdict.reason : "empty turn" },
    false
  );

  // A direct getProviderCredentials call (not a bare reference) keeps this site in the
  // hard-session-lease inventory; the retry is fenced by executeProviderRequest().
  let commitAffinity: (() => Promise<void>) | undefined;
  const nextCreds = await pickEmptyTurnRetryCredentials(
    (provider, exclude, allowed, model, options) => {
      // A fallback pick must not inherit a plan from a failed first selection.
      commitAffinity = undefined;
      return getProviderCredentials(provider, exclude, allowed, model, {
        ...options,
        deferSessionAffinity: (commit) => {
          commitAffinity = commit;
        },
      });
    },
    {
      ...(deps.routing ?? { leased: false, forcedConnectionId: null, apiKey: null }),
      provider: deps.provider,
      model: deps.currentModel,
      current: deps.credentials,
    }
  );
  if (!nextCreds?.connectionId) return null;

  const retryConnectionId = String(nextCreds.connectionId);
  // The outer context always belongs to the first account, even after a retry was adopted.
  const decision =
    routes && retryConnectionId !== routes.originalId
      ? await resolveRetryRoute(deps, routes, retryConnectionId)
      : undefined;
  if (decision === null || deps.isAborted()) return null;

  const sink = routes && currentAppliedProxySink();
  const retrySink = sink && {
    ...sink,
    proxy: decision ? (decision.proxy ?? null) : routes?.originalProxy,
    retryRoute: decision,
  };
  const restore = swapCredentialsInPlace(deps.credentials, nextCreds);
  let prepared: AdoptedRetry | null = null;
  try {
    // Release a stalled stream's slot before redispatch. A drained response is still readable.
    if (!drained) void currentResponse.body?.cancel().catch(() => {});
    const run = () => runRetryRequest(deps, decision);
    prepared = await (retrySink ? runWithAppliedProxyCapture(retrySink, run) : run());
    if (prepared && drained) void currentResponse.body?.cancel().catch(() => {});
    if (prepared && sink && retrySink) Object.assign(sink, retrySink);
    if (prepared && commitAffinity) {
      try {
        await commitAffinity();
      } catch {
        deps.log?.warn?.("FLUSH_EMPTY_RETRY", "could not save retry session affinity");
      }
    }
    return prepared;
  } finally {
    if (!prepared) restore();
  }
}

async function prepareRetryStream(
  deps: EmptyTurnRetryDeps,
  response: Response
): Promise<Response | null> {
  const context = { log: deps.log, provider: deps.provider, model: deps.model };
  let candidate = response;
  try {
    candidate = (await convertJsonBodyWithinCap(response, context)).response;
    if (candidate.ok && !deps.isAborted()) {
      const ready = await ensureStreamReadiness(candidate, {
        ...context,
        timeoutMs: deps.timeoutMs,
        maxTimeoutMs: deps.maxTimeoutMs,
        signal: deps.signal,
      });
      candidate = ready.response;
      if (ready.ok && !deps.isAborted()) return candidate;
    }
  } catch {
    deps.log?.warn?.("FLUSH_EMPTY_RETRY", "could not prepare retry stream");
  }
  void candidate.body?.cancel().catch(() => {});
  return null;
}

async function runRetryRequest(
  deps: EmptyTurnRetryDeps,
  decision?: RetryDecision
): Promise<AdoptedRetry | null> {
  const dispatch = () => deps.executeProviderRequest(deps.currentModel, false);
  let retryResult: unknown;
  try {
    if (!decision) retryResult = await dispatch();
    else if (decision.directBy) retryResult = await runWithDirectFetchContext(dispatch);
    else if (decision.proxy == null) retryResult = await runWithoutProxyContext(dispatch);
    else {
      retryResult = await runWithProxyContext(decision.proxy, dispatch, {
        accountPinned:
          deps.provider === "google-ai-ultra-hermes" && isAccountProxyLevel(decision.level),
        // A racing probe must not roll back shared credentials while dispatch still reads them.
        noFastFail: true,
      });
    }
  } catch {
    deps.log?.warn?.("FLUSH_EMPTY_RETRY", "retry dispatch failed");
    return null;
  }
  const retryResponse = (retryResult as { response?: Response })?.response;
  if (!retryResponse?.ok || !retryResponse.body || deps.isAborted()) {
    void retryResponse?.body?.cancel().catch(() => {});
    return null;
  }
  const preparedStream = await prepareRetryStream(deps, retryResponse);
  if (!preparedStream) return null;
  const body = deps.captureBody(
    (retryResult as { transformedBody?: unknown })?.transformedBody ?? deps.translatedBody
  );
  deps.logTargetRequest(deps.providerUrl, deps.providerHeaders, body);
  retainOrchestrationAttemptResponse(retryResponse, preparedStream);
  return {
    response: inheritModelAvailabilityEvidence(retryResponse, preparedStream),
    body,
    upstreamHttpSelection:
      (retryResult as { upstreamHttpSelection?: HttpAttemptSelection | null })
        ?.upstreamHttpSelection ?? null,
  };
}
