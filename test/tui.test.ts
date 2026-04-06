import test from "node:test";
import assert from "node:assert/strict";
import {
  buildBatchActionChoices,
  estimatePaneContentWidth,
  getBatchStatusColor,
  getBatchTableColumnWidths,
  getClassificationColor,
  getVisibleItems,
  getVisibleWindow,
  getScrollCountLabel,
  getScrollbarMetrics,
  isPaneSwitchKey,
  nextFocusArea,
  normalizeSenderDomain,
  parseSuggestedActionChoice,
  renderMessageLine,
  resolveChoiceIndex,
  resolveModelSelection,
  resolveBatchSizeInput,
  serializeSuggestedAction,
  getStableAccentColor,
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

test("getVisibleWindow reports range metadata for long lists", () => {
  const window = getVisibleWindow(
    Array.from({ length: 20 }, (_, index) => index),
    10,
    5,
  );

  assert.deepEqual(window.visibleItems.map(({ index }) => index), [8, 9, 10, 11, 12]);
  assert.equal(window.startIndex, 8);
  assert.equal(window.endIndex, 12);
  assert.equal(window.safeSelectedIndex, 10);
  assert.equal(window.hasOverflow, true);
});

test("renderMessageLine reserves room for prefix and separator on narrow widths", () => {
  const line = renderMessageLine(
    {
      uid: 1,
      folder: "INBOX",
      subject: "Very long subject line that would normally consume the row",
      from: '"Sender Name" <person@example.com>',
      date: "2026-04-06T12:00:00.000Z",
      flags: [],
    },
    0,
    0,
    23,
  );

  assert.equal(line.length <= 23, true);
  assert.equal(line.includes(" | "), true);
  assert.equal(line.includes("@"), true);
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

test("normalizeSenderDomain extracts domains from sender strings", () => {
  assert.equal(
    normalizeSenderDomain('"Steam Support" <noreply@steampowered.com>'),
    "steampowered.com",
  );
  assert.equal(normalizeSenderDomain("alerts@github.com"), "github.com");
  assert.equal(normalizeSenderDomain("No sender"), null);
});

test("getStableAccentColor is deterministic for the same seed", () => {
  assert.equal(getStableAccentColor("github.com"), getStableAccentColor("github.com"));
  assert.notEqual(getStableAccentColor(null), "");
});

test("getBatchTableColumnWidths allocates the full table width", () => {
  const widths = getBatchTableColumnWidths(100);
  assert.equal(
    widths.marker + widths.subject + widths.sender + widths.category + widths.action,
    100,
  );
  assert.equal(widths.subject >= 18, true);
});

test("estimatePaneContentWidth leaves room for chrome", () => {
  assert.equal(estimatePaneContentWidth(120, 1), 114);
  assert.equal(estimatePaneContentWidth(120, 0.4, 2), 42);
});

test("getScrollbarMetrics reflects top middle and bottom scroll positions", () => {
  const top = getScrollbarMetrics(getVisibleWindow(Array.from({ length: 20 }, (_, i) => i), 0, 5));
  const middle = getScrollbarMetrics(getVisibleWindow(Array.from({ length: 20 }, (_, i) => i), 10, 5));
  const bottom = getScrollbarMetrics(getVisibleWindow(Array.from({ length: 20 }, (_, i) => i), 19, 5));

  assert.deepEqual(top, { thumbStart: 0, thumbSize: 1, trackSize: 5 });
  assert.equal((middle?.thumbStart ?? -1) > 0, true);
  assert.deepEqual(bottom, { thumbStart: 4, thumbSize: 1, trackSize: 5 });
});

test("getScrollCountLabel reports selected and end positions", () => {
  const selectedWindow = getVisibleWindow(
    Array.from({ length: 42 }, (_, index) => index),
    7,
    10,
  );
  const endWindow = getVisibleWindow(
    Array.from({ length: 42 }, (_, index) => index),
    0,
    10,
  );

  assert.equal(getScrollCountLabel(selectedWindow), "8/42");
  assert.equal(getScrollCountLabel(endWindow, "end"), "10/42");
});

test("getBatchStatusColor reflects apply and error states", () => {
  assert.equal(
    getBatchStatusColor({ status: "applied", edited: false }),
    "green",
  );
  assert.equal(
    getBatchStatusColor({ status: "apply-failed", edited: false }),
    "red",
  );
  assert.equal(
    getBatchStatusColor({
      status: "pending",
      edited: true,
      classificationError: "bad request",
    }),
    "magenta",
  );
});

test("getClassificationColor prefers category tone when present", () => {
  const categoryColor = getClassificationColor(
    "receipts",
    "Receipts",
    { type: "move", targetFolder: "Receipts" },
  );

  assert.equal(categoryColor, getStableAccentColor("receipts"));
  assert.equal(
    getClassificationColor(null, "", { type: "archive", targetFolder: "Archive" }),
    "yellow",
  );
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
