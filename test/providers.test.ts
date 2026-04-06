import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createProviderClient } from "../src/providers.js";
import { SecretStore } from "../src/secrets.js";
import type { AppPaths, ClassifierInput, OpenAICodexOAuthProviderConfig } from "../src/types.js";

test("codex oauth sends system prompt as instructions", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "email-sorter-provider-"));
  const paths: AppPaths = {
    configFile: path.join(tempDir, "config.json"),
    secretsFile: path.join(tempDir, "secrets.json"),
    historyFile: path.join(tempDir, "history.jsonl"),
    learningFile: path.join(tempDir, "learning.json"),
  };
  const secrets = new SecretStore(paths);
  await secrets.writeSecret("codex-token", {
    accessToken: "access",
    refreshToken: "refresh",
    expiresAt: Date.now() + 60_000,
    accountId: "acct-123",
  });

  const config: OpenAICodexOAuthProviderConfig = {
    id: "codex",
    label: "Codex",
    type: "openai-codex-oauth",
    model: "gpt-5.4",
    tokenSecretId: "codex-token",
    callbackPort: 1455,
    baseUrl: "https://chatgpt.com/backend-api",
  };

  const provider = createProviderClient(config, secrets);
  const originalFetch = globalThis.fetch;
  let capturedBody: Record<string, unknown> | undefined;

  globalThis.fetch = async (_input, init) => {
    capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        output_text:
          '{"categoryId":"newsletter","confidence":0.9,"reason":"clear match","needsFullBody":false}',
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json",
        },
      },
    );
  };

  try {
    const input: ClassifierInput = {
      preview: {
        uid: 1,
        folder: "INBOX",
        subject: "Quarterly update",
        from: "updates@example.com",
        date: "2026-04-06",
        flags: [],
      },
      snippet: "Here is the latest company update.",
      categories: [
        {
          id: "newsletter",
          name: "Newsletter",
          description: "Bulk updates and mailing list content.",
        },
      ],
      privacyMode: "metadata-first",
    };

    const result = await provider.classifyEmail(input);
    assert.equal(result.categoryId, "newsletter");
    assert.equal(typeof capturedBody?.instructions, "string");
    assert.ok(String(capturedBody?.instructions).includes("Return JSON only."));
    assert.equal(capturedBody?.stream, true);
    assert.ok(Array.isArray(capturedBody?.input));
    assert.equal((capturedBody?.input as Array<unknown>).length, 1);
    assert.deepEqual((capturedBody?.input as Array<Record<string, unknown>>)[0]?.role, "user");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
