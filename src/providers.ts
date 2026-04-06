import { z } from "zod";
import { buildSystemPrompt, buildUserPrompt, parseProviderJson } from "./classifier.js";
import {
  OPENAI_CODEX_BASE_URL,
  refreshCodexTokens,
} from "./oauth.js";
import { SecretStore } from "./secrets.js";
import type {
  AnthropicProviderConfig,
  ClassifierInput,
  CodexOAuthTokens,
  LlmProviderClient,
  OpenAICodexOAuthProviderConfig,
  OpenAIPlatformProviderConfig,
  ProviderCapabilities,
  ProviderClassification,
  ProviderConfig,
} from "./types.js";

const openAiResponseSchema = z.object({
  output_text: z.string().optional(),
  output: z
    .array(
      z.object({
        content: z
          .array(
            z.object({
              type: z.string(),
              text: z.string().optional(),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
});

const anthropicResponseSchema = z.object({
  content: z.array(
    z.object({
      type: z.string(),
      text: z.string().optional(),
    }),
  ),
});

function extractOpenAiText(raw: unknown): string {
  const parsed = openAiResponseSchema.parse(raw);
  if (parsed.output_text?.trim()) {
    return parsed.output_text;
  }

  return (
    parsed.output
      ?.flatMap((item) => item.content ?? [])
      .filter((item) => item.type === "output_text" || item.type === "text")
      .map((item) => item.text ?? "")
      .join("\n")
      .trim() ?? ""
  );
}

function extractAnthropicText(raw: unknown): string {
  const parsed = anthropicResponseSchema.parse(raw);
  return parsed.content
    .filter((item) => item.type === "text")
    .map((item) => item.text ?? "")
    .join("\n")
    .trim();
}

async function fetchJson(
  url: string,
  init: RequestInit,
  errorPrefix: string,
): Promise<unknown> {
  const response = await fetch(url, init);
  if (!response.ok) {
    throw new Error(
      `${errorPrefix} (${response.status}): ${await response.text()}`,
    );
  }

  return (await response.json()) as unknown;
}

abstract class BaseProvider implements LlmProviderClient {
  abstract readonly config: ProviderConfig;
  abstract readonly capabilities: ProviderCapabilities;

  protected buildPrompts(input: ClassifierInput): {
    system: string;
    user: string;
  } {
    return {
      system: buildSystemPrompt(
        input.categories,
        input.learnedPolicies ?? [],
        input.currentTimestamp,
      ),
      user: buildUserPrompt(input),
    };
  }

  abstract classifyEmail(input: ClassifierInput): Promise<ProviderClassification>;

  async healthCheck(): Promise<string> {
    return `${this.config.label} (${this.config.model}) ready`;
  }
}

class OpenAIPlatformProvider extends BaseProvider {
  readonly capabilities = {
    supportsListModels: false,
    supportsOAuth: false,
  } satisfies ProviderCapabilities;

  constructor(
    readonly config: OpenAIPlatformProviderConfig,
    private readonly secrets: SecretStore,
  ) {
    super();
  }

  async classifyEmail(input: ClassifierInput): Promise<ProviderClassification> {
    const apiKey = await this.secrets.requireString(this.config.apiKeySecretId);
    const prompt = this.buildPrompts(input);
    const responseJson = await fetchJson(
      `${this.config.baseUrl ?? "https://api.openai.com/v1"}/responses`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: this.config.model,
          store: false,
          input: [
            {
              role: "system",
              content: [{ type: "input_text", text: prompt.system }],
            },
            {
              role: "user",
              content: [{ type: "input_text", text: prompt.user }],
            },
          ],
        }),
      },
      "OpenAI Platform request failed",
    );

    return parseProviderJson(extractOpenAiText(responseJson));
  }
}

class AnthropicProvider extends BaseProvider {
  readonly capabilities = {
    supportsListModels: false,
    supportsOAuth: false,
  } satisfies ProviderCapabilities;

  constructor(
    readonly config: AnthropicProviderConfig,
    private readonly secrets: SecretStore,
  ) {
    super();
  }

  async classifyEmail(input: ClassifierInput): Promise<ProviderClassification> {
    const apiKey = await this.secrets.requireString(this.config.apiKeySecretId);
    const prompt = this.buildPrompts(input);
    const responseJson = await fetchJson(
      `${this.config.baseUrl ?? "https://api.anthropic.com"}/v1/messages`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: this.config.model,
          max_tokens: 700,
          system: prompt.system,
          messages: [{ role: "user", content: prompt.user }],
        }),
      },
      "Anthropic request failed",
    );

    return parseProviderJson(extractAnthropicText(responseJson));
  }
}

