/**
 * agyAcpAccounts.ts — the row a finished `agy acp --login` leaves behind.
 *
 * An ACP connection is a pointer, not a credential: the transport marker and
 * the account home, and no token anywhere in the database. These tests pin that
 * shape and the two refusals that keep one account from ending up with two rows
 * that route to different places.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-agy-acp-accounts-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.AGY_CLI_ACCOUNTS_DIR = path.join(TEST_DATA_DIR, "agy-homes");

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const { persistAgyAcpConnection, persistAgyAcpOAuthConnection } =
  await import("../../src/lib/oauth/utils/agyAcpAccounts.ts");
const { AgyAuthFileError } = await import("../../src/lib/oauth/utils/agyAuthImport.ts");
const { homeIdOfAuth, homeOf } = await import("../../open-sse/services/agyCliPlatform.ts");

const HOME_ID = "abcdef0123456789";

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function isAgyError(code: string, status: number) {
  return (error: unknown) =>
    error instanceof AgyAuthFileError && error.code === code && error.status === status;
}

test("creates a connection that points at the account home and holds no token", async () => {
  const connection = await persistAgyAcpConnection({
    homeId: HOME_ID,
    email: "second@example.test",
  });

  assert.equal(connection.provider, "agy-acp");
  assert.equal(connection.email, "second@example.test");
  // No credential of any kind: the CLI keeps the sign-in in the account home.
  assert.ok(!connection.accessToken);
  assert.ok(!connection.refreshToken);
  const specific = connection.providerSpecificData as Record<string, unknown>;
  assert.equal(specific.transport, "acp");
  assert.equal(specific.agyHome, HOME_ID);
  assert.equal(specific.authMethod, "acp-login");
  assert.equal(specific.agyStorage, "file");

  // The row reads back from the database with the transport intact: the resolver
  // chooses ACP from this field, so losing it would silently route over HTTP.
  const stored = await providersDb.getProviderConnectionById(connection.id as string);
  const storedSpecific = stored?.providerSpecificData as Record<string, unknown>;
  assert.equal(storedSpecific.transport, "acp");
  assert.equal(storedSpecific.agyHome, HOME_ID);
});

test("refuses a second ACP connection for the same account", async () => {
  await assert.rejects(
    () =>
      persistAgyAcpConnection({
        homeId: HOME_ID,
        email: "second@example.test",
      }),
    isAgyError("duplicate_account", 409)
  );
});

test("a fresh CLI sign-in repairs an unisolated home without creating a second row", async () => {
  const email = "repair@example.test";
  const old = await providersDb.createProviderConnection({
    provider: "agy-acp",
    authType: "none",
    email,
    name: "Work",
    isActive: false,
    priority: 7,
    testStatus: "error",
    lastError: "Old CLI error",
    providerSpecificData: {
      transport: "acp",
      agyHome: "1111222233334444",
      authMethod: "acp-login",
      agyTier: "Previous plan",
      agyTierId: "previous",
      autoSync: false,
    },
  });
  const homeId = "aaaabbbb12345678";
  await assert.rejects(
    () => persistAgyAcpConnection({ email, homeId: "bbbbcccc12345678" }, "linux"),
    isAgyError("duplicate_account", 409)
  );
  const health = await import("../../src/lib/credentialHealth/cache.ts");
  health.setCredentialHealth(
    String(old.id),
    "agy-acp",
    "error",
    "Previous sign-in",
    "reauth_required"
  );
  const limits = await import("../../src/lib/db/providerLimits.ts");
  const models = await import("../../src/lib/db/models.ts");
  const id = String(old.id);
  const before = await providersDb.getProviderConnectionById(id);
  const snapshots = await import("../../src/lib/db/quotaSnapshots.ts");
  snapshots.saveQuotaSnapshot({
    connection_id: id,
    provider: "agy-acp",
    window_key: "gemini_weekly",
    remaining_percentage: 0,
    is_exhausted: 1,
    next_reset_at: null,
    window_duration_ms: null,
    raw_data: null,
  });
  assert.equal(snapshots.getLatestQuotaSnapshotsForConnection(id).length, 1);
  limits.setProviderLimitsCache(id, {
    plan: "Trial",
    quotas: { gemini_weekly: { remainingPercentage: 1 } },
    message: null,
    fetchedAt: new Date(0).toISOString(),
  });
  await models.replaceSyncedAvailableModelsForConnection("agy-acp", id, [
    { id: "old", name: "Old profile", source: "imported" },
  ]);
  const repaired = await persistAgyAcpConnection({ email: email.toUpperCase(), homeId }, "win32");
  assert.equal(repaired.id, old.id);
  assert.equal(repaired.reconnected, true);
  assert.equal(repaired.name, "Work");
  assert.equal(repaired.priority, before?.priority);
  assert.equal(repaired.isActive, false);
  assert.ok(!repaired.lastError);
  assert.equal(health.getCredentialHealth(id), undefined);
  assert.equal(limits.getProviderLimitsCache(id), null);
  assert.deepEqual(snapshots.getLatestQuotaSnapshotsForConnection(id), []);
  assert.ok(snapshots.getQuotaSnapshots({ connectionId: id, since: "1970-01-01" }).length >= 2);
  assert.deepEqual(await models.getSyncedAvailableModelsForConnection("agy-acp", id), []);
  assert.equal((await providersDb.getProviderConnectionById(id))?.syncedModelsAt ?? null, null);
  const data = repaired.providerSpecificData as Record<string, unknown>;
  assert.equal(data.agyHome, homeId);
  assert.equal(data.agyStorage, "file");
  assert.equal(data.autoSync, false);
  assert.equal(data.agyTier, undefined);
  assert.equal(data.agyTierId, undefined);
  await assert.rejects(
    () => persistAgyAcpConnection({ email, homeId: "aaaabbbb87654321" }, "win32"),
    isAgyError("duplicate_account", 409)
  );
});

test("a fresh sign-in repairs a CLI-owned row with an invalid home", async () => {
  const email = "repair-home@example.test";
  const row = await providersDb.createProviderConnection({
    provider: "agy-acp",
    authType: "none",
    email,
    name: "Broken profile",
    providerSpecificData: { transport: "acp", agyHome: "invalid!", agyStorage: "file" },
  });
  const repaired = await persistAgyAcpConnection({ email, homeId: "abcdef89" });
  assert.equal(repaired.id, row.id);
  assert.equal(homeIdOfAuth(repaired), "abcdef89");
});

test("a CLI-owned row missing its home can sign back in without losing its id", async () => {
  const email = "missing-home@example.test";
  const row = await providersDb.createProviderConnection({
    provider: "agy-acp",
    authType: "none",
    email,
    name: "Missing profile",
  });
  const repaired = await persistAgyAcpConnection({ email, homeId: "abcdef90" });
  assert.equal(repaired.id, row.id);
  assert.equal(repaired.reconnected, true);
  assert.equal(homeIdOfAuth(repaired), "abcdef90");
});

test("a failed catalog reset rolls back the ACP home change", async () => {
  const row = await persistAgyAcpConnection({ homeId: "abababab", email: "rollback@example.test" });
  const id = String(row.id);
  const models = await import("../../src/lib/db/models.ts");
  await models.replaceSyncedAvailableModelsForConnection("agy-acp", id, [
    { id: "old", name: "Old" },
  ]);
  const db = core.getDbInstance();
  db.exec(`CREATE TEMP TRIGGER fail_acp_reset BEFORE DELETE ON key_value
    WHEN OLD.namespace = 'syncedAvailableModels' BEGIN SELECT RAISE(ABORT, 'synthetic catalog failure'); END;`);
  try {
    await assert.rejects(
      persistAgyAcpOAuthConnection({
        existing: row,
        tokenData: { email: row.email, accessToken: "fixture" },
      }),
      /synthetic catalog failure/
    );
  } finally {
    db.exec("DROP TRIGGER fail_acp_reset");
  }
  assert.equal(homeIdOfAuth(await providersDb.getProviderConnectionById(id)), "abababab");
  const saved = await models.getSyncedAvailableModelsForConnection("agy-acp", id);
  assert.equal(saved[0]?.id, "old");
});

test("refuses to shadow a connection that imports a token", async () => {
  await providersDb.createProviderConnection({
    provider: "agy",
    authType: "oauth",
    email: "imported@example.test",
    accessToken: "agy-access-token-fixture",
    refreshToken: "agy-refresh-token-fixture",
    isActive: true,
    providerSpecificData: { clientProfile: "cli" },
  });

  await assert.rejects(
    () =>
      persistAgyAcpConnection({
        homeId: HOME_ID,
        email: "imported@example.test",
      }),
    isAgyError("existing_token_connection", 409)
  );
});

test("refuses a home id that is not one OmniRoute made", async () => {
  await assert.rejects(
    () => persistAgyAcpConnection({ homeId: "../../etc", email: "x@example.test" }),
    isAgyError("invalid_home", 400)
  );
});

test("refuses a sign-in whose token named no account", async () => {
  await assert.rejects(
    () => persistAgyAcpConnection({ homeId: "fedcba9876543210", email: "  " }),
    isAgyError("identity_unverified", 422)
  );
});

// ── A refused row must not leave a live sign-in behind ──────────────────────
//
// `finishAgyLogin` has already let the CLI store a renewable token in the home
// by the time the row is written. A row that cannot be created leaves that
// token unreachable — nothing in the dashboard can use or revoke it — so it must
// go. A row that was written must keep it: deleting it there would break the
// account the operator just added.

test("a refused create removes the home the CLI signed in to", async () => {
  const homes = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-refused-"));
  const previous = process.env.AGY_CLI_ACCOUNTS_DIR;
  process.env.AGY_CLI_ACCOUNTS_DIR = homes;
  const homeId = "aaaabbbbccccdddd";
  fs.mkdirSync(path.join(homes, homeId), { recursive: true });
  fs.writeFileSync(path.join(homes, homeId, "antigravity-oauth-token"), '{"refresh_token":"r"}');
  try {
    await assert.rejects(
      () => persistAgyAcpConnection({ homeId, email: "second@example.test" }),
      isAgyError("duplicate_account", 409)
    );
    assert.equal(fs.existsSync(path.join(homes, homeId)), false, "the unreachable sign-in is gone");
  } finally {
    if (previous === undefined) delete process.env.AGY_CLI_ACCOUNTS_DIR;
    else process.env.AGY_CLI_ACCOUNTS_DIR = previous;
    fs.rmSync(homes, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("an error after the connection commits preserves the registered home", async (t) => {
  const homeId = "abcdeabcde12345";
  const home = homeOf(homeId);
  assert.ok(home);
  fs.mkdirSync(home, { recursive: true });

  const db = core.getDbInstance();
  const transaction = db.transaction.bind(db);
  const writeError = new Error("test connection write confirmation failed");
  const transactionMock = t.mock.method(db, "transaction", (callback: () => unknown) => {
    const write = transaction(callback);
    return () => {
      write();
      throw writeError;
    };
  });
  try {
    await assert.rejects(
      persistAgyAcpConnection({ homeId, email: "partial-storage@example.test" }),
      writeError
    );
  } finally {
    transactionMock.mock.restore();
  }

  const rows = await providersDb.getRawProviderConnections({ provider: "agy-acp" });
  assert.ok(rows.some((row) => homeIdOfAuth(row) === homeId));
  assert.ok(fs.existsSync(home));
});

test("a rolled-back connection write removes its unreferenced home", async (t) => {
  const homeId = "fffaaa12345beef";
  const home = homeOf(homeId);
  assert.ok(home);
  fs.mkdirSync(home, { recursive: true });

  const db = core.getDbInstance();
  const transaction = db.transaction.bind(db);
  const writeError = new Error("test connection transaction failed");
  const transactionMock = t.mock.method(db, "transaction", (callback: () => unknown) =>
    transaction(() => {
      callback();
      throw writeError;
    })
  );
  try {
    await assert.rejects(
      persistAgyAcpConnection({ homeId, email: "rolled-back-storage@example.test" }),
      writeError
    );
  } finally {
    transactionMock.mock.restore();
  }

  const rows = await providersDb.getRawProviderConnections({ provider: "agy-acp" });
  assert.equal(
    rows.some((row) => homeIdOfAuth(row) === homeId),
    false
  );
  assert.equal(fs.existsSync(home), false);
});

test("a skipped ACP probe cannot activate an unverified connection", async () => {
  const { testSingleConnection } = await import("../../src/app/api/providers/[id]/test/route.ts");
  const row = await providersDb.createProviderConnection({
    provider: "agy-acp",
    authType: "none",
    isActive: false,
    name: "Unverified",
    providerSpecificData: { transport: "acp", agyHome: "abcdef80" },
  });
  const id = String(row.id);
  const result = await testSingleConnection(id, undefined, {
    allowLocalSpawn: false,
    allowLocalRuntimeProbe: false,
  });
  assert.equal("skipped" in result && result.skipped, true);
  assert.equal((await providersDb.getProviderConnectionById(id))?.isActive, false);
});

test("native quota refresh requires trusted local access", async () => {
  const { GET } = await import("../../src/app/api/usage/[connectionId]/route.ts");
  const connection = await persistAgyAcpConnection({
    homeId: "abcd0abcd0123",
    email: "quota@example.test",
  });
  const connectionId = connection.id as string;
  // A local-looking URL is no substitute for the stamped socket locality.
  const response = await GET(new Request(`http://localhost/api/usage/${connectionId}`), {
    params: Promise.resolve({ connectionId }),
  });
  assert.equal(response.status, 403);
});

test("a saved row keeps the home its sign-in lives in", async () => {
  const homes = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-kept-"));
  const previous = process.env.AGY_CLI_ACCOUNTS_DIR;
  process.env.AGY_CLI_ACCOUNTS_DIR = homes;
  const homeId = "eeeeffff00001111";
  fs.mkdirSync(path.join(homes, homeId), { recursive: true });
  fs.writeFileSync(path.join(homes, homeId, "antigravity-oauth-token"), '{"refresh_token":"r"}');
  try {
    const connection = await persistAgyAcpConnection({
      homeId,
      email: "kept@example.test",
    });
    assert.equal(fs.existsSync(path.join(homes, homeId)), true);
    const stored = await providersDb.getProviderConnectionById(connection.id as string);
    const specific = stored?.providerSpecificData as Record<string, unknown>;
    assert.equal(specific.agyHome, homeId, "the row points at the home that was kept");
  } finally {
    if (previous === undefined) delete process.env.AGY_CLI_ACCOUNTS_DIR;
    else process.env.AGY_CLI_ACCOUNTS_DIR = previous;
    fs.rmSync(homes, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// ── Browser OAuth is the other way into an ACP row ──────────────────────────
//
// The ACP executor always spawns `agy` in the connection's home and the CLI
// reads its token from that home. A browser exchange therefore has to leave the
// token where the CLI looks and record the home on the row; a row that stored
// the token only in the database used to fail every turn.

test("a browser exchange writes the token into a home and stores no credential", async () => {
  const homes = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-oauth-"));
  const previous = process.env.AGY_CLI_ACCOUNTS_DIR;
  process.env.AGY_CLI_ACCOUNTS_DIR = homes;
  try {
    const connection = await persistAgyAcpOAuthConnection({
      tokenData: {
        accessToken: "browser-access",
        refreshToken: "browser-refresh",
        expiresIn: 3600,
        email: "browser@example.test",
      },
    });

    const specific = connection.providerSpecificData as Record<string, unknown>;
    assert.equal(specific.transport, "acp");
    const homeId = specific.agyHome as string;
    assert.equal(specific.agyStorage, "file");
    assert.equal(specific.authMethod, "oauth");
    assert.match(homeId, /^[a-z0-9]{16}$/);
    assert.equal(connection.authType, "none");
    assert.ok(!connection.accessToken, "the row holds no token; the CLI file does");

    const tokenFile = path.join(
      homes,
      homeId,
      ".gemini",
      "antigravity-cli",
      "antigravity-oauth-token"
    );
    const written = JSON.parse(fs.readFileSync(tokenFile, "utf8"));
    assert.equal(written.token.access_token, "browser-access");
    assert.equal(written.token.refresh_token, "browser-refresh");
    assert.equal(written.id_token_email, "browser@example.test");
    assert.ok(written.token.expiry);
  } finally {
    if (previous === undefined) delete process.env.AGY_CLI_ACCOUNTS_DIR;
    else process.env.AGY_CLI_ACCOUNTS_DIR = previous;
    fs.rmSync(homes, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("browser sign-in matches a CLI-owned row by email and leaves its previous home intact", async () => {
  const homeId = "beef1234";
  const previous = homeOf(homeId);
  assert.ok(previous);
  fs.mkdirSync(previous, { recursive: true });
  const row = await persistAgyAcpConnection({ homeId, email: "same@example.test" });
  const reconnected = await persistAgyAcpOAuthConnection({
    tokenData: { email: "SAME@example.test", accessToken: "fixture", refreshToken: "fixture" },
  });
  assert.equal(reconnected.id, row.id);
  assert.notEqual(homeIdOfAuth(reconnected), homeId);
  assert.equal(fs.existsSync(previous), true);
  assert.deepEqual(fs.readdirSync(previous), []);
});

test("a delayed legacy adoption cannot run in a second home after sign-in", async () => {
  const row = await persistAgyAcpConnection({ homeId: "deadbeef", email: "adoption@example.test" });
  const { adoptOAuthTokenHome } = await import("../../open-sse/executors/agyCliExecutor.ts");
  const homes = process.env.AGY_CLI_ACCOUNTS_DIR!;
  fs.mkdirSync(homes, { recursive: true });
  const before = fs.readdirSync(homes);
  const adopted = await adoptOAuthTokenHome({
    connectionId: String(row.id),
    accessToken: "fixture",
  });
  assert.equal(adopted, null);
  assert.deepEqual(fs.readdirSync(homes), before);
  assert.equal(
    homeIdOfAuth(await providersDb.getProviderConnectionById(String(row.id))),
    "deadbeef"
  );
});

test("an explicit browser re-auth cannot replace a different account", async () => {
  const row = await persistAgyAcpConnection({ homeId: "abcd1234", email: "owner@example.test" });
  await assert.rejects(
    () =>
      persistAgyAcpOAuthConnection({
        existing: row,
        tokenData: { email: "other@example.test", accessToken: "fixture" },
      }),
    isAgyError("account_mismatch", 409)
  );
  const stored = await providersDb.getProviderConnectionById(String(row.id));
  assert.equal(homeIdOfAuth(stored), "abcd1234");
  assert.equal(stored?.email, "owner@example.test");
});

test("a re-auth converts the existing row in place instead of forking it", async () => {
  const homes = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-oauth-convert-"));
  const previous = process.env.AGY_CLI_ACCOUNTS_DIR;
  process.env.AGY_CLI_ACCOUNTS_DIR = homes;
  try {
    // The shape the OAuth route used to leave behind: tokens, no home.
    const broken = await providersDb.createProviderConnection({
      provider: "agy-acp",
      authType: "oauth",
      email: "convert@example.test",
      accessToken: "old-access",
      refreshToken: "old-refresh",
      isActive: true,
      providerSpecificData: { clientProfile: "cli" },
    });

    const connection = await persistAgyAcpOAuthConnection({
      tokenData: {
        accessToken: "new-access",
        refreshToken: "new-refresh",
        expiresIn: 3600,
        email: "convert@example.test",
      },
      existing: broken,
    });

    assert.equal(connection.id, broken.id, "same row, not a duplicate");
    const stored = await providersDb.getProviderConnectionById(broken.id as string);
    const specific = stored?.providerSpecificData as Record<string, unknown>;
    assert.equal(specific.transport, "acp");
    assert.equal(stored?.authType, "none");
    assert.ok(!stored?.accessToken);
    const tokenFile = path.join(
      homes,
      specific.agyHome as string,
      ".gemini",
      "antigravity-cli",
      "antigravity-oauth-token"
    );
    assert.equal(JSON.parse(fs.readFileSync(tokenFile, "utf8")).token.access_token, "new-access");
    const rows = await providersDb.getRawProviderConnections({ provider: "agy-acp" });
    assert.equal(rows.filter((row) => row.email === "convert@example.test").length, 1);
  } finally {
    if (previous === undefined) delete process.env.AGY_CLI_ACCOUNTS_DIR;
    else process.env.AGY_CLI_ACCOUNTS_DIR = previous;
    fs.rmSync(homes, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
