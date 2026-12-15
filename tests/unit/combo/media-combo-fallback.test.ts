import test from "node:test";
import assert from "node:assert/strict";

import {
  hasDistinctMediaFallback,
  isTargetLocalMediaStatus,
  isTerminalMediaFailure,
  narrowMediaConnectionScope,
  pinnedConnectionIds,
} from "../../../open-sse/services/mediaComboFallback.ts";
import { runImageComboTargets } from "../../../open-sse/services/imageCombo.ts";

test("400/401/403 are target-local upstream statuses", () => {
  assert.equal(isTargetLocalMediaStatus(400), true);
  assert.equal(isTargetLocalMediaStatus(401), true);
  assert.equal(isTargetLocalMediaStatus(403), true);
  assert.equal(isTargetLocalMediaStatus(422), false);
  assert.equal(isTargetLocalMediaStatus(429), false);
  assert.equal(isTargetLocalMediaStatus(500), false);
});

test("target-local failure advances to a distinct provider", () => {
  assert.equal(
    hasDistinctMediaFallback({
      currentProvider: "openrouter",
      currentConnectionId: "or-account-a",
      remaining: [
        { target: { connectionId: null }, provider: "fal-ai" },
        { target: { connectionId: null }, provider: "openrouter" },
      ],
    }),
    true
  );
});

test("target-local failure advances to an explicitly distinct account on the same provider", () => {
  assert.equal(
    hasDistinctMediaFallback({
      currentProvider: "openrouter",
      currentConnectionId: "or-account-a",
      remaining: [{ target: { connectionId: "or-account-b" }, provider: "openrouter" }],
    }),
    true
  );
});

test("target-local failure remains terminal for the same or unpinned same-provider account", () => {
  assert.equal(
    hasDistinctMediaFallback({
      currentProvider: "openrouter",
      currentConnectionId: "or-account-a",
      remaining: [
        { target: { connectionId: "or-account-a" }, provider: "openrouter" },
        { target: {}, provider: "openrouter" },
      ],
    }),
    false
  );
});

test("credential selection honors exact combo account pins and allowlists", () => {
  assert.deepEqual(
    pinnedConnectionIds({ connectionId: "account-b", allowedConnectionIds: ["account-a"] }),
    ["account-b"]
  );
  assert.deepEqual(pinnedConnectionIds({ allowedConnectionIds: ["account-a", "account-b"] }), [
    "account-a",
    "account-b",
  ]);
  assert.equal(pinnedConnectionIds({}), null);
});

test("target account pins only narrow the caller key connection scope", () => {
  assert.deepEqual(narrowMediaConnectionScope(["account-a", "account-b"], ["account-b"]), [
    "account-b",
  ]);
  assert.deepEqual(narrowMediaConnectionScope(null, ["account-b"]), ["account-b"]);
  assert.deepEqual(narrowMediaConnectionScope(["account-a"], null), ["account-a"]);
  assert.deepEqual(narrowMediaConnectionScope(["account-a"], ["account-b"]), [
    "__omniroute_key_scope_no_connection__",
  ]);
});

async function runDistinctImageTargets(
  failure: { status: number; error: string; retryable?: boolean },
  cancelAt?: "credentials" | "dispatch"
) {
  const controller = new AbortController();
  const resolved: string[] = [];
  const lookedUp: string[] = [];
  const dispatched: string[] = [];
  const result = await runImageComboTargets(
    [
      { modelStr: "openrouter/model-a", connectionId: "or-a" },
      { modelStr: "fal-ai/model-b", connectionId: "fal-b" },
    ],
    {
      signal: cancelAt ? controller.signal : undefined,
      resolveProvider: (target) => {
        const [provider, model] = target.modelStr.split("/");
        resolved.push(provider);
        return { provider, model };
      },
      resolveCredentials: async (provider, target) => {
        lookedUp.push(provider);
        if (cancelAt === "credentials") controller.abort();
        return { connectionId: target.connectionId };
      },
      isRateLimited: () => false,
      dispatch: async ({ provider }) => {
        dispatched.push(provider);
        if (cancelAt === "dispatch") controller.abort();
        return provider === "openrouter"
          ? { success: false, ...failure }
          : { success: true, data: { data: [{ b64_json: "image" }] } };
      },
    }
  );
  return { result, resolved, lookedUp, dispatched };
}

for (const failure of [
  { status: 401, error: "expired account" },
  { status: 502, error: "bad gateway" },
]) {
  test(`image combo falls back to a distinct provider on ordinary ${failure.status}`, async () => {
    const { result, dispatched } = await runDistinctImageTargets(failure);
    assert.equal(result.outcome, "success");
    assert.equal(result.provider, "fal-ai");
    assert.deepEqual(dispatched, ["openrouter", "fal-ai"]);
    assert.equal(result.fallbackCount, 1);
  });

  test(`image combo stops at the first provider on non-retryable ${failure.status}`, async () => {
    const { result, resolved, lookedUp, dispatched } = await runDistinctImageTargets({
      ...failure,
      retryable: false,
    });
    assert.deepEqual(result, {
      outcome: "terminal",
      provider: "openrouter",
      status: failure.status,
      error: failure.error,
      fallbackCount: 0,
    });
    assert.deepEqual(resolved, ["openrouter"]);
    assert.deepEqual(lookedUp, ["openrouter"]);
    assert.deepEqual(dispatched, ["openrouter"]);
  });
}

