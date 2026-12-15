import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const dir = mkdtempSync(join(tmpdir(), "hermes-signature-"));
process.env.DATA_DIR = dir;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";
const { GoogleAiUltraExecutor } = await import("../../open-sse/executors/googleAiUltra.ts");
const { resetDbInstance } = await import("../../src/lib/db/core.ts");
const {
  clearGeminiThoughtSignatureMemoryForTests,
  getGeminiThoughtSignature,
  buildGeminiThoughtSignatureKey,
  scopeGeminiThoughtSignatureNamespace,
} = await import("../../open-sse/services/geminiThoughtSignatureStore.ts");
const { DEFAULT_THINKING_CLAUDE_SIGNATURE } =
  await import("../../open-sse/config/defaultThinkingSignature.ts");
const model = "gemini-4-neon";
const skipped = "skip_thought_signature_validator";
const key = (id: string) =>
  buildGeminiThoughtSignatureKey(scopeGeminiThoughtSignatureNamespace("one", model), id);
const executor = new GoogleAiUltraExecutor();
const execute = async (messages: unknown[], stream = false, connectionId = "one") => {
  const result = await executor.execute({
    model,
    body: { messages },
    stream,
    credentials: { accessToken: "fixture", connectionId },
  });
  return result instanceof Response ? result : result.response;
};
const call = (id: string) => ({
  id,
  type: "function",
  function: { name: "inspect", arguments: "{}" },
});
const history = (id: string) => [
  { role: "assistant", tool_calls: [call(id)] },
  { role: "tool", tool_call_id: id, content: "ok" },
];

test.after(() => {
  resetDbInstance();
  rmSync(dir, { recursive: true, force: true });
});

test("stateless Claude replay recovers the ordered signed steps, even after the memory cache is cleared", async (t) => {
  const wire: Array<Array<Record<string, unknown>>> = [];
  const steps = [
    { type: "thought", signature: "thought-one" },
    { type: "thought", signature: "thought-two" },
    { type: "function_call", id: "multi", name: "inspect", arguments: {} },
  ];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    wire.push(JSON.parse(String(init.body)).input);
    return Response.json({ status: "completed", steps: wire.length === 1 ? steps : [] });
  });
  await execute([{ role: "user", content: "question" }]);
  clearGeminiThoughtSignatureMemoryForTests();
  assert.equal(getGeminiThoughtSignature(key("multi")), "gaip1:thought-one,thought-two:");
  await execute(history("multi"));
  assert.deepEqual(wire[1].slice(0, 3), steps);
  await execute(
    [
      {
        role: "assistant",
        tool_calls: [
          { ...call("multi"), extra_content: { google: { thought_signature: "thought-one" } } },
        ],
      },
    ],
    false,
    "two"
  );
  assert.equal(wire[2][0].signature, skipped);
  await execute([
    {
      role: "assistant",
      tool_calls: [
        {
          ...call("unknown"),
          extra_content: { google: { thought_signature: DEFAULT_THINKING_CLAUDE_SIGNATURE } },
        },
      ],
    },
  ]);
  assert.equal(wire[3][0].signature, skipped);
});

test("parallel streamed calls recover the thought delta and serialize empty and chunked arguments once", async (t) => {
  const events = [
    { event_type: "step.start", index: 0, step: { type: "thought", signature: skipped } },
    {
      event_type: "step.delta",
      index: 0,
      delta: { type: "thought_signature", signature: "real-sse" },
    },
    {
      event_type: "step.start",
      index: 1,
      step: { type: "function_call", id: "first", name: "inspect", arguments: {} },
    },
    {
      event_type: "step.start",
      index: 2,
      step: { type: "function_call", id: "second", name: "inspect", arguments: {} },
    },
    {
      event_type: "step.delta",
      index: 2,
      delta: { type: "arguments_delta", arguments: '{"value":' },
    },
    { event_type: "step.delta", index: 2, delta: { type: "arguments_delta", arguments: "2}" } },
    { event_type: "step.stop", index: 2 },
    { event_type: "interaction.completed", interaction: { status: "completed" } },
  ];
  const wire: Array<Array<Record<string, unknown>>> = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    wire.push(body.input);
    return body.stream
      ? new Response(events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join(""))
      : Response.json({ status: "completed", steps: [] });
  });
  const response = await execute([], true);
  const chunks = (await response.text())
    .split("\n\n")
    .filter((line) => line && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice(6)).choices[0]);
  const args = ["", ""];
  for (const chunk of chunks)
    for (const item of chunk.delta.tool_calls ?? []) args[item.index] += item.function.arguments;
  assert.deepEqual(args, ["{}", '{"value":2}']);
  assert.equal(chunks.at(-1).finish_reason, "tool_calls");
  await execute([{ role: "assistant", tool_calls: [call("first"), call("second")] }]);
  assert.deepEqual(
    wire[1].map(({ type }) => type),
    ["thought", "function_call", "function_call"]
  );
  assert.equal(wire[1][0].signature, "real-sse");
  await execute(history("second"));
  assert.equal(wire[2][0].signature, "real-sse");
  await execute(history("unrelated"));
  assert.equal(wire[3][0].signature, skipped);
});

test("a call-specific signature stays on the matching call only", async (t) => {
  const wire: Array<Array<Record<string, unknown>>> = [];
  const steps = [
    { type: "thought", signature: "shared" },
    { type: "function_call", id: "signed", name: "inspect", arguments: {}, signature: "own" },
    { type: "function_call", id: "sibling", name: "inspect", arguments: {} },
  ];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    wire.push(JSON.parse(String(init.body)).input);
    return Response.json({ status: "completed", steps: wire.length === 1 ? steps : [] });
  });
  await execute([]);
  await execute([{ role: "assistant", tool_calls: [call("signed"), call("sibling")] }]);
  assert.deepEqual(wire[1], steps);
});

test("no placeholder or failed response can poison a later signed turn", async (t) => {
  for (const [status, signature] of [
    ["completed", skipped],
    ["failed", "not-committed"],
  ]) {
    const mock = t.mock.method(globalThis, "fetch", async () =>
      Response.json({
        status,
        steps: [
          { type: "thought", signature },
          { type: "function_call", name: "inspect", id: "invalid", arguments: {} },
        ],
      })
    );
    await execute([]);
    assert.equal(getGeminiThoughtSignature(key("invalid")), null);
    mock.mock.restore();
  }
});
