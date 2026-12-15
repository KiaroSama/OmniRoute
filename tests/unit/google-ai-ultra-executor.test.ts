/**
 * google-ai-ultra-hermes executor — the Interactions wire Hermes speaks.
 *
 * Pins the request translation (steps, system, skip-signature ahead of tools,
 * bare model ids), the non-stream response mapping and the SSE translation.
 * A fake fetch stands in for the upstream.
 */
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";

import { GoogleAiUltraExecutor } from "../../open-sse/executors/googleAiUltra.ts";
import { getActiveOnPersist } from "../../open-sse/services/tokenRefresh.ts";
import {
  getActiveProxyContext,
  isDirectFetchContext,
  runCommittedWithProxyContext,
  runWithDirectFetchContext,
} from "../../open-sse/utils/proxyFetch.ts";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const credentials = { accessToken: "at", providerSpecificData: {} };

type Captured = { url: string; body: Record<string, unknown> };

function stubFetch(respond: (captured: Captured) => Response) {
  const calls: Captured[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const captured = { url: String(url), body: JSON.parse(String(init.body)) };
    calls.push(captured);
    return respond(captured);
  }) as typeof fetch;
  return calls;
}

async function execute(body: Record<string, unknown>, stream = false) {
  const executor = new GoogleAiUltraExecutor();
  const result = await executor.execute({
    model: String(body.model ?? "gemini-4-hydrogen"),
    body,
    stream,
    credentials,
  });
  return result instanceof Response ? result : result.response;
}

test("refresh, persistence and inference stay on the selected Ultra account's route", async (t) => {
  const executor = new GoogleAiUltraExecutor();
  const proxy = { type: "http", host: "192.0.2.1", port: 8080 };
  const route = () => (isDirectFetchContext() ? "direct" : getActiveProxyContext());
  const events: unknown[] = [];
  t.mock.method(
    executor,
    "refreshCredentials",
    async ({ connectionId }: { connectionId?: string }) => {
      events.push(["refresh", connectionId, route()]);
      const patch = { accessToken: `new-${connectionId}`, refreshToken: `rotated-${connectionId}` };
      await getActiveOnPersist()?.(patch);
      return patch;
    }
  );
  globalThis.fetch = async (_, init) => {
    events.push(["fetch", new Headers(init?.headers).get("authorization"), route()]);
    return Response.json({ status: "completed", steps: [] });
  };
  const send = (connectionId: string, current: { accessToken?: string; expiresAt?: string }) =>
    executor.execute({
      model: "gemini-4-hydrogen",
      body: { messages: [] },
      stream: false,
      credentials: { connectionId, refreshToken: `fixture-${connectionId}`, ...current },
      onCredentialsRefreshed: (patch) => {
        events.push(["persist", connectionId, patch.refreshToken, route()]);
      },
    });
  await runCommittedWithProxyContext(proxy, async () => {
    await send("missing", {});
    await runWithDirectFetchContext(() =>
      send("expiring", { accessToken: "old", expiresAt: new Date(Date.now() + 1000).toISOString() })
    );
  });
  assert.deepEqual(events, [
    ["refresh", "missing", proxy],
    ["persist", "missing", "rotated-missing", proxy],
    ["fetch", "Bearer new-missing", proxy],
    ["refresh", "expiring", "direct"],
    ["persist", "expiring", "rotated-expiring", "direct"],
    ["fetch", "Bearer new-expiring", "direct"],
  ]);
});

test("a failed Ultra refresh never logs credential details or fetches without access", async (t) => {
  const executor = new GoogleAiUltraExecutor();
  const warnings: string[] = [];
  const calls = stubFetch(() => new Response(null, { status: 401 }));
  t.mock.method(executor, "refreshCredentials", async () => {
    throw new Error("fixture-private-detail");
  });
  const result = await executor.execute({
    model: "gemini-4-hydrogen",
    body: { messages: [] },
    stream: false,
    credentials: { refreshToken: "fixture-private-detail" },
    log: { warn: (_, message) => warnings.push(message) },
  });
  assert.ok(result instanceof Response);
  assert.equal(result.status, 401);
  assert.equal(calls.length, 0);
  assert.deepEqual(warnings, ["google-ai-ultra-hermes proactive refresh failed"]);
});

