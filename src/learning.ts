import fs from "node:fs/promises";
import { z } from "zod";
import type {
  AppPaths,
  EmailContent,
  LearnedPolicy,
  LearningEntry,
  SuggestedAction,
} from "./types.js";
import { ensureParentDir, nowIso, sanitizePromptText } from "./utils.js";

const suggestedActionSchema = z.object({
  type: z.enum(["none", "move", "archive"]),
  targetFolder: z.string().min(1).optional(),
});

const learningEntrySchema = z.object({
  id: z.string().min(1),
  profileId: z.string().min(1),
  folder: z.string().min(1),
  uid: z.number().int().nonnegative(),
  subject: z.string(),
  from: z.string(),
  snippet: z.string(),
  senderEmail: z.string().min(1).optional(),
  senderDomain: z.string().min(1).optional(),
  topicTokens: z.array(z.string().min(1)),
  originalCategoryId: z.string().min(1).nullable().optional(),
  originalCategoryName: z.string().min(1).nullable().optional(),
  originalAction: suggestedActionSchema,
  reviewedCategoryId: z.string().min(1),
  reviewedCategoryName: z.string().min(1),
  reviewedAction: suggestedActionSchema,
  timestamp: z.string().min(1),
});

const learningFileSchema = z.object({
  version: z.literal(1),
  entries: z.array(learningEntrySchema),
});

type LearningFile = z.infer<typeof learningFileSchema>;

const TOPIC_STOP_WORDS = new Set([
  "about",
  "account",
  "been",
  "below",
  "click",
  "digest",
  "email",
  "from",
  "github",
  "google",
  "have",
  "https",
  "just",
  "message",
  "notifications",
  "please",
  "regards",
  "reply",
  "sent",
  "subject",
  "team",
  "thank",
  "that",
  "there",
  "this",
  "update",
  "with",
  "your",
]);

interface PolicyGroup {
  kind: LearnedPolicy["kind"];
  matchValue: string;
  reviewedCategoryId: string;
  reviewedCategoryName: string;
  reviewedAction: SuggestedAction;
  supportCount: number;
}

export interface LearningEntryInput {
  profileId: string;
  folder: string;
  uid: number;
  subject: string;
  from: string;
  snippet: string;
  originalCategoryId?: string | null | undefined;
  originalCategoryName?: string | null | undefined;
  originalAction: SuggestedAction;
  reviewedCategoryId: string;
  reviewedCategoryName: string;
  reviewedAction: SuggestedAction;
  timestamp?: string | undefined;
}

export class LearningStore {
  private cache: LearningFile | null = null;

  constructor(private readonly paths: AppPaths) {}

  async readAll(): Promise<LearningFile> {
    if (this.cache) {
      return this.cache;
    }

    try {
      const raw = await fs.readFile(this.paths.learningFile, "utf8");
      const parsed = learningFileSchema.parse(JSON.parse(raw) as unknown);
      this.cache = parsed;
      return parsed;
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === "ENOENT") {
        const empty = { version: 1, entries: [] } satisfies LearningFile;
        this.cache = empty;
        return empty;
      }

      throw error;
    }
  }

  async upsert(entry: LearningEntry): Promise<void> {
    const current = await this.readAll();
    const nextEntries = current.entries.filter(
      (candidate) => candidate.id !== entry.id,
    );
    nextEntries.push(entry);
    const next = { version: 1, entries: nextEntries } satisfies LearningFile;
    this.cache = next;
    await this.writeAll(next);
  }

  async remove(entryId: string): Promise<void> {
    const current = await this.readAll();
    const next = {
      version: 1,
      entries: current.entries.filter((entry) => entry.id !== entryId),
    } satisfies LearningFile;
    this.cache = next;
    await this.writeAll(next);
  }

  async list(profileId?: string): Promise<LearningEntry[]> {
    const current = await this.readAll();
    if (!profileId) {
      return current.entries;
    }

    return current.entries.filter((entry) => entry.profileId === profileId);
  }

  async findRelevantPolicies(
    profileId: string,
    email: Pick<EmailContent, "from" | "subject" | "snippet">,
    limit = 5,
  ): Promise<LearnedPolicy[]> {
    const entries = await this.list(profileId);
    return deriveRelevantPolicies(entries, email, limit);
  }

  private async writeAll(value: LearningFile): Promise<void> {
    await ensureParentDir(this.paths.learningFile);
    await fs.writeFile(this.paths.learningFile, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  }
}

export function buildLearningEntry(
  input: LearningEntryInput,
): LearningEntry {
  const senderEmail = extractSenderEmail(input.from);
  const senderDomain = senderEmail?.split("@")[1]?.toLowerCase();
  const topicTokens = extractTopicTokens(input.subject, input.snippet);

  return {
    id: buildLearningEntryId(input.profileId, input.folder, input.uid),
    profileId: input.profileId,
    folder: input.folder,
    uid: input.uid,
    subject: sanitizePromptText(input.subject),
    from: sanitizePromptText(input.from),
    snippet: sanitizePromptText(input.snippet),
    ...(senderEmail ? { senderEmail } : {}),
    ...(senderDomain ? { senderDomain } : {}),
    topicTokens,
    ...(input.originalCategoryId !== undefined
      ? { originalCategoryId: input.originalCategoryId }
      : {}),
    ...(input.originalCategoryName !== undefined
      ? { originalCategoryName: input.originalCategoryName }
      : {}),
    originalAction: input.originalAction,
    reviewedCategoryId: input.reviewedCategoryId,
    reviewedCategoryName: input.reviewedCategoryName,
    reviewedAction: input.reviewedAction,
    timestamp: input.timestamp ?? nowIso(),
  };
}

