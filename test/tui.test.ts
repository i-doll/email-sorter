import test from "node:test";
import assert from "node:assert/strict";
import {
  buildBatchActionChoices,
  getVisibleItems,
  isPaneSwitchKey,
  nextFocusArea,
  parseSuggestedActionChoice,
  resolveChoiceIndex,
  resolveModelSelection,
  resolveBatchSizeInput,
  serializeSuggestedAction,
  upsertActiveProvider,
} from "../src/tui.js";
import type { ProfileConfig } from "../src/types.js";

test("resolveModelSelection supports numeric provider choices", () => {
  assert.equal(resolveModelSelection("openai-platform", "2"), "gpt-5.4-mini");
  assert.equal(resolveModelSelection("openai-codex-oauth", "1"), "gpt-5.4");
  assert.equal(
    resolveModelSelection("openai-codex-oauth", "6"),
    "gpt-5.1-codex-max",
  );
  assert.equal(resolveModelSelection("anthropic", "3"), "claude-haiku-4-5");
});

test("resolveModelSelection preserves exact and custom ids", () => {
  assert.equal(
    resolveModelSelection("openai-platform", "gpt-5.4-nano"),
    "gpt-5.4-nano",
  );
  assert.equal(
    resolveModelSelection("anthropic", "claude-sonnet-4-6"),
    "claude-sonnet-4-6",
  );
  assert.equal(
    resolveModelSelection("openai-platform", "custom-model-id"),
    "custom-model-id",
  );
});

test("isPaneSwitchKey handles Ink tab metadata and raw tab input", () => {
  assert.equal(isPaneSwitchKey("", { tab: true }), true);
  assert.equal(isPaneSwitchKey("\t", {}), true);
  assert.equal(isPaneSwitchKey("", {}), false);
});

test("nextFocusArea cycles batch pane when results exist", () => {
  assert.equal(nextFocusArea("folders", false), "messages");
  assert.equal(nextFocusArea("messages", false), "folders");
  assert.equal(nextFocusArea("folders", true), "messages");
  assert.equal(nextFocusArea("messages", true), "batch");
  assert.equal(nextFocusArea("batch", true), "folders");
});

test("getVisibleItems scrolls around the selected index", () => {
  const items = Array.from({ length: 20 }, (_, index) => index);
  assert.deepEqual(
    getVisibleItems(items, 0, 5).map(({ index }) => index),
    [0, 1, 2, 3, 4],
  );
  assert.deepEqual(
    getVisibleItems(items, 10, 5).map(({ index }) => index),
    [8, 9, 10, 11, 12],
  );
  assert.deepEqual(
    getVisibleItems(items, 19, 5).map(({ index }) => index),
    [15, 16, 17, 18, 19],
  );
});

test("resolveBatchSizeInput validates and clamps values", () => {
  assert.equal(resolveBatchSizeInput("100", 50), 100);
  assert.equal(resolveBatchSizeInput("0", 50), 50);
  assert.equal(resolveBatchSizeInput("abc", 50), 50);
  assert.equal(resolveBatchSizeInput("9999", 50), 500);
});

test("batch review action helpers round-trip actions and choices", () => {
  assert.deepEqual(parseSuggestedActionChoice("none"), { type: "none" });
  assert.deepEqual(parseSuggestedActionChoice("move:Newsletters"), {
    type: "move",
    targetFolder: "Newsletters",
  });
  assert.deepEqual(parseSuggestedActionChoice("archive:Archive"), {
    type: "archive",
    targetFolder: "Archive",
  });
  assert.equal(
    serializeSuggestedAction({ type: "move", targetFolder: "Receipts" }),
    "move:Receipts",
  );
  assert.equal(
    buildBatchActionChoices(
      {
        id: "newsletter",
        name: "Newsletter",
        description: "Digest mail",
        targetFolder: "Newsletters",
      },
      "Archive",
    ).length,
    3,
  );
});

test("resolveChoiceIndex matches by value and falls back to zero", () => {
  const choices = [
    { value: "important" },
    { value: "newsletter" },
    { value: "receipts" },
  ];
  assert.equal(resolveChoiceIndex(choices, "newsletter"), 1);
  assert.equal(resolveChoiceIndex(choices, "missing"), 0);
});

test("upsertActiveProvider replaces the active provider config", () => {
  const profile: ProfileConfig = {
    id: "primary",
    name: "Primary",
    defaultMode: "suggest-and-confirm",
    privacyMode: "metadata-first",
    imap: {
      host: "imap.example.com",
      port: 993,
      secure: true,
      username: "person@example.com",
      passwordSecretId: "imap",
      defaultFolder: "INBOX",
      archiveFolder: "Archive",
    },
    activeProviderId: "old-provider",
    providers: [
      {
        id: "old-provider",
        label: "OpenAI",
        type: "openai-platform",
        model: "gpt-5.4-mini",
        apiKeySecretId: "openai",
      },
    ],
    categories: [],
  };

  const updated = upsertActiveProvider(profile, {
    id: "new-provider",
    label: "Anthropic",
    type: "anthropic",
    model: "claude-sonnet-4-6",
    apiKeySecretId: "anthropic",
  });

  assert.equal(updated.activeProviderId, "new-provider");
  assert.equal(updated.providers.length, 1);
  assert.equal(updated.providers[0]?.type, "anthropic");
});