test("a tool-calling history opens with the skip signature and carries the steps", async () => {
  const calls = stubFetch(
    () =>
      new Response(JSON.stringify({ status: "completed", steps: [], usage: {} }), { status: 200 })
  );
  await execute({
    model: "gemini-4-hydrogen-high",
    messages: [
      { role: "system", content: "be brief" },
      {
        role: "assistant",
        content: "checking",
        tool_calls: [
          { id: "c1", type: "function", function: { name: "read", arguments: '{"p":"a"}' } },
        ],
      },
      { role: "tool", tool_call_id: "c1", name: "read", content: "done" },
      { role: "user", content: "and now?" },
    ],
    tools: [{ type: "function", function: { name: "read", parameters: { type: "object" } } }],
    max_tokens: 120,
    temperature: 0.5,
  });
  const sent = calls[0];
  assert.equal(
    sent.url,
    "https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota"
  );
  assert.equal(sent.body.model, "gemini-4-hydrogen", "the effort suffix never reaches the wire");
  assert.equal(sent.body.system_instruction, "be brief");
  assert.equal(sent.body.store, false);
  const generation = sent.body.generation_config as Record<string, unknown>;
  assert.equal(generation.max_output_tokens, 120);
  assert.equal(generation.thinking_level, "high");
  assert.equal("temperature" in generation, false, "Gemini 4 rejects sampling params");
  const steps = sent.body.input as Array<Record<string, unknown>>;
  assert.equal(steps[0].type, "thought");
  assert.equal(steps[0].signature, "skip_thought_signature_validator");
  assert.equal(steps[1].type, "model_output");
  assert.deepEqual(steps[2], {
    type: "function_call",
    id: "c1",
    name: "read",
    arguments: { p: "a" },
  });
  assert.deepEqual(steps[3], {
    type: "function_result",
    call_id: "c1",
    name: "read",
    result: "done",
  });
  assert.equal(steps[4].type, "user_input");
  assert.deepEqual(sent.body.tools, [
    { type: "function", name: "read", parameters: { type: "object" } },
  ]);
});

test("tool output containing a JSON list is text, not a list of media parts", async () => {
  const calls = stubFetch(() => Response.json({ status: "completed", steps: [], usage: {} }));
  const list = '  ["first", "second", null, {"value":3}]\n';
  await execute({
    messages: [
      { role: "tool", tool_call_id: "a", name: "list", content: list },
      { role: "tool", tool_call_id: "b", content: '[{"path":"a"}]' },
      { role: "function", tool_call_id: "c", content: "[]" },
      { role: "tool", tool_call_id: "d", content: '{"values":["first"]}' },
      { role: "tool", tool_call_id: "e", content: "{incomplete" },
    ],
  });
  assert.deepEqual(calls[0].body.input, [
    { type: "function_result", call_id: "a", name: "list", result: list },
    { type: "function_result", call_id: "b", result: '[{"path":"a"}]' },
    { type: "function_result", call_id: "c", result: "[]" },
    { type: "function_result", call_id: "d", result: { values: ["first"] } },
    { type: "function_result", call_id: "e", result: "{incomplete" },
  ]);
});

test("streamed replay keeps typed results and never sends string array members", async () => {
  const calls = stubFetch(() => new Response("data: [DONE]\n\n"));
  await execute(
    {
      messages: [
        { role: "tool", tool_call_id: "a", content: [{ type: "text", text: '["item"]' }] },
        { role: "tool", tool_call_id: "b", content: '[{"type":"text","text":"note"}]' },
        { role: "tool", tool_call_id: "c", content: '[{"type":"image","data":"AAAA"}]' },
        { role: "tool", tool_call_id: "d", content: '[{"type":"text","text":"ok"},"bad"]' },
      ],
    },
    true
  );
  assert.deepEqual(calls[0].body.input, [
    { type: "function_result", call_id: "a", result: '["item"]' },
    { type: "function_result", call_id: "b", result: [{ type: "text", text: "note" }] },
    { type: "function_result", call_id: "c", result: [{ type: "image", data: "AAAA" }] },
    { type: "function_result", call_id: "d", result: '[{"type":"text","text":"ok"},"bad"]' },
  ]);
});

