// @vitest-environment jsdom
import { useSyncExternalStore } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_PARAMS } from "@/app/(dashboard)/dashboard/playground/components/ParamSliders";
import ChatTab from "@/app/(dashboard)/dashboard/playground/components/tabs/ChatTab";
import FollowUpQueue from "@/app/(dashboard)/dashboard/playground/components/tabs/FollowUpQueue";
import { useFollowUps } from "@/app/(dashboard)/dashboard/playground/hooks/useFollowUps";
import { useChatLibrary } from "@/app/(dashboard)/dashboard/playground/hooks/useChatLibrary";
import { createChatThread, type ChatThread, type ChatMessage } from "@/lib/playground/chatThread";

vi.mock("@/lib/playground/types", () => ({ getModelPricing: () => null }));
const config = {
  endpoint: "chat.completions" as const,
  model: "cx/gpt-6.3-astra",
  baseUrl: "http://localhost",
  params: DEFAULT_PARAMS,
  systemPrompt: "",
};
const selection = {
  accountId: "epoch",
  connectionId: "choice",
  ownerId: "owner",
  provider: "codex",
  projectId: "project",
  profileId: "playground",
  context: "initial",
};
const accounts = () =>
  Response.json({
    ownerId: "owner",
    provider: "codex",
    accounts: [{ ...selection, name: "Work", available: true }],
  });
const prior: ChatMessage[] = [
  { id: "question", role: "user", content: "First" },
  { id: "answer", role: "assistant", content: "Previous answer" },
];
const text = "  لطفاً\nKeep this message  ";
function conversation() {
  return createChatThread({
    draft: text,
    selection,
    messages: prior,
    responseStatus: 200,
    responseDuration: 42,
  });
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
Element.prototype.scrollIntoView = () => {};

// Power sender contract v1. Exercise the real queue and composer with a
// separately shipped sender that may already have shown a placeholder.
function Preview({
  thread,
  recheck,
  infer,
}: {
  thread: ChatThread;
  recheck: (signal: AbortSignal) => Promise<boolean>;
  infer: () => void;
}) {
  const state = useSyncExternalStore(thread.subscribe, thread.getSnapshot);
  const actions = useFollowUps(thread, state, config, async (messages, controller) => {
    thread.update({
      pendingReply: "placeholder",
      messages: [...messages, { id: "placeholder", role: "assistant", content: "" }],
    });
    if (!(await recheck(controller.signal))) return "unsent";
    infer();
    return "unknown";
  });
  return (
    <>
      <button onClick={() => actions.regenerate(1)}>Regenerate</button>
      <FollowUpQueue state={state} thread={thread} actions={actions} />
    </>
  );
}

it.each(["stale revision", "rejected tier", "aborted preflight", "regeneration", "newer edit"])(
  "restores the editable composer and completed transcript for an unsent Power turn (%s)",
  async (scenario) => {
    const thread = conversation();
    const infer = vi.fn();
    vi.stubGlobal("fetch", vi.fn(accounts));
    const preview = Promise.withResolvers<boolean>();
    const recheck = vi.fn((signal: AbortSignal) => {
      signal.addEventListener("abort", () => preview.resolve(false));
      return preview.promise;
    });
    render(<Preview thread={thread} recheck={recheck} infer={infer} />);
    fireEvent.click(screen.getByText(scenario === "regeneration" ? "Regenerate" : "Send"));
    await waitFor(() => expect(recheck).toHaveBeenCalledOnce());
    if (scenario === "newer edit")
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "Later text" } });
    if (scenario === "aborted preflight") fireEvent.click(screen.getByText("Stop"));
    else preview.resolve(false);
    await waitFor(() => expect(thread.getSnapshot().loading).toBe(false));
    expect(infer).not.toHaveBeenCalled();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(
      scenario === "newer edit" ? "Later text" : text
    );
    expect(thread.getSnapshot()).toMatchObject({
      messages: prior,
      pendingReply: undefined,
      responseStatus: 200,
      responseDuration: 42,
      suspended: true,
    });
  }
);

