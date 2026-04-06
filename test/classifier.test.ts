import test from "node:test";
import assert from "node:assert/strict";
import { deriveSuggestedAction, shouldAutoApply } from "../src/classifier.js";
import type { ClassificationResult } from "../src/types.js";

test("deriveSuggestedAction prefers explicit target folder", () => {
  const action = deriveSuggestedAction(
    {
      id: "newsletter",
      name: "Newsletter",
      description: "digests",
      targetFolder: "Newsletters",
    },
    "Archive",
  );

  assert.deepEqual(action, { type: "move", targetFolder: "Newsletters" });
});

test("deriveSuggestedAction falls back to archive folder", () => {
  const action = deriveSuggestedAction(
    {
      id: "low-priority",
      name: "Low Priority",
      description: "safe to archive",
      archive: true,
    },
    "Archive",
  );

  assert.deepEqual(action, { type: "archive", targetFolder: "Archive" });
});

test("shouldAutoApply only allows high confidence safe actions", () => {
  const result: ClassificationResult = {
    categoryId: "newsletter",
    confidence: 0.92,
    reason: "digest",
    needsFullBody: false,
    category: {
      id: "newsletter",
      name: "Newsletter",
      description: "digest",
      targetFolder: "Newsletters",
    },
    suggestedAction: {
      type: "move",
      targetFolder: "Newsletters",
    },
    provider: {
      providerId: "openai",
      providerLabel: "OpenAI",
      model: "gpt-4.1-mini",
    },
    mode: "auto-apply-safe-actions",
  };

  assert.equal(shouldAutoApply("auto-apply-safe-actions", result), true);
  assert.equal(shouldAutoApply("suggest-and-confirm", result), false);
});
