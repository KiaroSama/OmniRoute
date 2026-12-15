import { beforeEach, expect, test, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  save: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  read: vi.fn(),
  custom: vi.fn(),
  releases: vi.fn(),
  resolve: vi.fn(),
  change: vi.fn(),
  probe: vi.fn(),
  subscription: vi.fn(),
  socks5: vi.fn(),
}));
vi.mock("@/lib/api/operatorCredential", () => ({ requireOperatorCredential: mocks.auth }));
vi.mock("@/lib/db/proxies/managedRegistry", () => ({ commitManagedProxy: vi.fn() }));
vi.mock("@omniroute/open-sse/utils/proxyDispatcher", () => ({
  clearDispatcherCache: vi.fn(),
  isSocks5ProxyEnabled: mocks.socks5,
}));
vi.mock("@/lib/services/managedProxy/manager", () => ({
  managedRoot: () => "/synthetic",
  managedEntries: () => [],
  saveManagedProxy: mocks.save,
  startManagedProxyCore: mocks.start,
  stopManagedProxyCore: mocks.stop,
}));
vi.mock("@/lib/services/registry", () => ({ getSupervisor: () => undefined }));
vi.mock("@/lib/services/managedProxy/selection", () => ({
  readCoreSelection: mocks.read,
  importCustomBinary: mocks.custom,
}));
vi.mock("@/lib/services/managedProxy/catalog", () => ({
  listCoreReleases: mocks.releases,
  resolveCoreRelease: mocks.resolve,
}));
vi.mock("@/lib/services/managedProxy/update", () => ({ changeManagedCore: mocks.change }));
vi.mock("@/lib/services/managedProxy/testSource", () => ({ testManagedSource: mocks.probe }));
vi.mock("@/lib/services/managedProxy/subscription", () => ({
  previewManagedSubscription: mocks.subscription,
}));
import { PATCH } from "../../src/app/api/services/managed-proxy/route";
import { AUTHZ_HEADER_PEER_LOCALITY } from "../../src/server/authz/headers";
const operations = [
  { action: "start", core: "xray" },
  { action: "stop", core: "xray" },
  { action: "releases", core: "xray", distribution: "mahsa" },
  { action: "update", core: "xray", distribution: "mahsa", version: "v1" },
  {
    action: "custom",
    core: "xray",
    path: "/synthetic/core",
    sha256: "a".repeat(64),
    acknowledgeUntrustedCode: true,
  },
  { action: "test", core: "xray", sourceLink: "vless://synthetic" },
  { action: "subscription", core: "xray", url: "https://example.invalid/sub" },
];
function request(body: unknown, locality = "loopback") {
  return new Request("https://localhost/api/services/managed-proxy", {
    method: "PATCH",
    headers: { "Content-Type": "application/json", [AUTHZ_HEADER_PEER_LOCALITY]: locality },
    body: JSON.stringify(body),
  });
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({ ok: true, operator: "dashboard_session" });
  mocks.socks5.mockReturnValue(true);
  mocks.custom.mockResolvedValue({ source: "custom", sha256: "a".repeat(64) });
});
for (const operation of operations) {
  test(`${operation.action} rejects a remote peer before authentication or side effects`, async () => {
    const response = await PATCH(request(operation, "remote"));
    expect(response.status).toBe(403);
    for (const mock of Object.values(mocks)) expect(mock).not.toHaveBeenCalled();
  });
  test.each([401, 403])(`${operation.action} requires a local operator (%i)`, async (status) => {
    mocks.auth.mockResolvedValue({ ok: false, response: new Response(null, { status }) });
    expect((await PATCH(request(operation))).status).toBe(status);
    expect(mocks.auth).toHaveBeenCalledWith(expect.anything(), {
      alwaysRequireAuth: true,
      forbiddenMessage: expect.any(String),
    });
    for (const [name, mock] of Object.entries(mocks))
      if (name !== "auth") expect(mock).not.toHaveBeenCalled();
  });
}
test("an operator SOCKS5 opt-out prevents probes and startup but permits Stop", async () => {
  mocks.socks5.mockReturnValue(false);
  expect((await PATCH(request({ action: "start", core: "xray" }))).status).toBe(400);
  const probe = request({ action: "test", core: "xray", sourceLink: "link" });
  expect((await PATCH(probe)).status).toBe(400);
  expect(mocks.start).not.toHaveBeenCalled();
  expect(mocks.probe).not.toHaveBeenCalled();
  expect((await PATCH(request({ action: "stop", core: "xray" }))).status).toBe(200);
  expect(mocks.stop).toHaveBeenCalledOnce();
});

test("custom import refuses a missing trust acknowledgement", async () => {
  const { acknowledgeUntrustedCode: _omitted, ...input } = operations[4];
  expect((await PATCH(request(input))).status).toBe(400);
  expect(mocks.custom).not.toHaveBeenCalled();
});

test("unsaved test trims pasted source whitespace just like Save", async () => {
  mocks.probe.mockResolvedValue({ success: true, publicIp: "192.0.2.1", latencyMs: 1 });
  const input = request({ action: "test", core: "xray", sourceLink: " \nvless://synthetic\n " });
  const response = await PATCH(input);
  expect(response.status).toBe(200);
  expect(mocks.probe).toHaveBeenCalledWith(
    "xray",
    "vless://synthetic",
    undefined,
    undefined,
    undefined,
    input.signal
  );
});
test("authorized custom import selects only the verified imported snapshot", async () => {
  const response = await PATCH(request(operations[4]));
  expect(response.status).toBe(200);
  expect(mocks.change).toHaveBeenCalledWith("xray", { source: "custom", sha256: "a".repeat(64) });
  expect(response.headers.get("cache-control")).toBe("no-store");
});
test("network errors do not expose subscription credentials or custom paths", async () => {
  mocks.subscription.mockRejectedValue(
    new Error("https://private.invalid/token-secret?key=secret")
  );
  const response = await PATCH(request(operations[6]));
  const text = await response.text();
  expect(text).not.toContain("private.invalid");
  expect(text).not.toContain("token-secret");
});
