// @vitest-environment node
import { expect, test, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
  store: false,
  socks5: true,
  restore: vi.fn(),
  installed: vi.fn(async () => null),
  unavailable: vi.fn(),
}));
vi.mock("@/lib/env/storeEdition", () => ({ isStoreEdition: () => fixtures.store }));
vi.mock("@omniroute/open-sse/utils/proxyDispatcher", () => ({
  isSocks5ProxyEnabled: () => fixtures.socks5,
}));
vi.mock("@/lib/db/versionManager", () => ({ getVersionManagerTool: fixtures.installed }));
vi.mock("@/lib/db/serviceModels", () => ({ markAllUnavailable: fixtures.unavailable }));
vi.mock("@/lib/services/registry", () => ({ getSupervisor: () => null }));
vi.mock("@/lib/services/managedProxy/manager", () => ({
  restoreManagedProxyCores: fixtures.restore,
}));
vi.mock("@/lib/db/settings", () => ({}));
vi.mock("@/lib/services/ServiceSupervisor", () => ({}));
vi.mock("@/lib/services/apiKey", () => ({}));
vi.mock("@/lib/services/modelSync", () => ({}));
vi.mock("@/lib/services/installers/ninerouter", () => ({ resolveSpawnArgs: vi.fn() }));
vi.mock("@/lib/services/installers/cliproxy", () => ({ CLIPROXY_DEFAULT_PORT: 1 }));
vi.mock("@/lib/services/installers/mux", () => ({ MUX_DEFAULT_PORT: 2 }));
vi.mock("@/lib/services/installers/bifrost", () => ({ BIFROST_DEFAULT_PORT: 3 }));
vi.mock("@/lib/services/installers/dario", () => ({ DARIO_DEFAULT_PORT: 4 }));
vi.mock("@/lib/services/installers/openwa", () => ({ OPENWA_DEFAULT_PORT: 5 }));
vi.mock("@/lib/services/installers/llmlingua", () => ({ LLMLINGUA_DEFAULT_PORT: 6 }));
vi.mock("@/lib/services/installers/singbox", () => ({ SINGBOX_DEFAULT_PORT: 7 }));
const log = vi.hoisted(() => vi.fn());
vi.mock("@/shared/utils/logger", () => ({ logger: { error: log } }));
import { bootstrapEmbeddedServices } from "../../src/lib/services/bootstrap";
import { restoreManagedProxyCoresSafely } from "../../src/lib/services/managedProxy/restore";

test("bootstrap restores managed cores only outside Store with SOCKS5 enabled", async () => {
  fixtures.store = true;
  try {
    await bootstrapEmbeddedServices();
    expect(fixtures.unavailable).toHaveBeenCalledWith("singbox");
    expect(fixtures.restore).not.toHaveBeenCalled();
  } finally {
    fixtures.store = false;
  }
  fixtures.socks5 = false;
  try {
    await bootstrapEmbeddedServices();
    expect(fixtures.restore).not.toHaveBeenCalled();
  } finally {
    fixtures.socks5 = true;
  }
  await bootstrapEmbeddedServices();
  expect(fixtures.restore).toHaveBeenCalledOnce();
});

for (const failure of ["load", "restore"]) {
  test(`${failure} failure allows bootstrap to continue without leaking diagnostics`, async () => {
    log.mockClear();
    /**
     * Inject either a module-load failure or a restoration failure with private diagnostic text.
     */
    const load = async () => {
      if (failure === "load") throw new Error("/private/path dependency missing");
      return {
        restoreManagedProxyCores: async () => {
          throw new Error("source-secret");
        },
      };
    };
    await expect(
      restoreManagedProxyCoresSafely(load as Parameters<typeof restoreManagedProxyCoresSafely>[0])
    ).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/private\/path|source-secret/);
  });
}