it("a stale queued Power turn remains editable and preserves the next file reference", async () => {
  vi.stubGlobal("fetch", vi.fn(accounts));
  const thread = conversation();
  const infer = vi.fn();
  const recheck = vi.fn(async () => false);
  render(<Preview thread={thread} recheck={recheck} infer={infer} />);
  const grant = crypto.randomUUID();
  act(() => {
    const scope = { ...selection, context: thread.context() };
    thread.enqueue(text, scope);
    thread.enqueue("Needs file", scope, [grant]);
  });
  await waitFor(() => expect(thread.getSnapshot().suspended).toBe(true));
  expect(recheck).toHaveBeenCalledOnce();
  expect(infer).not.toHaveBeenCalled();
  expect(thread.getSnapshot().queue).toMatchObject([
    { status: "unsent", text },
    { attachmentIds: [grant], status: "unsent" },
  ]);
  expect(thread.getSnapshot().messages).toEqual(prior);
  fireEvent.click(screen.getAllByText("Edit")[0]);
  expect((screen.getByLabelText("Follow-up 1") as HTMLTextAreaElement).value).toBe(text);
});

it("a file grant without verification pauses before inference and survives editing", async () => {
  const thread = conversation();
  const infer = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.includes("queue-scope")) return accounts();
      infer();
      return new Response();
    })
  );
  render(<ChatTab thread={thread} configState={config} />);
  const grant = crypto.randomUUID();
  act(() => {
    thread.enqueue(text, { ...selection, context: thread.context() }, [grant]);
  });
  await waitFor(() => expect(thread.getSnapshot().suspended).toBe(true));
  fireEvent.click(screen.getByText("Edit"));
  fireEvent.change(screen.getByLabelText("Follow-up 1"), { target: { value: "Updated" } });
  fireEvent.click(screen.getByText("Save"));
  expect(thread.getSnapshot().queue[0]).toMatchObject({
    status: "unsent",
    attachmentIds: [grant],
    text: "Updated",
  });
  expect(thread.getSnapshot().messages).toEqual(prior);
  expect(infer).not.toHaveBeenCalled();
});

it("an account change during preflight keeps queued text and skips inference", async () => {
  const thread = conversation();
  const pending = Promise.withResolvers<Response>();
  const network = vi.fn(() => pending.promise);
  vi.stubGlobal("fetch", network);
  render(<ChatTab thread={thread} configState={config} />);
  act(() => {
    thread.enqueue(text, { ...selection, context: thread.context() });
  });
  await waitFor(() => expect(network).toHaveBeenCalledOnce());
  act(() => thread.update({ selection: { ...selection, accountId: "new" } }));
  pending.resolve(accounts());
  await waitFor(() => expect(thread.getSnapshot().suspended).toBe(true));
  expect(network).toHaveBeenCalledOnce();
  expect(thread.getSnapshot().messages).toEqual(prior);
  expect(thread.getSnapshot().queue[0]).toMatchObject({ text, status: "unsent" });
});

it("supplies only the active pinned account to the preview and clears it on unpin", async () => {
  const { result } = renderHook(() => useChatLibrary(config));
  const thread = result.current.active.thread;
  act(() => thread.update({ selection }));
  expect(result.current.active.config).toMatchObject({
    chatConnectionId: "choice",
    chatAccountId: "epoch",
  });
  act(() => thread.update({ selection: undefined }));
  expect(result.current.active.config).not.toHaveProperty("chatAccountId");
  expect(result.current.active.config).not.toHaveProperty("chatConnectionId");
});

