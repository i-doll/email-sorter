import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type {
  AppConfig,
  AppPaths,
  CategoryDefinition,
  ProfileConfig,
  ProviderConfig,
} from "./types.js";
import {
  ensureDirectory,
  resolveAppDirectory,
  resolveStateDirectory,
  slugify,
  writeJsonFile,
} from "./utils.js";

const categorySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().min(1),
  targetFolder: z.string().min(1).optional(),
  archive: z.boolean().optional(),
});

const providerBaseSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  model: z.string().min(1),
});

const providerSchema = z.discriminatedUnion("type", [
  providerBaseSchema.extend({
    type: z.literal("openai-platform"),
    apiKeySecretId: z.string().min(1),
    baseUrl: z.string().url().optional(),
  }),
  providerBaseSchema.extend({
    type: z.literal("anthropic"),
    apiKeySecretId: z.string().min(1),
    baseUrl: z.string().url().optional(),
  }),
  providerBaseSchema.extend({
    type: z.literal("openai-codex-oauth"),
    tokenSecretId: z.string().min(1),
    callbackPort: z.number().int().min(1).max(65535),
    baseUrl: z.string().url(),
  }),
]);

const configSchema = z.object({
  version: z.literal(1),
  activeProfileId: z.string().min(1),
  profiles: z
    .array(
      z.object({
        id: z.string().min(1),
        name: z.string().min(1),
        defaultMode: z.enum([
          "triage-only",
          "suggest-and-confirm",
          "auto-apply-safe-actions",
        ]),
        privacyMode: z.enum(["metadata-first", "full-body"]),
        imap: z.object({
          host: z.string().min(1),
          port: z.number().int().min(1).max(65535),
          secure: z.boolean(),
          username: z.string().min(1),
          passwordSecretId: z.string().min(1),
          defaultFolder: z.string().min(1),
          archiveFolder: z.string().min(1),
        }),
        activeProviderId: z.string().min(1),
        providers: z.array(providerSchema).min(1),
        categories: z.array(categorySchema),
      }),
    )
    .min(1),
});

export function defaultCategories(): CategoryDefinition[] {
  return [
    {
      id: "important",
      name: "Important",
      description: "Messages that need human attention soon.",
    },
    {
      id: "follow-up",
      name: "Follow Up",
      description: "Messages that need a later reply or action.",
      targetFolder: "Follow Up",
    },
    {
      id: "newsletter",
      name: "Newsletter",
      description: "Newsletters, digests, and marketing email.",
      targetFolder: "Newsletters",
    },
    {
      id: "receipts",
      name: "Receipts",
      description: "Bills, receipts, invoices, and confirmations.",
      targetFolder: "Receipts",
    },
    {
      id: "low-priority",
      name: "Low Priority",
      description: "Informational email that can be archived safely.",
      archive: true,
    },
  ];
}

export function resolveAppPaths(configPathArg?: string): AppPaths {
  const configDir = resolveAppDirectory();
  const stateDir = resolveStateDirectory();
  const configFile = configPathArg
    ? path.resolve(configPathArg)
    : path.join(configDir, "config.json");

  return {
    configFile,
    secretsFile: path.join(stateDir, "secrets.json"),
    historyFile: path.join(stateDir, "history.jsonl"),
    learningFile: path.join(stateDir, "learning.json"),
  };
}

export async function ensureAppPaths(paths: AppPaths): Promise<void> {
  await ensureDirectory(path.dirname(paths.configFile));
  await ensureDirectory(path.dirname(paths.secretsFile));
  await ensureDirectory(path.dirname(paths.historyFile));
  await ensureDirectory(path.dirname(paths.learningFile));
}

export async function loadConfig(paths: AppPaths): Promise<AppConfig | null> {
  try {
    const raw = await fs.readFile(paths.configFile, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return refreshLegacyDefaultModels(configSchema.parse(parsed));
  } catch (error) {
    const nodeError = error as NodeJS.ErrnoException;
    if (nodeError.code === "ENOENT") {
      return null;
    }

    throw error;
  }
}

export async function saveConfig(paths: AppPaths, config: AppConfig): Promise<void> {
  configSchema.parse(config);
  await writeJsonFile(paths.configFile, config, 0o600);
}

export function resolveActiveProfile(config: AppConfig): ProfileConfig {
  const profile = config.profiles.find(
    (candidate) => candidate.id === config.activeProfileId,
  );
  if (!profile) {
    throw new Error(`Active profile '${config.activeProfileId}' does not exist`);
  }

  return profile;
}

export function resolveProvider(profile: ProfileConfig): ProviderConfig {
  const provider = profile.providers.find(
    (candidate) => candidate.id === profile.activeProviderId,
  );
  if (!provider) {
    throw new Error(
      `Active provider '${profile.activeProviderId}' does not exist in profile '${profile.id}'`,
    );
  }

  return provider;
}

export function resolveCategories(profile: ProfileConfig): CategoryDefinition[] {
  const merged = new Map<string, CategoryDefinition>();
  for (const category of defaultCategories()) {
    merged.set(category.id, category);
  }
  for (const category of profile.categories) {
    merged.set(category.id, category);
  }

  return [...merged.values()];
}

export function createProfileId(name: string): string {
  return slugify(name);
}

export function createDefaultConfig(profile: ProfileConfig): AppConfig {
  return {
    version: 1,
    activeProfileId: profile.id,
    profiles: [profile],
  };
}

function refreshLegacyDefaultModels(config: AppConfig): AppConfig {
  return {
    ...config,
    profiles: config.profiles.map((profile) => ({
      ...profile,
      providers: profile.providers.map((provider) => {
        switch (provider.type) {
          case "openai-platform":
            return provider.model === "gpt-4.1-mini"
              ? { ...provider, model: "gpt-5.4-mini" }
              : provider;
          case "openai-codex-oauth":
            if (
              provider.model === "gpt-5-codex" ||
              provider.model === "gpt-5.3-codex"
            ) {
              return { ...provider, model: "gpt-5.4" };
            }

            return provider;
          case "anthropic":
            return provider.model === "claude-sonnet-4-5"
              ? { ...provider, model: "claude-sonnet-4-6" }
              : provider;
          default:
            return provider;
        }
      }),
    })),
  };
}
