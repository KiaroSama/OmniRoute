import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ChatGptWebBrowserTurnRequest } from "../../open-sse/utils/chatgptWebBrowserSession.ts";
import { createChatPipelineHarness } from "./_chatPipelineHarness.ts";

const harness = await createChatPipelineHarness("chatgpt-web-prompt-compaction");
const { POST } = await import("../../src/app/api/v1/chat/completions/route.ts");
const { ChatGptWebExecutor } = await import("../../open-sse/executors/chatgpt-web.ts");
const { applyCorsHeaders } = await import("../../src/server/cors/origins.ts");

const MODEL = "chatgpt-web/gpt-6";
const COMPACTION_HEADER = "X-OmniRoute-Prepared-Prompt-Compacted";
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test.beforeEach(async () => {
  await harness.resetStorage();
  await harness.settingsDb.updateSettings({ requestRetry: 0, maxRetryIntervalSec: 0 });
});

test.after(async () => harness.cleanup());

async function installBrowserFixture(t: TestContext) {
  const connection = await harness.seedConnection("chatgpt-web", {
    apiKey: JSON.stringify({ cookies: [], origins: [] }),
  });
  const turns: ChatGptWebBrowserTurnRequest[] = [];
  const fixture = new ChatGptWebExecutor({
    createSession: async ({ connectionId }) => {
      assert.equal(connectionId, connection.id);
      return {
        url: () => "https://chatgpt.com/?temporary-chat=true",
        start: async () => async () => {},
        submitPrompt: async () => {},
      };
    },
    runTurn: async (_session, request) => {
      turns.push(request);
      return {
        conversationId: "fixture-conversation",
        turnExchangeId: "fixture-turn",
        text: "Controlled response.",
        status: "finished_successfully",
        endTurn: true,
      };
    },
  });

  const execute = ChatGptWebExecutor.prototype.execute;
  t.mock.method(ChatGptWebExecutor.prototype, "execute", (input) => execute.call(fixture, input));
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("This browser fixture cannot make network requests");
  });
  return turns;
}

function send(body: Record<string, unknown>, headers?: Record<string, string>) {
  return POST(harness.buildRequest({ body: { model: MODEL, ...body }, headers }));
}

function longHistory() {
  const middleTurns = Array.from({ length: 34 }, (_, index) => {
    const text = `HISTORY-${index} ${"متن آزمایشی راست‌به‌چپ 🧪 ".repeat(65)}`;
    return {
      role: index % 2 === 0 ? "assistant" : "user",
      content:
        index === 1
          ? [
              { type: "text", text },
              { type: "image_url", image_url: { url: `data:image/png;base64,${PNG}` } },
            ]
          : text,
    };
  });
  return [
    { role: "user", content: "ORIGINAL-TASK آزمایش" },
    ...middleTurns,
    { role: "user", content: "LATEST-QUESTION دربارهٔ تصویر قبلی؟ 🧪" },
  ];
}

test("JSON and SSE report when the selected ChatGPT Web prompt omits older text", async (t) => {
  const turns = await installBrowserFixture(t);
  const messages = longHistory();

  for (const stream of [false, true]) {
    const response = await send({ messages, stream });
    const body = await response.text();
    assert.equal(response.status, 200, body);
    assert.match(body, /Controlled response\./);
    const turn = turns.at(-1);
    assert.ok(turn);
    assert.ok(turn.prompt.length <= 24_000);
    assert.match(turn.prompt, /ORIGINAL-TASK آزمایش/);
    assert.match(turn.prompt, /LATEST-QUESTION دربارهٔ تصویر قبلی؟ 🧪/);
    assert.doesNotMatch(turn.prompt, /HISTORY-1 /);
    assert.equal(turn.attachments?.length, 1);
    assert.equal(turn.attachments[0].mimeType, "image/png");
    assert.deepEqual(turn.attachments[0].data, Buffer.from(PNG, "base64"));
    assert.equal(response.headers.get(COMPACTION_HEADER), "true");
    if (stream) assert.match(body, /data: \[DONE\]/);
  }
  assert.equal(turns.length, 2);
});

test("unmodified and rejected requests do not report compaction", async (t) => {
  const turns = await installBrowserFixture(t);
  const response = await send({ messages: [{ role: "user", content: "Keep the prompt intact." }] });
  assert.equal(response.status, 200, await response.text());
  assert.equal(response.headers.get(COMPACTION_HEADER), null);
  assert.equal(turns[0]?.prompt, "Keep the prompt intact.");

  const oversized = await send({ messages: [{ role: "user", content: "x".repeat(24_001) }] });
  const body = await oversized.text();
  assert.equal(oversized.status, 400, body);
  assert.match(body, /prompt is too large/);
  assert.equal(oversized.headers.get(COMPACTION_HEADER), null);
  assert.equal(turns.length, 1);
});

test("an idempotency replay does not report a new prepared prompt", async (t) => {
  const turns = await installBrowserFixture(t);
  const body = { messages: longHistory(), stream: false };
  const headers = { "Idempotency-Key": "chatgpt-web-compaction-fixture" };
  const executed = await send(body, headers);
  assert.equal(executed.status, 200, await executed.text());
  assert.equal(executed.headers.get(COMPACTION_HEADER), "true");

  const replay = await send(body, headers);
  assert.equal(replay.status, 200, await replay.text());
  assert.equal(replay.headers.get("X-OmniRoute-Idempotent"), "true");
  assert.equal(replay.headers.get(COMPACTION_HEADER), null);
  assert.equal(turns.length, 1);
});

test("another provider cannot spoof the compaction header on JSON or SSE", async (t) => {
  await harness.seedConnection("openai");
  const mock = t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      assert.equal(new URL(request.url).pathname, "/v1/chat/completions");
      const { stream } = await request.json();
      if (!stream) {
        const response = harness.buildOpenAIResponse("Other provider response.");
        response.headers.set(COMPACTION_HEADER, "true");
        return response;
      }
      const chunk = {
        id: "chatcmpl-fixture",
        object: "chat.completion.chunk",
        model: "gpt-4o-mini",
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: "Other provider response." },
            finish_reason: "stop",
          },
        ],
      };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { "Content-Type": "text/event-stream", [COMPACTION_HEADER]: "true" },
      });
    }
  );

  for (const stream of [false, true]) {
    const response = await send({
      model: "openai/gpt-4o-mini",
      messages: [{ role: "user", content: "Simulate an unrelated provider response." }],
      stream,
    });
    const body = await response.text();
    assert.equal(response.status, 200, body);
    assert.match(body, /Other provider response\./);
    assert.equal(response.headers.get(COMPACTION_HEADER), null);
  }
  assert.equal(mock.mock.callCount(), 2);
});

test("the public CORS policy exposes the bounded marker to authenticated browser clients", () => {
  const response = new Response(null, { headers: { [COMPACTION_HEADER]: "true" } });
  const request = harness.buildRequest({
    body: {},
    headers: { Origin: "https://fixture.invalid", Authorization: "Bearer fixture" },
  });
  applyCorsHeaders(response, request, true);
  assert.match(
    response.headers.get("Access-Control-Expose-Headers") ?? "",
    /x-omniroute-prepared-prompt-compacted/i
  );
});
