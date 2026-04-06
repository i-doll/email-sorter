import test from "node:test";
import assert from "node:assert/strict";
import {
  buildSystemPrompt,
  buildUserPrompt,
  classifyMessage,
  deriveSuggestedAction,
  shouldAutoApply,
} from "../src/classifier.js";
import type {
  CategoryDefinition,
  ClassificationResult,
  ClassifierInput,
  LearnedPolicy,
  LlmProviderClient,
  ProviderClassification,
} from "../src/types.js";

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

test("buildUserPrompt strips control characters from email text", () => {
  const input: ClassifierInput = {
    preview: {
      uid: 1,
      folder: "INBOX",
      subject: "Hello\u0000World",
      from: "sender\u0007@example.com",
      date: "2026-04-06",
      flags: [],
    },
    snippet: "Short\u000Bsnippet",
    fullBody: "Body\u0000with\u0008controls",
    categories: [
      {
        id: "important",
        name: "Important",
        description: "Needs attention",
      },
    ],
    privacyMode: "metadata-first",
  };

  const prompt = buildUserPrompt(input);
  assert.equal(prompt.includes("\u0000"), false);
  assert.equal(prompt.includes("\u0007"), false);
  assert.equal(prompt.includes("\u0008"), false);
  assert.equal(prompt.includes("\u000B"), false);
});

test("buildSystemPrompt includes learned policy guidance", () => {
  const learnedPolicies: LearnedPolicy[] = [
    {
      kind: "sender-domain",
      matchValue: "github.com",
      reviewedCategoryId: "low-priority",
      reviewedCategoryName: "Low Priority",
      reviewedAction: { type: "archive", targetFolder: "Archive" },
      supportCount: 3,
      relevance: 93,
      summary:
        "Manual corrections suggest emails from the github.com domain usually belong to Low Priority and should archive to Archive. Support 3.",
    },
  ];

  const prompt = buildSystemPrompt(
    [
      {
        id: "low-priority",
        name: "Low Priority",
        description: "safe to archive",
        archive: true,
      },
    ],
    learnedPolicies,
    "2026-04-06T12:00:00.000Z",
  );

  assert.equal(prompt.includes("Relevant learned mailbox behavior"), true);
  assert.equal(prompt.includes("github.com"), true);
  assert.equal(prompt.includes("Current time: 2026-04-06T12:00:00.000Z"), true);
  assert.equal(
    prompt.includes("Older emails are more likely to be archivable"),
    true,
  );
});

test("classifyMessage reuses the same current timestamp across provider calls", async () => {
  const seenInputs: ClassifierInput[] = [];
  const categories: CategoryDefinition[] = [
    {
      id: "low-priority",
      name: "Low Priority",
      description: "safe to archive",
      archive: true,
    },
  ];

  const provider: LlmProviderClient = {
    config: {
      id: "provider",
      label: "OpenAI",
      type: "openai-platform",
      model: "gpt-5.4-mini",
      apiKeySecretId: "openai",
    },
    capabilities: {
      supportsListModels: false,
      supportsOAuth: false,
    },
    async classifyEmail(input: ClassifierInput): Promise<ProviderClassification> {
      seenInputs.push(input);
      return {
        categoryId: "low-priority",
        confidence: 0.91,
        reason: input.fullBody ? "full body used" : "need more context",
        needsFullBody: !input.fullBody,
      };
    },
    async healthCheck(): Promise<string> {
      return "ok";
    },
  };

  const result = await classifyMessage(
    provider,
    {
      uid: 1,
      folder: "INBOX",
      subject: "Old newsletter",
      from: "digest@example.com",
      date: "2026-03-01T12:00:00.000Z",
      flags: [],
      snippet: "Weekly digest",
      text: "Full message body",
    },
    categories,
    {
      providerId: "provider",
      providerLabel: "OpenAI",
      model: "gpt-5.4-mini",
    },
    "suggest-and-confirm",
    "metadata-first",
    "Archive",
  );

  assert.equal(seenInputs.length, 2);
  assert.equal(seenInputs[0]?.currentTimestamp, seenInputs[1]?.currentTimestamp);
  assert.match(seenInputs[0]?.currentTimestamp ?? "", /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(result.suggestedAction.type, "archive");
});