it("a post-send disconnect suspends an unknown turn without restoring a retry", async () => {
  const thread = conversation();
  const infer = vi.fn(async () => {
    throw Error("socket closed");
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => (url.includes("queue-scope") ? accounts() : infer()))
  );
  render(<ChatTab thread={thread} configState={config} />);
  fireEvent.click(screen.getByText("Send"));
  await waitFor(() => expect(thread.getSnapshot().loading).toBe(false));
  expect(infer).toHaveBeenCalledOnce();
  expect(thread.getSnapshot().draft).toBe("");
  expect(thread.getSnapshot().suspended).toBe(true);
  expect(thread.getSnapshot().messages.at(-1)).toMatchObject({
    delivery: "unknown",
    content: text,
  });
});

it("does not overwrite a newer edit that was deliberately cleared during preflight", async () => {
  const thread = conversation();
  const preview = Promise.withResolvers<boolean>();
  const recheck = vi.fn(() => preview.promise);
  vi.stubGlobal("fetch", vi.fn(accounts));
  render(<Preview thread={thread} recheck={recheck} infer={vi.fn()} />);
  fireEvent.click(screen.getByText("Send"));
  await waitFor(() => expect(recheck).toHaveBeenCalledOnce());
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Discard this draft" } });
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "" } });
  preview.resolve(false);
  await waitFor(() => expect(thread.getSnapshot().loading).toBe(false));
  expect(thread.getSnapshot().draft).toBe("");
  expect(thread.getSnapshot().messages).toEqual(prior);
});

it("keeps the queued text and a newer edit if a Power revision changes during admission", async () => {
  const thread = conversation();
  const current = {
    ...config,
    power: {
      model: config.model,
      live: true,
      efforts: ["max"],
      defaultEffort: null,
      speeds: ["default"],
      configured: null,
      ceiling: null,
      effective: null,
      reserve: 0,
      inputLimit: null,
      policyTier: null,
      policyEffort: null,
      plan: null,
      revision: "first",
    },
  };
  const pending = Promise.withResolvers<Response>();
  const requests = vi.fn(() => pending.promise);
  vi.stubGlobal("fetch", requests);
  const view = render(<ChatTab thread={thread} configState={current} />);
  act(() => {
    thread.enqueue("My follow-up", { ...selection, context: thread.context() });
  });
  await waitFor(() => expect(requests).toHaveBeenCalledOnce());
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "New draft" } });
  const updated = { ...current, power: { ...current.power, revision: "second" } };
  view.rerender(<ChatTab thread={thread} configState={updated} />);
  pending.resolve(accounts());
  await waitFor(() => expect(thread.getSnapshot().loading).toBe(false));
  expect(requests).toHaveBeenCalledOnce();
  expect(thread.getSnapshot()).toMatchObject({
    draft: "New draft",
    messages: prior,
    suspended: true,
    queue: [{ text: "My follow-up", status: "unsent" }],
  });
  fireEvent.click(screen.getByText("Edit"));
  expect((screen.getByLabelText("Follow-up 1") as HTMLTextAreaElement).value).toBe("My follow-up");
});

// Both capabilities are installed for these integration cases. The real sender,
// composer and queue run together. Only the network boundary is substituted.
const preview = {
  model: config.model,
  live: true,
  efforts: ["max"],
  defaultEffort: null,
  speeds: ["default"],
  revision: "first",
  configured: 128000,
  ceiling: 128000,
  effective: 128000,
  reserve: 0,
  inputLimit: 128000,
  policyTier: null,
  policyEffort: null,
  plan: "pro",
};
const pinned = {
  ...config,
  power: preview,
  chatAccountId: selection.accountId,
  chatConnectionId: selection.connectionId,
  params: { ...DEFAULT_PARAMS, effort: "max" },
};
const cases = [
  ["direct", "stale", 0],
  ["direct", "account change", 0],
  ["direct", "new draft", 0],
  ["direct", "draft cleared", 0],
  ["direct", "account unavailable", 0],
  ["regenerate", "stale", 0],
  ["queue", "stale", 0],
  ["queue", "new draft", 0],
  ["queue", "config during Power", 0],
  ["queue", "config during account lookup", 0],
  ["queue", "selection during Power", 0],
  ["direct", "marked rejection", 1],
  ["queue", "marked rejection", 1],
  ["regenerate", "marked rejection", 1],
  ["direct", "Sol", 1],
  ["queue", "Sol", 1],
  ["regenerate", "Sol", 1],
  ["direct", "ordinary conflict", 1],
  ["direct", "disconnect", 1],
  ["queue", "disconnect", 1],
  ["direct", "abort", 0],
  ["direct", "unsupported effort", 0],
] as const;