test("an upstream cancellation stops the combo without a local abort signal", async () => {
  const { result, dispatched } = await runDistinctImageTargets({ status: 499, error: "cancelled" });
  assert.equal(result.outcome, "terminal");
  assert.equal(result.status, 499);
  assert.deepEqual(dispatched, ["openrouter"]);
});

test("a thrown dispatch does not repeat an image request or expose the exception", async () => {
  let attempts = 0;
  const result = await runImageComboTargets([{ modelStr: "a" }, { modelStr: "b" }], {
    resolveProvider: ({ modelStr }) => ({ provider: modelStr, model: "image" }),
    resolveCredentials: async () => ({ connectionId: "fixture" }),
    isRateLimited: () => false,
    dispatch: async () => {
      attempts++;
      throw new Error("private provider diagnostics");
    },
    failureLabel: "Image edit failed",
  });
  assert.equal(attempts, 1);
  assert.deepEqual(result, {
    outcome: "terminal",
    status: 500,
    error: "Image edit failed",
    provider: "a",
    fallbackCount: 0,
  });
});

for (const phase of ["credentials", "dispatch"] as const) {
  test(`image combo returns 499 when cancelled during ${phase}`, async () => {
    const { result, lookedUp, dispatched } = await runDistinctImageTargets(
      { status: 502, error: "bad gateway" },
      phase
    );
    assert.equal(result.outcome, "terminal");
    assert.equal(result.status, 499);
    assert.deepEqual(lookedUp, ["openrouter"]);
    assert.deepEqual(dispatched, phase === "credentials" ? [] : ["openrouter"]);
  });
}

test("cancellation wins over a late image success without recovery or fallback", async () => {
  const controller = new AbortController();
  const result = await runImageComboTargets([{ modelStr: "a" }, { modelStr: "b" }], {
    signal: controller.signal,
    resolveProvider: ({ modelStr }) => {
      assert.equal(modelStr, "a");
      return { provider: modelStr, model: "image" };
    },
    resolveCredentials: async () => ({ connectionId: "fixture" }),
    dispatch: async () => {
      controller.abort(new Error("private cancellation reason"));
      return { success: true, data: { data: [{ b64_json: "late" }] } };
    },
    onSuccess: async () => assert.fail("A cancelled attempt must not clear account errors"),
  });
  assert.deepEqual(result, {
    outcome: "terminal",
    provider: "a",
    status: 499,
    error: "Image request cancelled",
    fallbackCount: 0,
  });
});

test("image combo recovers the account that actually completed the edit after rotation", async () => {
  const recovered: unknown[] = [];
  const winner = { connectionId: "second" };
  const result = await runImageComboTargets([{ modelStr: "image" }], {
    resolveProvider: () => ({ provider: "antigravity", model: "image" }),
    resolveCredentials: async () => ({ connectionId: "first" }),
    dispatch: async () => ({ credentials: winner, result: { success: true, data: "image" } }),
    onSuccess: async (credentials) => {
      recovered.push(credentials);
    },
  });
  assert.equal(result.outcome, "success");
  assert.deepEqual(recovered, [winner]);
});

test("image combo keeps a target-local auth failure terminal without a distinct account", async () => {
  let dispatchCount = 0;
  const result = await runImageComboTargets(
    [{ modelStr: "openrouter/model-a", connectionId: "or-a" }, { modelStr: "openrouter/model-b" }],
    {
      resolveProvider: (target) => ({ provider: "openrouter", model: target.modelStr }),
      resolveCredentials: async (_provider, target) => ({ connectionId: target.connectionId }),
      isRateLimited: () => false,
      dispatch: async () => {
        dispatchCount += 1;
        return { success: false, status: 403, error: "account forbidden" };
      },
    }
  );

  assert.equal(result.outcome, "terminal");
  assert.equal(dispatchCount, 1);
});

test("isTerminalMediaFailure only continues on target-local status with a distinct later target", () => {
  const remainingDistinct = [{ target: { connectionId: null }, provider: "fal-ai" }];
  const remainingSame = [{ target: { connectionId: null }, provider: "openrouter" }];
  const base = {
    provider: "openrouter",
    credentials: { connectionId: "or-account-a" },
    target: { connectionId: null },
  };

  // target-local status + distinct later provider -> keep going
  assert.equal(
    isTerminalMediaFailure({ ...base, status: 403, remaining: remainingDistinct }),
    false
  );
  // target-local status + only the same unpinned provider left -> terminal
  assert.equal(isTerminalMediaFailure({ ...base, status: 403, remaining: remainingSame }), true);
  // target-local status + nothing left -> terminal
  assert.equal(isTerminalMediaFailure({ ...base, status: 401, remaining: [] }), true);
  // non target-local status is never terminal here (the caller already treats it as retryable)
  assert.equal(isTerminalMediaFailure({ ...base, status: 503, remaining: [] }), false);
  // credential connection id wins over the target pin; a different pinned account continues
  assert.equal(
    isTerminalMediaFailure({
      ...base,
      status: 400,
      remaining: [{ target: { connectionId: "or-account-b" }, provider: "openrouter" }],
    }),
    false
  );
});