test("tool replay preserves ordinary arrays as JSON text and inline image parts as media", async () => {
  const calls = stubFetch(() => Response.json({ status: "completed", steps: [], usage: {} }));
  const parts = [
    { type: "text", text: "snapshot" },
    { type: "image", data: "AAAA", mime_type: "image/png" },
  ];
  await execute({
    messages: [
      { role: "tool", tool_call_id: "list", content: ["one", "two"] },
      { role: "tool", tool_call_id: "direct", content: parts },
      { role: "tool", tool_call_id: "object", content: { files: ["a", "b"] } },
      {
        role: "tool",
        tool_call_id: "inline",
        content: [
          parts[0],
          { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
          { type: "image_url", image_url: { url: "https://example.test/ignored.png" } },
        ],
      },
    ],
  });
  assert.deepEqual(calls[0].body.input, [
    { type: "function_result", call_id: "list", result: '["one","two"]' },
    { type: "function_result", call_id: "direct", result: parts },
    { type: "function_result", call_id: "object", result: { files: ["a", "b"] } },
    {
      type: "function_result",
      call_id: "inline",
      result: [...parts, { type: "image", uri: "https://example.test/ignored.png" }],
    },
  ]);
});

test("data URLs and remote image URIs both reach the model", async () => {
  const calls = stubFetch(
    () =>
      new Response(JSON.stringify({ status: "completed", steps: [], usage: {} }), { status: 200 })
  );
  await execute({
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
          { type: "image_url", image_url: { url: "https://x/y.png" } },
        ],
      },
    ],
  });
  const steps = calls[0].body.input as Array<Record<string, unknown>>;
  assert.equal(steps[0].type, "user_input");
  assert.deepEqual(steps[0].content, [
    { type: "text", text: "look" },
    { type: "image", mime_type: "image/png", data: "AAAA" },
    { type: "image", uri: "https://x/y.png" },
  ]);
});

test("a completion maps steps back to an OpenAI message with reasoning and tool calls", async () => {
  stubFetch(
    () =>
      new Response(
        JSON.stringify({
          status: "completed",
          steps: [
            { type: "thought", signature: "s1", summary: [{ type: "text", text: "thinking" }] },
            { type: "model_output", content: [{ type: "text", text: "hello" }] },
            { type: "function_call", id: "c9", name: "read", arguments: { p: "b" } },
          ],
          usage: {
            total_input_tokens: 5,
            total_output_tokens: 7,
            total_thought_tokens: 3,
            total_tokens: 15,
          },
        }),
        { status: 200 }
      )
  );
  const response = await execute({ messages: [{ role: "user", content: "hi" }] });
  const payload = await response.json();
  assert.equal(payload.choices[0].message.content, "hello");
  assert.equal(payload.choices[0].message.reasoning_content, "thinking");
  assert.equal(payload.choices[0].finish_reason, "tool_calls");
  assert.equal(payload.choices[0].message.tool_calls[0].function.name, "read");
  assert.equal(payload.usage.completion_tokens, 10);
  assert.equal(payload.usage.completion_tokens_details.reasoning_tokens, 3);
  assert.equal(payload.usage.prompt_tokens_details?.cached_tokens, undefined);
});

test("a thought-only measurement retains the known output without claiming a complete count", async () => {
  stubFetch(() =>
    Response.json({
      status: "completed",
      steps: [{ type: "model_output", content: [{ type: "text", text: "ok" }] }],
      usage: { total_input_tokens: 100, total_thought_tokens: 5 },
    })
  );
  const { usage } = await (await execute({ messages: [{ role: "user", content: "hi" }] })).json();
  assert.equal(usage.completion_tokens, 5);
  assert.equal(usage.completion_tokens_details.reasoning_tokens, 5);
  assert.equal(usage.usage_evidence.output.source, "unknown");
  assert.equal(usage.usage_evidence.input.source, "reported");
});

for (const [label, last, expected] of [
  ["omitted", {}, 80],
  ["null", { total_cached_tokens: null }, 80],
  ["explicit miss", { total_cached_tokens: 0 }, 0],
  ["updated hit", { total_cached_tokens: 95 }, 95],
  ["invalid counter", { total_cached_tokens: -1 }, 80],
  ["conflicting raw counter", { total_cached_tokens: 110 }, 110],
] as const) {
  test(`Hermes merges partial usage checkpoints with a final ${label}`, async () => {
    const events = [
      { event_type: "interaction.status_update", usage: { total_input_tokens: 100 } },
      { event_type: "interaction.status_update", usage: { total_cached_tokens: 80 } },
      { event_type: "interaction.status_update", status: "in_progress" },
      {
        event_type: "interaction.completed",
        interaction: {
          status: "completed",
          usage: { ...last, total_output_tokens: 4, total_thought_tokens: 2, total_tokens: 106 },
        },
      },
    ];
    const sse = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
    stubFetch(() => new Response(sse, { headers: { "content-type": "text/event-stream" } }));
    const response = await execute({ messages: [{ role: "user", content: "hi" }] }, true);
    const line = (await response.text()).split("\n").find((row) => row.startsWith("data: {"));
    assert.ok(line);
    const { usage } = JSON.parse(line.slice(6));
    assert.equal(usage.prompt_tokens, 100);
    assert.equal(usage.prompt_tokens_details.cached_tokens, expected);
    assert.equal(usage.completion_tokens, 6);
    assert.equal(usage.total_tokens, 106);
  });
}

