import test from "node:test";
import assert from "node:assert/strict";
import { createDefaultConfig, defaultCategories, loadConfig, resolveCategories } from "../src/config.js";
import type { ProfileConfig } from "../src/types.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

test("resolveCategories merges defaults with overrides", () => {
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
    activeProviderId: "openai",
    providers: [
      {
        id: "openai",
        label: "OpenAI",
        type: "openai-platform",
        model: "gpt-4.1-mini",
        apiKeySecretId: "openai",
      },
    ],
    categories: [
      {
        id: "newsletter",
        name: "Digest",
        description: "Override",
        targetFolder: "Reading",
      },
      {
        id: "travel",
        name: "Travel",
        description: "Itineraries",
        targetFolder: "Travel",
      },
    ],
  };

  const resolved = resolveCategories(createDefaultConfig(profile).profiles[0]!);
  assert.equal(resolved.find((category) => category.id === "newsletter")?.name, "Digest");
  assert.equal(resolved.find((category) => category.id === "travel")?.targetFolder, "Travel");
  assert.ok(resolved.length >= defaultCategories().length);
});

test("loadConfig upgrades legacy default model ids", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "email-sorter-config-"));
  const configFile = path.join(tempDir, "config.json");
  await fs.writeFile(
    configFile,
    JSON.stringify({
      version: 1,
      activeProfileId: "primary",
      profiles: [
        {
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
          activeProviderId: "openai",
          providers: [
            {
              id: "openai",
              label: "OpenAI",
              type: "openai-platform",
              model: "gpt-4.1-mini",
              apiKeySecretId: "openai",
            },
            {
              id: "codex",
              label: "Codex",
              type: "openai-codex-oauth",
              model: "gpt-5-codex",
              tokenSecretId: "codex",
              callbackPort: 1455,
              baseUrl: "https://chatgpt.com/backend-api",
            },
            {
              id: "anthropic",
              label: "Anthropic",
              type: "anthropic",
              model: "claude-sonnet-4-5",
              apiKeySecretId: "anthropic",
            },
          ],
          categories: [],
        },
      ],
    }),
    "utf8",
  );

  const loaded = await loadConfig({
    configFile,
    secretsFile: path.join(tempDir, "secrets.json"),
    historyFile: path.join(tempDir, "history.jsonl"),
    learningFile: path.join(tempDir, "learning.json"),
  });

  assert.equal(loaded?.profiles[0]?.providers[0]?.model, "gpt-5.4-mini");
  assert.equal(loaded?.profiles[0]?.providers[1]?.model, "gpt-5.4");
  assert.equal(loaded?.profiles[0]?.providers[2]?.model, "claude-sonnet-4-6");
});