export function buildLearningEntryId(
  profileId: string,
  folder: string,
  uid: number,
): string {
  return `${profileId}:${folder}:${uid}`;
}

export function deriveRelevantPolicies(
  entries: LearningEntry[],
  email: Pick<EmailContent, "from" | "subject" | "snippet">,
  limit = 5,
): LearnedPolicy[] {
  const senderEmail = extractSenderEmail(email.from);
  const senderDomain = senderEmail?.split("@")[1]?.toLowerCase();
  const topicTokens = new Set(extractTopicTokens(email.subject, email.snippet));

  return derivePolicies(entries)
    .map((policy) => {
      let relevance = 0;
      if (
        policy.kind === "sender-email" &&
        senderEmail &&
        policy.matchValue === senderEmail
      ) {
        relevance = 120 + policy.supportCount;
      } else if (
        policy.kind === "sender-domain" &&
        senderDomain &&
        policy.matchValue === senderDomain
      ) {
        relevance = 90 + policy.supportCount;
      } else if (
        policy.kind === "topic" &&
        topicTokens.has(policy.matchValue)
      ) {
        relevance = 60 + policy.supportCount;
      }

      return relevance > 0 ? { ...policy, relevance } : null;
    })
    .filter((policy): policy is LearnedPolicy => policy !== null)
    .sort(
      (left, right) =>
        right.relevance - left.relevance ||
        right.supportCount - left.supportCount ||
        left.summary.localeCompare(right.summary),
    )
    .slice(0, limit);
}

function derivePolicies(entries: LearningEntry[]): LearnedPolicy[] {
  const grouped = new Map<string, PolicyGroup>();

  for (const entry of entries) {
    if (entry.senderEmail) {
      addPolicyGroup(grouped, "sender-email", entry.senderEmail, entry);
    }
    if (entry.senderDomain) {
      addPolicyGroup(grouped, "sender-domain", entry.senderDomain, entry);
    }
    for (const token of entry.topicTokens) {
      addPolicyGroup(grouped, "topic", token, entry);
    }
  }

  return [...grouped.values()]
    .filter((group) =>
      group.kind === "sender-email" ? group.supportCount >= 1 : group.supportCount >= 2,
    )
    .map((group) => ({
      kind: group.kind,
      matchValue: group.matchValue,
      reviewedCategoryId: group.reviewedCategoryId,
      reviewedCategoryName: group.reviewedCategoryName,
      reviewedAction: group.reviewedAction,
      supportCount: group.supportCount,
      relevance: 0,
      summary: buildPolicySummary(group),
    }));
}

function addPolicyGroup(
  grouped: Map<string, PolicyGroup>,
  kind: LearnedPolicy["kind"],
  matchValue: string,
  entry: LearningEntry,
): void {
  const actionKey = actionToKey(entry.reviewedAction);
  const key = [
    kind,
    matchValue,
    entry.reviewedCategoryId,
    actionKey,
  ].join("|");
  const existing = grouped.get(key);
  if (existing) {
    existing.supportCount += 1;
    return;
  }

  grouped.set(key, {
    kind,
    matchValue,
    reviewedCategoryId: entry.reviewedCategoryId,
    reviewedCategoryName: entry.reviewedCategoryName,
    reviewedAction: entry.reviewedAction,
    supportCount: 1,
  });
}

function buildPolicySummary(group: PolicyGroup): string {
  const actionText = describeSuggestedAction(group.reviewedAction);
  switch (group.kind) {
    case "sender-email":
      return `Manual corrections suggest emails from ${group.matchValue} usually belong to ${group.reviewedCategoryName} and should ${actionText}. Support ${group.supportCount}.`;
    case "sender-domain":
      return `Manual corrections suggest emails from the ${group.matchValue} domain usually belong to ${group.reviewedCategoryName} and should ${actionText}. Support ${group.supportCount}.`;
    case "topic":
      return `Manual corrections suggest emails about "${group.matchValue}" usually belong to ${group.reviewedCategoryName} and should ${actionText}. Support ${group.supportCount}.`;
    default:
      return "";
  }
}

function extractSenderEmail(from: string): string | undefined {
  const angleMatch = from.match(/<([^>]+)>/);
  const value =
    angleMatch?.[1] ??
    from.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0];
  return value?.trim().toLowerCase();
}

function extractTopicTokens(subject: string, snippet: string): string[] {
  const tokens = `${subject} ${snippet}`
    .toLowerCase()
    .match(/[a-z0-9]{4,}/g);
  if (!tokens) {
    return [];
  }

  const unique = new Set<string>();
  for (const token of tokens) {
    if (TOPIC_STOP_WORDS.has(token)) {
      continue;
    }

    unique.add(token);
    if (unique.size >= 6) {
      break;
    }
  }

  return [...unique];
}

function actionToKey(action: SuggestedAction): string {
  return `${action.type}:${action.targetFolder ?? ""}`;
}

function describeSuggestedAction(action: SuggestedAction): string {
  switch (action.type) {
    case "move":
      return `move to ${action.targetFolder ?? "(missing target)"}`;
    case "archive":
      return `archive to ${action.targetFolder ?? "(missing target)"}`;
    default:
      return "make no mailbox change";
  }
}
