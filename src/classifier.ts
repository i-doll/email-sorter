import { z } from "zod";
import type {
  AppMode,
  CategoryDefinition,
  ClassificationResult,
  ClassifierInput,
  EmailContent,
  LearnedPolicy,
  LlmProviderClient,
  PrivacyMode,
  ProviderSelection,
  SuggestedAction,
} from "./types.js";
import { clip, extractJsonBlock, nowIso, sanitizePromptText } from "./utils.js";

const providerClassificationSchema = z.object({
  categoryId: z.string().min(1),
  confidence: z.number().min(0).max(1),
  reason: z.string().min(1),
  needsFullBody: z.boolean(),
});

export function buildSystemPrompt(
  categories: CategoryDefinition[],
  learnedPolicies: LearnedPolicy[] = [],
  currentTimestamp = nowIso(),
): string {
  const categoriesText = categories
    .map(
      (category) =>
        `- ${sanitizePromptText(category.id)}: ${sanitizePromptText(category.name)}. ${sanitizePromptText(category.description)}`,
    )
    .join("\n");

  return sanitizePromptText([
    "You classify email into exactly one category.",
    "Use learned mailbox behavior as guidance, not as a hard rule.",
    `Current time: ${sanitizePromptText(currentTimestamp)}`,
    "Email age matters for triage. Older emails are more likely to be archivable when they are no longer time-sensitive.",
    "Return JSON only.",
    "JSON shape:",
    '{"categoryId":"string","confidence":0.0,"reason":"short string","needsFullBody":false}',
    "Only use one of these category ids:",
    categoriesText,
    ...(learnedPolicies.length > 0
      ? [
          "Relevant learned mailbox behavior from prior manual corrections:",
          ...learnedPolicies.map((policy) => `- ${sanitizePromptText(policy.summary)}`),
        ]
      : []),
    "Set needsFullBody=true only when the snippet is insufficient and a fuller body is required.",
  ].join("\n"));
}

export function buildUserPrompt(input: ClassifierInput): string {
  const body = input.fullBody
    ? sanitizePromptText(clip(input.fullBody, 6000))
    : "(not provided)";
  return [
    `Subject: ${sanitizePromptText(input.preview.subject || "(no subject)")}`,
    `From: ${sanitizePromptText(input.preview.from || "(unknown sender)")}`,
    `Date: ${sanitizePromptText(input.preview.date || "(unknown date)")}`,
    `Snippet: ${sanitizePromptText(clip(input.snippet || "(empty)", 1200))}`,
    `Full body available: ${input.fullBody ? "yes" : "no"}`,
    `Full body: ${body}`,
    `Privacy mode: ${input.privacyMode}`,
  ].join("\n");
}

export function parseProviderJson(rawText: string): z.infer<
  typeof providerClassificationSchema
> {
  const jsonBlock = extractJsonBlock(rawText);
  if (!jsonBlock) {
    throw new Error(`Provider did not return JSON: ${rawText}`);
  }

  return providerClassificationSchema.parse(JSON.parse(jsonBlock) as unknown);
}

export function deriveSuggestedAction(
  category: CategoryDefinition,
  archiveFolder: string,
): SuggestedAction {
  if (category.targetFolder) {
    return { type: "move", targetFolder: category.targetFolder };
  }

  if (category.archive) {
    return { type: "archive", targetFolder: archiveFolder };
  }

  return { type: "none" };
}

export function shouldAutoApply(
  mode: AppMode,
  result: ClassificationResult,
): boolean {
  return (
    mode === "auto-apply-safe-actions" &&
    result.suggestedAction.type !== "none" &&
    result.confidence >= 0.88
  );
}

export async function classifyMessage(
  provider: LlmProviderClient,
  email: EmailContent,
  categories: CategoryDefinition[],
  providerSelection: ProviderSelection,
  mode: AppMode,
  privacyMode: PrivacyMode,
  archiveFolder: string,
  learnedPolicies: LearnedPolicy[] = [],
): Promise<ClassificationResult> {
  const currentTimestamp = nowIso();
  const initial = await provider.classifyEmail({
    preview: email,
    snippet: email.snippet,
    categories,
    learnedPolicies,
    currentTimestamp,
    privacyMode,
  });

  const response =
    initial.needsFullBody && privacyMode === "metadata-first"
      ? await provider.classifyEmail({
        preview: email,
        snippet: email.snippet,
        fullBody: email.text,
        categories,
        learnedPolicies,
        currentTimestamp,
        privacyMode,
      })
      : initial;

  const category =
    categories.find((candidate) => candidate.id === response.categoryId) ??
    categories[0];

  if (!category) {
    throw new Error("At least one category must be configured");
  }

  return {
    ...response,
    category,
    suggestedAction: deriveSuggestedAction(category, archiveFolder),
    provider: providerSelection,
    mode,
  };
}