test("the stream translates steps to OpenAI chunks and finishes with usage", async () => {
  const events = [
    { event_type: "step.start", index: 0, step: { type: "thought", signature: "s1" } },
    {
      event_type: "step.delta",
      index: 0,
      delta: { type: "thought_summary", content: { type: "text", text: "hmm" } },
    },
    { event_type: "step.start", index: 1, step: { type: "model_output", content: [] } },
    { event_type: "step.delta", index: 1, delta: { type: "text", text: "hola" } },
    {
      event_type: "interaction.completed",
      interaction: {
        status: "completed",
        usage: { total_input_tokens: 2, total_output_tokens: 4, total_tokens: 6 },
      },
    },
  ];
  const sse = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  stubFetch(
    () =>
      new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })
  );
  const response = await execute({ messages: [{ role: "user", content: "hi" }] }, true);
  const text = await response.text();
  const chunks = text
    .split("\n\n")
    .filter((block) => block.startsWith("data: ") && block !== "data: [DONE]")
    .map((block) => JSON.parse(block.slice(6)));
  const reasoning = chunks.filter((chunk) => chunk.choices[0].delta.reasoning_content);
  assert.equal(reasoning.length, 1);
  assert.ok(chunks.some((chunk) => chunk.choices[0].delta.content === "hola"));
  const finish = chunks.at(-1);
  assert.equal(finish.choices[0].finish_reason, "stop");
  assert.equal(finish.usage.prompt_tokens, 2);
  assert.equal(finish.usage.prompt_tokens_details?.cached_tokens, undefined);
  assert.ok(text.endsWith("data: [DONE]\n\n"));
});

test("a streamed tool call becomes OpenAI tool_call deltas with its signature", async () => {
  const events = [
    {
      event_type: "step.start",
      index: 0,
      step: { type: "thought", signature: "skip_thought_signature_validator" },
    },
    {
      event_type: "step.start",
      index: 1,
      step: { type: "function_call", id: "c1", name: "read", arguments: {} },
    },
    { event_type: "step.delta", index: 1, delta: { type: "arguments_delta", arguments: '{"p":' } },
    { event_type: "step.delta", index: 1, delta: { type: "arguments_delta", arguments: '"a"}' } },
    {
      event_type: "interaction.completed",
      interaction: {
        status: "completed",
        usage: { total_input_tokens: 1, total_output_tokens: 2 },
      },
    },
  ];
  stubFetch(
    () =>
      new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })
  );
  const response = await execute({ messages: [{ role: "user", content: "go" }] }, true);
  const text = await response.text();
  const chunks = text
    .split("\n\n")
    .filter((block) => block.startsWith("data: ") && block !== "data: [DONE]")
    .map((block) => JSON.parse(block.slice(6)));
  const calls = chunks.filter((chunk) => chunk.choices[0].delta.tool_calls);
  assert.equal(
    calls[0].choices[0].delta.tool_calls[0].extra_content.google.thought_signature,
    "skip_thought_signature_validator"
  );
  assert.deepEqual(calls[0].choices[0].delta.tool_calls[0].function, {
    name: "read",
    arguments: "",
  });
  const args = calls
    .slice(1)
    .map((chunk) => chunk.choices[0].delta.tool_calls[0].function.arguments)
    .join("");
  assert.equal(args, '{"p":"a"}');
  assert.equal(chunks.at(-1).choices[0].finish_reason, "tool_calls");
});