function reply(scenario: string) {
  if (scenario === "disconnect") throw Error("Socket closed");
  if (scenario === "ordinary conflict") return new Response(null, { status: 409 });
  if (scenario === "marked rejection")
    return new Response(null, { status: 409, headers: { "X-OmniRoute-Power-Rejected": "1" } });
  const frame = {
    choices: [{ delta: { content: "One answer" }, finish_reason: "stop" }],
    model: "gpt-6.2-sol",
    service_tier: "default",
    usage: {
      prompt_tokens: 10000,
      prompt_tokens_details: { cached_tokens: 8000 },
      completion_tokens: 500,
    },
  };
  return new Response("data: " + JSON.stringify(frame) + "\n\ndata: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

function mockAdmission(scenario: string) {
  const gate = Promise.withResolvers<Response>();
  const lookup = vi.fn(async () => {
    if (scenario === "config during account lookup") return gate.promise;
    if (scenario === "account unavailable")
      return Response.json({
        ownerId: "owner",
        provider: "codex",
        accounts: [{ ...selection, name: "Work", available: false }],
      });
    return accounts();
  });
  const power = vi.fn(async (init: RequestInit) => {
    if (
      [
        "account change",
        "selection during Power",
        "new draft",
        "draft cleared",
        "config during Power",
        "abort",
      ].includes(scenario)
    ) {
      init.signal?.addEventListener("abort", () =>
        gate.reject(new DOMException("Cancelled", "AbortError"))
      );
      return gate.promise;
    }
    if (scenario === "stale") return Response.json({ ...preview, revision: "changed" });
    if (scenario === "unsupported effort") return Response.json({ ...preview, efforts: [] });
    return Response.json(preview);
  });
  const infer = vi.fn(async (_init: RequestInit) => reply(scenario));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      if (url.includes("queue-scope")) return lookup();
      if (url.includes("codex-power")) return power(init);
      return infer(init);
    })
  );
  return { gate, lookup, power, infer };
}

function expectBoundTurn(init: RequestInit) {
  const headers = new Headers(init.headers);
  expect(headers.get("X-OmniRoute-Power-Revision")).toBe("first");
  expect(headers.get("X-OmniRoute-Connection")).toBe("choice");
  expect(headers.get("X-OmniRoute-Playground-Account")).toBe("epoch");
  expect(JSON.parse(String(init.body))).toMatchObject({
    model: config.model,
    reasoning_effort: "max",
  });
}

