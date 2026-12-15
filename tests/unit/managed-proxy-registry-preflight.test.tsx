// @vitest-environment node
import { beforeEach, expect, test, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  get: vi.fn(),
  used: vi.fn(),
  remove: vi.fn(),
  commit: vi.fn(),
  lookup: vi.fn(),
  createAndAssign: vi.fn(),
  updateAndAssign: vi.fn(),
}));
vi.mock("@/lib/db/core", () => ({
  getDbInstance: () => ({ prepare: () => ({ get: mocks.lookup }) }),
}));
vi.mock("@/lib/db/proxies", () => ({
  getProxyById: mocks.get,
  getProxyWhereUsed: mocks.used,
  deleteProxyById: mocks.commit,
  createProxyAndAssign: mocks.createAndAssign,
  updateProxyAndAssign: mocks.updateAndAssign,
}));
vi.mock("@/lib/api/operatorCredential", () => ({ requireOperatorCredential: mocks.auth }));
vi.mock("@/lib/api/managedProxyRegistry", () => ({
  managedProxyIdentity: () => ({ core: "xray", id: "managed-id" }),
}));
vi.mock("@/lib/services/managedProxy/remove", () => ({ removeManagedProxy: mocks.remove }));
import { commitManagedProxy } from "../../src/lib/db/proxies/managedRegistry";
import { deleteManagedRegistryProxy } from "../../src/lib/services/managedProxy/registryDeletion";
import { AUTHZ_HEADER_PEER_LOCALITY } from "../../src/server/authz/headers";
beforeEach(() => {
  vi.resetAllMocks();
  mocks.get.mockResolvedValue({ notes: "managed" });
  mocks.auth.mockResolvedValue({ ok: true, operator: "dashboard_session" });
  mocks.used.mockResolvedValue({ count: 1, assignments: [{ id: "assignment" }] });
  mocks.commit.mockResolvedValue(true);
  mocks.remove.mockImplementation(async (_core, _id, commit) => commit());
});
function request(locality = "loopback") {
  return new Request("http://localhost/api/services/managed-proxy/registry-delete", {
    headers: { [AUTHZ_HEADER_PEER_LOCALITY]: locality },
  });
}
test.each([false, true])("managed save assigns in one write (existing: %s)", async (existing) => {
  const entry = { core: "xray", id: "managed-id", name: "Fixture", port: 1080 };
  const assignment = { scope: "account", scopeId: "fixture" };
  const result = { proxy: { id: "row" }, assignment: { ...assignment, proxyId: "row" } };
  mocks.lookup.mockReturnValue(existing ? result.proxy : undefined);
  const commit = existing ? mocks.updateAndAssign : mocks.createAndAssign;
  commit.mockResolvedValue(result);
  expect(await commitManagedProxy(entry, assignment)).toEqual({
    ...result.proxy,
    assignment: result.assignment,
  });
  expect(commit).toHaveBeenCalledOnce();
  const payload = commit.mock.calls[0].at(-2);
  if (existing) expect(commit.mock.calls[0][0]).toBe("row");
  expect(payload).toMatchObject({ host: "127.0.0.1", type: "socks5", port: 1080 });
  expect(payload).not.toHaveProperty("status");
  expect(payload).not.toHaveProperty("family");
  expect(commit.mock.calls[0].at(-1)).toEqual(assignment);
  expect(existing ? mocks.createAndAssign : mocks.updateAndAssign).not.toHaveBeenCalled();
});

test("remote managed deletion is a 403 before authentication or lifecycle work", async () => {
  await expect(deleteManagedRegistryProxy(request("remote"), "id", false)).rejects.toMatchObject({
    status: 403,
  });
  expect(mocks.auth).not.toHaveBeenCalled();
  expect(mocks.remove).not.toHaveBeenCalled();
});
test.each([401, 403, 503])("managed deletion preserves operator refusal %i", async (status) => {
  mocks.auth.mockResolvedValue({ ok: false, response: new Response(null, { status }) });
  await expect(deleteManagedRegistryProxy(request(), "id", false)).rejects.toMatchObject({
    status,
  });
  expect(mocks.auth).toHaveBeenCalledWith(expect.anything(), {
    alwaysRequireAuth: true,
    forbiddenMessage: expect.any(String),
  });
  expect(mocks.used).not.toHaveBeenCalled();
  expect(mocks.remove).not.toHaveBeenCalled();
  expect(mocks.commit).not.toHaveBeenCalled();
});
test("an assigned proxy rejects non-force deletion before touching the core", async () => {
  await expect(deleteManagedRegistryProxy(request(), "id", false)).rejects.toMatchObject({
    status: 409,
    code: "proxy_in_use",
  });
  expect(mocks.remove).not.toHaveBeenCalled();
  expect(mocks.commit).not.toHaveBeenCalled();
});
test("force keeps the transactional deletion check inside lifecycle commit", async () => {
  expect(await deleteManagedRegistryProxy(request(), "id", true)).toBe(true);
  expect(mocks.remove).toHaveBeenCalledTimes(1);
  expect(mocks.commit).toHaveBeenCalledWith("id", { force: true });
});
