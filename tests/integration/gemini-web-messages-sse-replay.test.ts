import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createChatPipelineHarness } from "./_chatPipelineHarness.ts";

test("Gemini Messages retries keep completed SSE tool IDs and isolate callers and connections", async (t) => {
  const harness = await createChatPipelineHarness("gemini-messages-sse-replay");
  t.after(() => harness.cleanup());
  const { POST } = await import("../../src/app/api/v1/messages/route.ts");
  const { GeminiWebExecutor, buildGeminiToolResponse } =
    await import("../../open-sse/executors/gemini-web.ts");
  const { createSafeAbortError } =
    await import("../../open-sse/handlers/chatCore/streamErrorResult.ts");
  const primary = await harness.seedConnection("gemini-web", { name: "primary fixture" });
  const secondary = await harness.seedConnection("gemini-web", { name: "secondary fixture" });
  const caller = await harness.seedApiKey({ name: "primary caller" });
  const otherCaller = await harness.seedApiKey({ name: "other caller" });
  const privateCaller = await harness.seedApiKey({ name: "private caller", noLog: true });
  const generations: Array<string | undefined> = [];
  let enteredAdapter: (() => void) | undefined;

  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected network request in the Gemini fixture");
  });
  t.mock.method(
    GeminiWebExecutor.prototype,
    "execute",
    async ({ body, stream, model, credentials, signal }) => {
      generations.push(credentials.connectionId);
      if (enteredAdapter && signal) {
        const notify = enteredAdapter;
        enteredAdapter = undefined;
        notify();
        if (!signal.aborted) await once(signal, "abort");
        throw createSafeAbortError();
      }

      return {
        response: await buildGeminiToolResponse(
          '<tool>{"name":"lookup","arguments":{"path":"first.txt"}}</tool>',
          body.tools,
          Boolean(stream),
          model,
          `fixture-${generations.length}`,
          123
        ),
        url: "https://gemini.google.com/app",
        headers: {},
        transformedBody: body,
      };
    }
  );

  function send({
    key = "turn-1",
    session = "session-a",
    routingSession = "project-a",
    apiKey = caller.key,
    connection = primary.id,
    prompt = "Look up first.txt",
    signal,
  }: {
    key?: string | null;
    session?: string;
    routingSession?: string;
    apiKey?: string | null;
    connection?: string;
    prompt?: string;
    signal?: AbortSignal;
  } = {}) {
    const headers: Record<string, string> = {
      "anthropic-version": "2023-06-01",
      "x-omniroute-connection": connection,
      "x-omniroute-session-id": session,
      "x-session-id": routingSession,
    };
    if (key) headers["Idempotency-Key"] = key;
    const request = harness.buildRequest({
      url: "http://localhost/v1/messages",
      authKey: apiKey,
      headers,
      body: {
        model: "gweb/gemini-3.1-pro",
        max_tokens: 128,
        stream: true,
        messages: [{ role: "user", content: prompt }],
        tools: [{ name: "lookup", input_schema: { type: "object" } }],
      },
    });
    return POST(signal ? new Request(request, { signal }) : request, {});
  }

  async function completed(response: Response) {
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
    const wire = await response.text();
    assert.match(wire, /"type":"tool_use","id":"[^"]+"/);
    assert.match(wire, /"stop_reason":"tool_use"/);
    assert.match(wire, /"type":"message_stop"/);
    return wire;
  }

  const original = await completed(await send());
  const replay = await send();
  assert.equal(await completed(replay), original);
  assert.equal(replay.headers.get("X-OmniRoute-Idempotent"), "true");
  assert.deepEqual(generations, [primary.id]);

  for (const variant of [
    { session: "session-b" },
    { routingSession: "project-b" },
    { apiKey: otherCaller.key },
    { connection: secondary.id },
    { prompt: "Look up another file" },
    { key: "turn-2" },
  ]) {
    const count = generations.length;
    const response = await send(variant);
    assert.notEqual(await completed(response), original);
    assert.equal(response.headers.get("X-OmniRoute-Idempotent"), null);
    assert.equal(generations.length, count + 1);
    assert.equal(generations.at(-1), variant.connection ?? primary.id);
  }

  for (const variant of [{ apiKey: privateCaller.key }, { apiKey: null }, { key: null }]) {
    const count = generations.length;
    await completed(await send(variant));
    const repeated = await send(variant);
    await completed(repeated);
    assert.equal(repeated.headers.get("X-OmniRoute-Idempotent"), null);
    assert.equal(generations.length, count + 2);
  }

  const abort = new AbortController();
  const started = new Promise<void>((resolve) => {
    enteredAdapter = resolve;
  });
  const aborted = send({ key: "aborted-turn", signal: abort.signal });
  await started;
  abort.abort();
  const earlyResponse = await aborted;
  assert.doesNotMatch(await earlyResponse.text(), /"type":"tool_use"/);
  const count = generations.length;
  const retried = await send({ key: "aborted-turn" });
  await completed(retried);
  assert.equal(retried.headers.get("X-OmniRoute-Idempotent"), null);
  assert.equal(generations.length, count + 1);
});