it.each(cases)(
  "combined sender %s / %s makes %i chat requests",
  async (action, scenario, attempts) => {
    const thread = conversation();
    const onMetrics = vi.fn();
    const { gate, power, infer, lookup } = mockAdmission(scenario);
    const placeholders = new Set<string>();
    thread.subscribe(() => {
      const id = thread.getSnapshot().pendingReply;
      if (id) placeholders.add(id);
    });
    const view = render(
      <ChatTab thread={thread} configState={pinned} onMetricsUpdate={onMetrics} />
    );
    if (action === "queue") {
      act(() => {
        thread.enqueue(text, { ...selection, context: thread.context() });
      });
    } else fireEvent.click(screen.getByText(action === "regenerate" ? "Regenerate" : "Send"));

    const beforePower =
      scenario === "config during account lookup" || scenario === "account unavailable";
    await waitFor(() => expect(beforePower ? lookup : power).toHaveBeenCalledOnce());
    if (scenario === "selection during Power" || scenario === "account change") {
      expect(infer).not.toHaveBeenCalled();
      expect(thread.getSnapshot().loading).toBe(true);
      act(() =>
        thread.update({
          selection: { ...selection, accountId: "different", connectionId: "other" },
        })
      );
      await act(async () => gate.resolve(Response.json(preview)));
    }
    if (scenario === "config during account lookup" || scenario === "config during Power") {
      const changed = { ...pinned, power: { ...preview, revision: "second" } };
      view.rerender(<ChatTab thread={thread} configState={changed} onMetricsUpdate={onMetrics} />);
      await act(async () => gate.resolve(beforePower ? accounts() : Response.json(preview)));
    }
    if (scenario === "new draft" || scenario === "draft cleared") {
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "Later text" } });
      if (scenario === "draft cleared")
        fireEvent.change(screen.getByRole("textbox"), { target: { value: "" } });
      await act(async () => gate.resolve(Response.json({ ...preview, revision: "changed" })));
    }
    if (scenario === "abort") fireEvent.click(screen.getByText("Stop"));
    await waitFor(() => expect(thread.getSnapshot().loading).toBe(false));
    const state = thread.getSnapshot();
    expect(lookup).toHaveBeenCalledOnce();
    expect(power).toHaveBeenCalledTimes(beforePower ? 0 : 1);
    if (!beforePower)
      expect(new Headers(power.mock.calls[0][0].headers).get("X-OmniRoute-Connection")).toBe(
        "choice"
      );
    expect(infer).toHaveBeenCalledTimes(attempts);
    expect(placeholders.size).toBe(attempts);
    expect(state.pendingReply).toBeUndefined();
    if (attempts) expectBoundTurn(infer.mock.calls[0][0]);
    if (scenario === "Sol") {
      expect(state.suspended).toBe(false);
      expect(state.queue).toHaveLength(0);
      expect(state.messages).toHaveLength(action === "regenerate" ? 2 : 4);
      if (action !== "regenerate")
        expect(state.messages[2]).toMatchObject({ content: text, delivery: "applied" });
      const last = state.messages.at(-1)!;
      expect(last).toMatchObject({
        content: "One answer",
        metrics: { costUsd: null, codexUsage: { credits: 0.245, reportedModel: "gpt-6.2-sol" } },
      });
      expect(onMetrics).toHaveBeenCalledOnce();
      expect(onMetrics).toHaveBeenCalledWith(last.metrics);
      return;
    }
    expect(onMetrics).not.toHaveBeenCalled();
    expect(state.suspended).toBe(true);
    if (scenario === "disconnect" || scenario === "ordinary conflict") {
      const interrupted = scenario === "disconnect";
      expect(state.draft).toBe(interrupted && action === "direct" ? "" : text);
      expect(state.messages.at(-1)).toMatchObject({
        content: text,
        delivery: interrupted ? "unknown" : "failed",
      });
      if (action === "queue") expect(state.queue).toMatchObject([{ text, status: "unknown" }]);
      return;
    }
    const draft =
      scenario === "new draft" ? "Later text" : scenario === "draft cleared" ? "" : text;
    expect(state).toMatchObject({
      messages: prior,
      responseStatus: 200,
      responseDuration: 42,
      draft,
    });
    if (action === "queue") {
      expect(state.queue).toHaveLength(1);
      expect(state.queue[0]).toMatchObject({
        text,
        status: "unsent",
        scope: { connectionId: "choice", accountId: "epoch" },
      });
      fireEvent.click(screen.getByText("Edit"));
      const input = screen.getByLabelText("Follow-up 1") as HTMLTextAreaElement;
      expect(input.value).toBe(text);
      fireEvent.change(input, { target: { value: "Edited follow-up" } });
      expect(thread.getSnapshot().editing?.text).toBe("Edited follow-up");
      expect(infer).toHaveBeenCalledTimes(attempts);
    }
  }
);