async function refreshIfNeeded(
  config: OpenAICodexOAuthProviderConfig,
  tokens: CodexOAuthTokens,
  secrets: SecretStore,
): Promise<CodexOAuthTokens> {
  if (tokens.expiresAt > Date.now() + 30_000) {
    return tokens;
  }

  const refreshed = await refreshCodexTokens(tokens.refreshToken);
  await secrets.writeSecret(config.tokenSecretId, refreshed);
  return refreshed;
}

async function readSseFinalResponse(response: Response): Promise<unknown> {
  const text = await response.text();
  const lines = text.split("\n");
  for (const line of lines) {
    if (!line.startsWith("data: ")) {
      continue;
    }

    const payload = JSON.parse(line.slice(6)) as {
      type?: string;
      response?: unknown;
    };
    if (
      payload.type === "response.done" ||
      payload.type === "response.completed"
    ) {
      return payload.response ?? {};
    }
  }

  throw new Error(`Could not parse SSE response: ${text}`);
}

async function readCodexResponse(response: Response): Promise<unknown> {
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    return (await response.json()) as unknown;
  }

  return await readSseFinalResponse(response);
}

class OpenAICodexOAuthProvider extends BaseProvider {
  readonly capabilities = {
    supportsListModels: false,
    supportsOAuth: true,
  } satisfies ProviderCapabilities;

  constructor(
    readonly config: OpenAICodexOAuthProviderConfig,
    private readonly secrets: SecretStore,
  ) {
    super();
  }

  async classifyEmail(input: ClassifierInput): Promise<ProviderClassification> {
    const tokens = await refreshIfNeeded(
      this.config,
      await this.secrets.requireTokens(this.config.tokenSecretId),
      this.secrets,
    );
    const prompt = this.buildPrompts(input);
    const response = await fetch(
      `${this.config.baseUrl ?? OPENAI_CODEX_BASE_URL}/codex/responses`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokens.accessToken}`,
          "content-type": "application/json",
          ...(tokens.accountId
            ? { "ChatGPT-Account-Id": tokens.accountId }
            : {}),
          originator: "opencode",
        },
        body: JSON.stringify({
          model: this.config.model,
          store: false,
          stream: true,
          instructions: prompt.system,
          input: [
            {
              role: "user",
              content: [{ type: "input_text", text: prompt.user }],
            },
          ],
        }),
      },
    );

    if (!response.ok) {
      throw new Error(
        `OpenAI Codex OAuth request failed (${response.status}): ${await response.text()}`,
      );
    }

    const responseJson = await readCodexResponse(response);
    return parseProviderJson(extractOpenAiText(responseJson));
  }
}

export function createProviderClient(
  config: ProviderConfig,
  secrets: SecretStore,
): LlmProviderClient {
  switch (config.type) {
    case "openai-platform":
      return new OpenAIPlatformProvider(config, secrets);
    case "anthropic":
      return new AnthropicProvider(config, secrets);
    case "openai-codex-oauth":
      return new OpenAICodexOAuthProvider(config, secrets);
    default: {
      const exhaustive: never = config;
      throw new Error(`Unsupported provider: ${String(exhaustive)}`);
    }
  }
}
