// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import ProviderDetailPageClient from "@/app/(dashboard)/dashboard/providers/[id]/ProviderDetailPageClient";

let provider = "";
vi.mock("next/navigation", () => ({
  useParams: () => ({ id: provider }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), refresh: vi.fn() }),
  usePathname: () => `/dashboard/providers/${provider}`,
  useSearchParams: () => new URLSearchParams(),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([
  ["google-ai-ultra-hermes", "gau", "gemini-4-hydrogen", "gemini-4-carbon"],
  ["agy-acp", "agy-acp", "gemini-4-hydrogen-high", "gemini-4-carbon-high"],
])(
  "%s shows registry vision before import and respects an explicit opt-out",
  async (id, alias, enabled, disabled) => {
    provider = id;
    const account = {
      id: "account",
      provider,
      name: "Fixture",
      authType: id === "agy-acp" ? "none" : "oauth",
      isActive: true,
      priority: 1,
    };
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path === "/api/providers") return Response.json({ connections: [account] });
      if (path === "/api/provider-models") {
        return Response.json({
          models: [],
          modelCompatOverrides: [{ id: disabled, supportsVision: false }],
        });
      }
      if (path === "/api/synced-available-models") return Response.json({ models: [] });
      return Response.json({});
    });
    await act(async () => {
      render(<ProviderDetailPageClient />);
    });
    const badge = (model: string) => {
      const card = screen.getByText(`${alias}/${model}`).parentElement?.parentElement;
      if (!card) throw new Error(`Model not rendered: ${model}`);
      return within(card).queryByText("Vision capable", { selector: '[data-slot="badge"]' });
    };
    expect(badge(enabled)).not.toBeNull();
    expect(badge(disabled)).toBeNull();
    expect(screen.getByRole("button", { name: /Import from \/models/ })).toBeDefined();
    expect(screen.getByRole("button", { name: /Auto-Sync/ })).toBeDefined();
    if (id === "google-ai-ultra-hermes") {
      expect(screen.getAllByText(/^gau\//, { selector: "code" })).toHaveLength(5);
    }
  }
);

it("shows the saved custom vision choice on a synced model without a reload", async () => {
  provider = "agy-acp";
  const id = "gemini-4-hydrogen-high";
  const model = { id, source: "manual", supportsVision: true };
  let added: unknown;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://localhost").pathname;
    if (path === "/api/providers") {
      return Response.json({
        connections: [{ id: "account", provider, authType: "none", isActive: true }],
      });
    }
    if (path === "/api/provider-models") {
      if (init?.method === "POST") {
        added = JSON.parse(String(init.body));
        return Response.json({ model });
      }
      return Response.json({ models: added ? [model] : [] });
    }
    if (path === "/api/synced-available-models") {
      return Response.json({ models: [{ id, supportsVision: false }] });
    }
    return Response.json({});
  });
  await act(async () => {
    render(<ProviderDetailPageClient />);
  });
  const card = screen.getByText(`${provider}/${id}`, { selector: "code" }).parentElement!
    .parentElement!;
  const editor = within(card).getByRole("checkbox", { name: "Vision capable" });
  expect(editor).toHaveProperty("checked", false);
  const panel = within(screen.getByRole("heading", { name: "Custom Models" }).parentElement!);
  fireEvent.change(panel.getByLabelText("Model ID"), { target: { value: id } });
  fireEvent.click(panel.getByRole("checkbox", { name: "Vision capable" }));
  await act(async () => panel.getByRole("button", { name: "Add" }).click());
  expect(added).toMatchObject({ provider, modelId: id, supportsVision: true });
  expect(editor).toHaveProperty("checked", true);
  expect(
    within(card).getByText("Vision capable", { selector: '[data-slot="badge"]' })
  ).toBeDefined();
});

it.each([
  ["Restore upstream defaults", 200],
  ["Edit", 200],
  ["Remove custom model", 200],
  ["Remove custom model", 409],
  ["Clear All Models", 200],
  ["Clear All Models", 409],
] as const)(
  "%s (%i) updates the mounted vision badge and override only on success",
  async (action, status) => {
    provider = "agy-acp";
    const id = "gemini-4-hydrogen-high";
    const clearAll = action === "Clear All Models";
    const deleted: URLSearchParams[] = [];
    let edit: unknown;
    const account = { id: "account", provider, name: "Fixture", authType: "none", isActive: true };
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/providers") return Response.json({ connections: [account] });
      if (url.pathname === "/api/provider-models") {
        if (init?.method === "DELETE") {
          deleted.push(url.searchParams);
          const result = clearAll ? { cleared: true } : { removed: status === 200 };
          return Response.json(result, { status });
        }
        if (init?.method === "PUT") {
          edit = JSON.parse(String(init.body));
          return Response.json({});
        }
        const removed = deleted.length > 0 && status === 200;
        const custom = { id, source: "manual", supportsVision: edit ? undefined : true };
        return Response.json({
          models: clearAll || removed ? [] : [custom],
          modelCompatOverrides: removed || edit ? [] : [{ id, supportsVision: !clearAll }],
        });
      }
      if (url.pathname === "/api/synced-available-models") {
        return Response.json({ models: clearAll ? [] : [{ id, supportsVision: false }] });
      }
      return Response.json({});
    });
    await act(async () => {
      render(<ProviderDetailPageClient />);
    });
    // The standard list precedes the same ID in the custom panel.
    const [label] = screen.getAllByText(`${provider}/${id}`, { selector: "code" });
    const card = label.parentElement?.parentElement;
    if (!card) throw new Error(`Model not rendered: ${id}`);
    const badge = () =>
      within(card).queryByText("Vision capable", { selector: '[data-slot="badge"]' });
    const editor = within(card).getByRole("checkbox", { name: "Vision capable" });
    expect(Boolean(badge())).toBe(!clearAll);
    expect(editor).toHaveProperty("checked", !clearAll);

    if (action === "Edit") {
      const panel = within(screen.getByRole("heading", { name: "Custom Models" }).parentElement!);
      await act(async () => panel.getByRole("button", { name: "Edit" }).click());
      await act(async () => document.getElementById(`custom-model-edit-vision-${id}`)!.click());
      await act(async () => panel.getByRole("button", { name: "Save" }).click());
      expect(edit).toMatchObject({ provider, modelId: id, supportsVision: null });
    } else {
      await act(async () => screen.getByRole("button", { name: action }).click());
      if (clearAll) await act(async () => screen.getByRole("button", { name: "Confirm" }).click());
      expect(deleted).toHaveLength(1);
      expect(deleted[0].get("provider")).toBe(provider);
      expect(deleted[0].get(clearAll ? "all" : "model")).toBe(clearAll ? "true" : id);
      expect(deleted[0].get("resetOverride")).toBe(
        action === "Restore upstream defaults" ? "true" : null
      );
    }
    expect(card.isConnected).toBe(true);
    expect(editor).toHaveProperty("checked", !clearAll && status !== 200);
    expect(Boolean(badge())).toBe(status === 200 ? clearAll : !clearAll);
  }
);
