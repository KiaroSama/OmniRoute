import assert from "node:assert/strict";
import test from "node:test";
import { setCliVersionOverrides } from "../../open-sse/config/cliVersions.ts";
import * as codex from "../../open-sse/config/codexClient.ts";
import * as claude from "../../src/shared/constants/claudeCodeClient.ts";
import { applyManagedCliUpdateEffects } from "../../src/lib/cliTools/managedCliUpdateEffects.ts";

function activate(id: "codex" | "claude", installedVersion: string) {
  const effects = applyManagedCliUpdateEffects({
    id,
    installedVersion,
    latestVersion: installedVersion,
    name: id,
    packageName: id === "codex" ? "@openai/codex" : "@anthropic-ai/claude-code",
    installed: true,
    runnable: true,
    source: "managed",
    commandPath: `/managed/${id}`,
    updateAvailable: false,
    canUpdate: false,
    checkedAt: null,
    error: null,
    reason: "up_to_date",
  });
  assert.deepEqual(effects, { runtimeCacheInvalidated: true, clientVersionRefreshed: false });
}

const savedEnv = {
  CODEX_CLIENT_VERSION: process.env.CODEX_CLIENT_VERSION,
  CLAUDE_CODE_CLIENT_VERSION: process.env.CLAUDE_CODE_CLIENT_VERSION,
};

test.beforeEach(() => {
  delete process.env.CODEX_CLIENT_VERSION;
  delete process.env.CLAUDE_CODE_CLIENT_VERSION;
  setCliVersionOverrides({});
  codex.clearCodexClientVersionCache();
  codex.resetCodexClientVersionCacheForTests();
  claude.resetClaudeCodeClientVersionCache();
});

test.after(() => {
  setCliVersionOverrides({});
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test("local CLI versions never replace either provider's default identity", () => {
  for (const version of ["9.10.0", "0.0.1", "latest", "9.1.0-beta.1", "1.2.3\r\nX-Test: 1"]) {
    activate("codex", version);
    activate("claude", version);
    assert.equal(codex.peekCodexClientVersion(), codex.DEFAULT_CODEX_CLIENT_VERSION);
    assert.equal(claude.getClaudeCodeClientVersion(), claude.CLAUDE_CODE_CLIENT_VERSION);
  }
});

test("local updates do not replace discovered versions or extend their cache lifetime", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  codex.seedCodexClientVersionCache("9.11.0");
  await claude.refreshClaudeCodeClientVersion(async () => Response.json({ version: "9.11.0" }));
  now += codex.CODEX_VERSION_CACHE_TTL_MS - 1;
  activate("codex", "9.10.0");
  activate("claude", "9.10.0");
  assert.equal(codex.peekCodexClientVersion(), "9.11.0");
  assert.equal(claude.getClaudeCodeClientVersion(), "9.11.0");
  now += 2;
  assert.equal(
    await codex.resolveCodexClientVersion(async () => Response.json({ tag_name: "rust-v9.12.0" })),
    "9.12.0"
  );
  assert.equal(
    await claude.refreshClaudeCodeClientVersion(async () => Response.json({ version: "9.12.0" })),
    "9.12.0"
  );
});

test("pending provider discoveries stay independent of local activation", async () => {
  const pendingClaude = claude.refreshClaudeCodeClientVersion(async () =>
    Response.json({ version: "9.9.0" })
  );
  const pendingCodex = codex.resolveCodexClientVersion(async () =>
    Response.json({ tag_name: "rust-v9.11.0" })
  );
  activate("claude", "9.10.0");
  activate("codex", "9.10.0");
  assert.equal(await pendingClaude, "9.9.0");
  assert.equal(await pendingCodex, "9.11.0");
  assert.equal(claude.getClaudeCodeClientVersion(), "9.9.0");
  assert.equal(codex.peekCodexClientVersion(), "9.11.0");
});

test("explicit dashboard and environment identities retain priority after installation", () => {
  process.env.CODEX_CLIENT_VERSION = "0.166.0";
  process.env.CLAUDE_CODE_CLIENT_VERSION = "2.1.281";
  activate("codex", "9.10.0");
  activate("claude", "9.10.0");
  assert.equal(codex.getCodexClientVersion(), "0.166.0");
  assert.equal(claude.getClaudeCodeClientVersion(), "2.1.281");
  setCliVersionOverrides({ codex: "0.167.0", claude: "2.1.282" });
  assert.equal(codex.getCodexClientVersion(), "0.167.0");
  assert.equal(claude.getClaudeCodeClientVersion(), "2.1.282");
  assert.equal(codex.getCodexAdvertisedVersionSource(), "settings");
  assert.equal(claude.getClaudeCodeClientVersionSource(), "settings");
});