test("an upstream error keeps its status and surfaces the message", async () => {
  stubFetch(
    () =>
      new Response(JSON.stringify({ error: { code: "too_many_requests", message: "slow down" } }), {
        status: 429,
      })
  );
  const response = await execute({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(response.status, 429);
  const payload = await response.json();
  assert.match(JSON.stringify(payload), /slow down/);
});

test("an unset effort takes the model's own default level", async () => {
  const calls = stubFetch(
    () =>
      new Response(JSON.stringify({ status: "completed", steps: [], usage: {} }), { status: 200 })
  );
  await execute({ model: "gemini-4-carbon", messages: [{ role: "user", content: "hi" }] });
  const generation = calls[0].body.generation_config as Record<string, unknown>;
  assert.equal(generation.thinking_level, "medium");
});

test("the caller's reasoning_effort wins on a bare model and is clamped to its levels", async () => {
  const calls = stubFetch(
    () =>
      new Response(JSON.stringify({ status: "completed", steps: [], usage: {} }), { status: 200 })
  );
  await execute({
    model: "gemini-flash-lite-latest",
    messages: [{ role: "user", content: "hi" }],
    reasoning_effort: "high",
  });
  const flash = calls[0].body.generation_config as Record<string, unknown>;
  assert.equal(flash.thinking_level, "high");

  // Never reset a high-effort request to the low default.
  await execute({
    model: "gemini-flash-lite-latest",
    messages: [{ role: "user", content: "hi" }],
    reasoning_effort: "xhigh",
  });
  const clamped = calls[1].body.generation_config as Record<string, unknown>;
  assert.equal(clamped.thinking_level, "high");
});

test("Claude effort reaches the effective Google thinking level and usage metadata", async () => {
  const { claudeToOpenAIRequest } =
    await import("../../open-sse/translator/request/claude-to-openai.ts");
  const { readReasoningEffort } = await import("../../src/lib/usage/reasoningEffort.ts");
  const calls = stubFetch(() => Response.json({ status: "completed", steps: [] }));
  for (const [model, effort, expected] of [
    ["gemini-4-carbon", "xhigh", "high"],
    ["gemini-4-neon", "max", "xhigh"],
    ["gemini-4-carbon", "max", "high"],
    ["gemini-4-neon", "minimal", "low"],
    ["gemini-4-neon", "medium", "medium"],
    ["gemini-4-neon-max", "low", "xhigh"],
  ]) {
    const body = claudeToOpenAIRequest(
      model,
      {
        messages: [{ role: "user", content: "hello" }],
        thinking: { type: "adaptive" },
        output_config: { effort },
      },
      false,
      { _provider: "google-ai-ultra-hermes", _targetFormat: "openai" }
    );
    assert.equal(body.reasoning_effort, effort);
    const result = await new GoogleAiUltraExecutor().execute({
      model,
      body,
      stream: false,
      credentials,
    });
    assert.ok(!(result instanceof Response));
    const wire = calls.at(-1)!.body;
    assert.equal((wire.generation_config as Record<string, unknown>).thinking_level, expected);
    assert.equal(readReasoningEffort(result.transformedBody, true), expected);
    assert.equal(wire.model, model.replace(/-max$/, ""));
  }
});

test("late system instructions leave the existing system and input steps byte-identical", async () => {
  const calls = stubFetch(() => Response.json({ status: "completed", steps: [] }));
  const messages = [
    { role: "system", content: "stable" },
    { role: "user", content: "initial" },
  ];
  await execute({ messages });
  await execute({
    messages: [
      ...messages,
      { role: "developer", content: "reminder" },
      { role: "user", content: "next" },
    ],
  });
  assert.equal(calls[1].body.system_instruction, "stable");
  const steps = calls[1].body.input as unknown[];
  assert.equal(JSON.stringify(steps.slice(0, 1)), JSON.stringify(calls[0].body.input));
  assert.deepEqual(steps[1], {
    type: "system_input",
    content: [{ type: "text", text: "reminder" }],
  });
});

test("user and tool media preserve inline PDF, audio, video, and remote images without local downloads", async () => {
  const calls = stubFetch(() => Response.json({ status: "completed", steps: [] }));
  const content = [
    { type: "file", file: { file_data: "data:application/pdf;base64,AAAA" } },
    { type: "input_file", file_data: "data:application/pdf;base64,BBBB" },
    { type: "image_url", image_url: { url: "data:audio/wav;base64,CCCC" } },
    { type: "video_url", video_url: { url: "data:video/mp4;base64,DDDD" } },
    { type: "image_url", image_url: { url: "http://example.test/picture" } },
  ];
  const expected = [
    { type: "document", mime_type: "application/pdf", data: "AAAA" },
    { type: "document", mime_type: "application/pdf", data: "BBBB" },
    { type: "audio", mime_type: "audio/wav", data: "CCCC" },
    { type: "video", mime_type: "video/mp4", data: "DDDD" },
    { type: "image", uri: "http://example.test/picture" },
  ];
  await execute({
    messages: [
      { role: "user", content },
      { role: "tool", tool_call_id: "media", content },
    ],
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body.input, [
    { type: "user_input", content: expected },
    { type: "function_result", call_id: "media", result: expected },
  ]);
});

test("native tool errors and typed media arrays preserve their result shape", async () => {
  const calls = stubFetch(() => Response.json({ status: "completed", steps: [] }));
  await execute({
    messages: [
      { role: "tool", tool_call_id: "failed", content: '[tool_error: true]\n{"problem":42}' },
      {
        role: "tool",
        tool_call_id: "typed",
        content: '[{"type":"image_url","image_url":{"url":"https://example.test/shot.png"}}]',
      },
      {
        role: "tool",
        tool_call_id: "text",
        content: [
          { type: "text", text: "one" },
          { type: "text", text: "two" },
        ],
      },
    ],
  });
  assert.deepEqual(calls[0].body.input, [
    { type: "function_result", call_id: "failed", result: { problem: 42 }, is_error: true },
    {
      type: "function_result",
      call_id: "typed",
      result: [{ type: "image", uri: "https://example.test/shot.png" }],
    },
    { type: "function_result", call_id: "text", result: "one\ntwo" },
  ]);
});

test("malformed, cancelled and truncated streams never report a successful completion", async () => {
  for (const event of [
    "data: [DONE]\n\n",
    "data: not-json\n\n",
    'data: {"event_type":"interaction.status_update","status":"cancelled"}\n\n',
    'data: {"event_type":"error","error":{"message":"interrupted"}}\n\n',
    'data: {"event_type":"interaction.completed","interaction":{"status":"failed"}}\n\n',
  ]) {
    stubFetch(() => new Response(event));
    const body = await (await execute({ messages: [] }, true)).text();
    assert.match(body, /"error":/);
    assert.doesNotMatch(body, /"finish_reason":"stop"/);
    assert.equal(body.match(/\[DONE\]/g)?.length, 1);
  }
  for (const failed of [{ status: "cancelled" }, { status: "failed" }, {}]) {
    stubFetch(() => Response.json(failed));
    assert.equal((await execute({ messages: [] })).status, 502);
  }
});

test("streaming forwards tool choices and requests argument deltas", async () => {
  const calls = stubFetch(
    () =>
      new Response(
        'data: {"event_type":"interaction.completed","interaction":{"status":"completed"}}\n\n'
      )
  );
  const tools = [
    { type: "function", function: { name: "inspect", parameters: { type: "object" } } },
  ];
  for (const [choice, expected] of [
    ["any", { mode: "any" }],
    ["required", { mode: "any" }],
    ["none", { mode: "none" }],
    [
      { type: "function", function: { name: "inspect" } },
      { mode: "any", tools: ["inspect"] },
    ],
  ]) {
    const response = await execute({ messages: [], tools, tool_choice: choice }, true);
    await response.text();
    const config = calls.at(-1)!.body.generation_config as Record<string, unknown>;
    assert.deepEqual(config.tool_choice, { allowed_tools: expected });
    assert.equal(config.stream_function_call_arguments, true);
  }
  assert.equal(calls.length, 4);
});

test("sequential-only callers accept one tool and fail explicitly on a second", async () => {
  const body = { messages: [], parallel_tool_calls: false };
  for (const count of [1, 2]) {
    const steps = Array.from({ length: count }, (_, i) => ({
      type: "function_call",
      id: `fixture-${i}`,
      name: "inspect",
      arguments: {},
    }));
    stubFetch(() => Response.json({ status: "completed", steps }));
    assert.equal((await execute(body)).status, count === 1 ? 200 : 502);
    const events = [
      ...steps.map((step, index) => ({ event_type: "step.start", index, step })),
      { event_type: "interaction.completed", interaction: { status: "completed" } },
    ];
    stubFetch(
      () => new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""))
    );
    const text = await (await execute(body, true)).text();
    if (count === 1) assert.match(text, /"finish_reason":"tool_calls"/);
    else {
      assert.match(text, /"error":/);
      assert.doesNotMatch(text, /fixture-1|"finish_reason":"tool_calls"/);
    }
  }
});

test("a continuation checkpoint cannot end as a normal stop or expose a continuation token", async () => {
  const checkpoint = {
    event_type: "interaction.status_update",
    status: "requires_continuation",
    continuation_token: "private-checkpoint",
  };
  stubFetch(() => new Response(`data: ${JSON.stringify(checkpoint)}\n\n`));
  const body = await (await execute({ messages: [] }, true)).text();
  assert.match(body, /"finish_reason":"length"/);
  assert.doesNotMatch(body, /private-checkpoint|"finish_reason":"stop"/);
});
