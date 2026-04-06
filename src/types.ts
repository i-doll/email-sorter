export type AppMode =
  | "triage-only"
  | "suggest-and-confirm"
  | "auto-apply-safe-actions";

export type PrivacyMode = "metadata-first" | "full-body";

export type ProviderType =
  | "openai-platform"
  | "anthropic"
  | "openai-codex-oauth";

export type SecretValue = string | CodexOAuthTokens;

export interface SuggestedAction {
  type: "none" | "move" | "archive";
  targetFolder?: string | undefined;
}

export interface CategoryDefinition {
  id: string;
  name: string;
  description: string;
  targetFolder?: string | undefined;
  archive?: boolean | undefined;
}

export interface ImapSettings {
  host: string;
  port: number;
  secure: boolean;
  username: string;
  passwordSecretId: string;
  defaultFolder: string;
  archiveFolder: string;
}

export interface ProviderBase {
  id: string;
  label: string;
  type: ProviderType;
  model: string;
}

export interface OpenAIPlatformProviderConfig extends ProviderBase {
  type: "openai-platform";
  apiKeySecretId: string;
  baseUrl?: string | undefined;
}

export interface AnthropicProviderConfig extends ProviderBase {
  type: "anthropic";
  apiKeySecretId: string;
  baseUrl?: string | undefined;
}

export interface OpenAICodexOAuthProviderConfig extends ProviderBase {
  type: "openai-codex-oauth";
  tokenSecretId: string;
  callbackPort: number;
  baseUrl: string;
}

export type ProviderConfig =
  | OpenAIPlatformProviderConfig
  | AnthropicProviderConfig
  | OpenAICodexOAuthProviderConfig;

export interface ProfileConfig {
  id: string;
  name: string;
  defaultMode: AppMode;
  privacyMode: PrivacyMode;
  imap: ImapSettings;
  activeProviderId: string;
  providers: ProviderConfig[];
  categories: CategoryDefinition[];
}

export interface AppConfig {
  version: 1;
  activeProfileId: string;
  profiles: ProfileConfig[];
}

export interface EmailFolder {
  path: string;
  name: string;
  total: number;
  unseen: number;
}

export interface EmailPreview {
  uid: number;
  folder: string;
  subject: string;
  from: string;
  date: string;
  flags: string[];
}

export interface EmailContent extends EmailPreview {
  snippet: string;
  text: string;
}

export interface ProviderCapabilities {
  supportsListModels: boolean;
  supportsOAuth: boolean;
}

export interface ProviderSelection {
  providerId: string;
  providerLabel: string;
  model: string;
}

export interface ProviderClassification {
  categoryId: string;
  confidence: number;
  reason: string;
  needsFullBody: boolean;
}

export interface LearnedPolicy {
  kind: "sender-email" | "sender-domain" | "topic";
  matchValue: string;
  reviewedCategoryId: string;
  reviewedCategoryName: string;
  reviewedAction: SuggestedAction;
  supportCount: number;
  relevance: number;
  summary: string;
}

export interface LearningEntry {
  id: string;
  profileId: string;
  folder: string;
  uid: number;
  subject: string;
  from: string;
  snippet: string;
  senderEmail?: string | undefined;
  senderDomain?: string | undefined;
  topicTokens: string[];
  originalCategoryId?: string | null | undefined;
  originalCategoryName?: string | null | undefined;
  originalAction: SuggestedAction;
  reviewedCategoryId: string;
  reviewedCategoryName: string;
  reviewedAction: SuggestedAction;
  timestamp: string;
}

export interface ClassificationResult extends ProviderClassification {
  category: CategoryDefinition;
  suggestedAction: SuggestedAction;
  provider: ProviderSelection;
  mode: AppMode;
}

export interface HistoryEntry {
  timestamp: string;
  folder: string;
  uid: number;
  subject: string;
  providerId: string;
  mode: AppMode;
  categoryId: string;
  confidence: number;
  suggestedAction: SuggestedAction;
  appliedAction?: SuggestedAction;
}

export interface AppPaths {
  configFile: string;
  secretsFile: string;
  historyFile: string;
  learningFile: string;
}

export interface ParsedArgs {
  configPath?: string | undefined;
}

export interface CodexOAuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  accountId: string;
}

export interface ClassifierInput {
  preview: EmailPreview;
  snippet: string;
  fullBody?: string;
  categories: CategoryDefinition[];
  learnedPolicies?: LearnedPolicy[] | undefined;
  currentTimestamp?: string | undefined;
  privacyMode: PrivacyMode;
}

export interface LlmProviderClient {
  readonly config: ProviderConfig;
  readonly capabilities: ProviderCapabilities;
  classifyEmail(input: ClassifierInput): Promise<ProviderClassification>;
  healthCheck(): Promise<string>;
}
