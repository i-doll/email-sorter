import test from "node:test";
import assert from "node:assert/strict";
import { buildLearningEntry, deriveRelevantPolicies } from "../src/learning.js";

test("buildLearningEntry extracts sender and topic signals", () => {
  const entry = buildLearningEntry({
    profileId: "primary",
    folder: "INBOX",
    uid: 42,
    subject: "GitHub security alert",
    from: "GitHub <noreply@github.com>",
    snippet: "A new security alert was triggered for your repository.",
    originalCategoryId: "important",
    originalCategoryName: "Important",
    originalAction: { type: "none" },
    reviewedCategoryId: "low-priority",
    reviewedCategoryName: "Low Priority",
    reviewedAction: { type: "archive", targetFolder: "Archive" },
  });

  assert.equal(entry.senderEmail, "noreply@github.com");
  assert.equal(entry.senderDomain, "github.com");
  assert.ok(entry.topicTokens.includes("security"));
});

test("deriveRelevantPolicies prefers repeated domain corrections", () => {
  const entries = [
    buildLearningEntry({
      profileId: "primary",
      folder: "INBOX",
      uid: 1,
      subject: "GitHub notifications digest",
      from: "GitHub <noreply@github.com>",
      snippet: "Your weekly digest",
      originalCategoryId: "important",
      originalCategoryName: "Important",
      originalAction: { type: "none" },
      reviewedCategoryId: "low-priority",
      reviewedCategoryName: "Low Priority",
      reviewedAction: { type: "archive", targetFolder: "Archive" },
    }),
    buildLearningEntry({
      profileId: "primary",
      folder: "INBOX",
      uid: 2,
      subject: "GitHub actions summary",
      from: "GitHub <notifications@github.com>",
      snippet: "Daily repository summary",
      originalCategoryId: "important",
      originalCategoryName: "Important",
      originalAction: { type: "none" },
      reviewedCategoryId: "low-priority",
      reviewedCategoryName: "Low Priority",
      reviewedAction: { type: "archive", targetFolder: "Archive" },
    }),
  ];

  const policies = deriveRelevantPolicies(
    entries,
    {
      from: "GitHub <noreply@github.com>",
      subject: "GitHub notification",
      snippet: "Repository event summary",
    },
    5,
  );

  assert.equal(policies.length > 0, true);
  assert.equal(policies[0]?.kind, "sender-email");
  assert.equal(
    policies.some(
      (policy) =>
        policy.kind === "sender-domain" &&
        policy.matchValue === "github.com" &&
        policy.supportCount === 2,
    ),
    true,
  );
});
