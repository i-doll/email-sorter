import fs from "node:fs/promises";
import { z } from "zod";
import type { AppPaths, CodexOAuthTokens, SecretValue } from "./types.js";
import { ensureParentDir, writeJsonFile } from "./utils.js";

const tokenSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  expiresAt: z.number().int().positive(),
  accountId: z.string().min(1),
});

const secretsSchema = z.object({
  version: z.literal(1),
  secrets: z.record(z.string(), z.union([z.string(), tokenSchema])),
});

type SecretsFile = z.infer<typeof secretsSchema>;

export class SecretStore {
  constructor(private readonly paths: AppPaths) {}

  async readAll(): Promise<SecretsFile> {
    try {
      const raw = await fs.readFile(this.paths.secretsFile, "utf8");
      return secretsSchema.parse(JSON.parse(raw) as unknown);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === "ENOENT") {
        return { version: 1, secrets: {} };
      }

      throw error;
    }
  }

  async readSecret<T extends SecretValue>(id: string): Promise<T | null> {
    const secrets = await this.readAll();
    const value = secrets.secrets[id];
    if (value === undefined) {
      return null;
    }

    return value as T;
  }

  async writeSecret(id: string, value: SecretValue): Promise<void> {
    const current = await this.readAll();
    current.secrets[id] = value;
    await ensureParentDir(this.paths.secretsFile);
    await writeJsonFile(this.paths.secretsFile, current, 0o600);
  }

  async requireString(id: string): Promise<string> {
    const value = await this.readSecret(id);
    if (typeof value !== "string") {
      throw new Error(`Secret '${id}' is missing or is not a string secret`);
    }

    return value;
  }

  async requireTokens(id: string): Promise<CodexOAuthTokens> {
    const value = await this.readSecret(id);
    const parsed = tokenSchema.safeParse(value);
    if (!parsed.success) {
      throw new Error(`Secret '${id}' is missing or is not an OAuth token`);
    }

    return parsed.data;
  }
}
