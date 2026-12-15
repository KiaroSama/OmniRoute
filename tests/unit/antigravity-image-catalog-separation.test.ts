import assert from "node:assert/strict";
import test from "node:test";

import {
  ANTIGRAVITY_PUBLIC_MODELS,
  isUserCallableAntigravityModelId,
} from "../../open-sse/config/antigravityModelAliases.ts";
import { AGY_PUBLIC_MODELS, isUserCallableAgyModelId } from "../../open-sse/config/agyModels.ts";
import { FREE_MODEL_BUDGETS } from "../../open-sse/config/freeModelCatalog.data.ts";
import {
  getImageModelEntry,
  getImageProvider,
  parseImageModel,
} from "../../open-sse/config/imageRegistry.ts";

test("Antigravity Pro aliases keep their account and accept reference images", () => {
  for (const id of ["gemini-3-pro-image", "gemini-3-pro-image-preview"]) {
    const selected = `antigravity/${id}`;
    assert.deepEqual(parseImageModel(selected), {
      provider: "antigravity",
      model: "gemini-3-pro-image",
    });
    assert.deepEqual(getImageModelEntry(selected)?.inputModalities, ["text", "image"]);
  }
  assert.equal(getImageModelEntry("gemini-3-pro-image-preview")?.provider, "gemini");
  assert.equal(getImageModelEntry("gemini/gemini-3-pro-image-preview")?.provider, "gemini");
  assert.equal(getImageModelEntry("agy-acp/gemini-3-pro-image"), null);
});

test("Antigravity and AGY chat catalogs exclude image-generation-only models", () => {
  const chatModelIds = new Set(ANTIGRAVITY_PUBLIC_MODELS.map((model) => model.id));
  const agyChatModelIds = new Set(AGY_PUBLIC_MODELS.map((model) => model.id));

  assert.equal(chatModelIds.has("gemini-3.1-flash-image"), false);
  assert.equal(chatModelIds.has("gemini-3-pro-image-preview"), false);
  assert.equal(isUserCallableAntigravityModelId("gemini-3.1-flash-image"), false);
  assert.equal(isUserCallableAntigravityModelId("gemini-3-pro-image-preview"), false);
  assert.equal(agyChatModelIds.has("gemini-3.1-flash-image"), false);
  assert.equal(isUserCallableAgyModelId("gemini-3.1-flash-image"), false);
  assert.equal(
    FREE_MODEL_BUDGETS.some(
      (model) => model.provider === "agy" && model.modelId === "gemini-3.1-flash-image"
    ),
    false
  );

  const imageProvider = getImageProvider("antigravity");
  assert.ok(imageProvider);
  assert.equal(
    imageProvider.models.some((model) => model.id === "gemini-3.1-flash-image"),
    true
  );
});
