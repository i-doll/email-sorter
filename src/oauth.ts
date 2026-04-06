import http from "node:http";
import { spawn } from "node:child_process";
import os from "node:os";
import type { CodexOAuthTokens } from "./types.js";
import {
  base64UrlEncode,
  decodeJwtPayload,
  randomToken,
  sha256,
  sleep,
} from "./utils.js";

export const OPENAI_AUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const OPENAI_AUTH_AUTHORIZE_URL =
  "https://auth.openai.com/oauth/authorize";
export const OPENAI_AUTH_TOKEN_URL = "https://auth.openai.com/oauth/token";
export const OPENAI_CODEX_SCOPE = "openid profile email offline_access";
export const OPENAI_CODEX_BASE_URL = "https://chatgpt.com/backend-api";

export interface OAuthFlow {
  state: string;
  verifier: string;
  challenge: string;
  redirectUri: string;
  authorizeUrl: string;
}

interface OpenAITokenResponse {
  id_token?: string;
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
}

export function createOAuthFlow(port: number): OAuthFlow {
  const state = randomToken(16);
  const verifier = randomToken(32);
  const challenge = base64UrlEncode(sha256(verifier));
  const redirectUri = `http://localhost:${port}/auth/callback`;
  const url = new URL(OPENAI_AUTH_AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", OPENAI_AUTH_CLIENT_ID);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", OPENAI_CODEX_SCOPE);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  url.searchParams.set("id_token_add_organizations", "true");
  url.searchParams.set("codex_cli_simplified_flow", "true");
  url.searchParams.set("originator", "opencode");

  return {
    state,
    verifier,
    challenge,
    redirectUri,
    authorizeUrl: url.toString(),
  };
}

export async function exchangeAuthorizationCode(
  code: string,
  verifier: string,
  redirectUri: string,
): Promise<CodexOAuthTokens> {
  const response = await fetch(OPENAI_AUTH_TOKEN_URL, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: OPENAI_AUTH_CLIENT_ID,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    }),
  });

  if (!response.ok) {
    throw new Error(
      `OpenAI OAuth code exchange failed with ${response.status}: ${await response.text()}`,
    );
  }

  const payload = (await response.json()) as OpenAITokenResponse;

  if (
    !payload.access_token ||
    !payload.refresh_token ||
    typeof payload.expires_in !== "number"
  ) {
    throw new Error("OpenAI OAuth token response was missing expected fields");
  }

  const accountId = extractAccountIdFromTokens(payload);

  return {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token,
    expiresAt: Date.now() + payload.expires_in * 1000,
    accountId,
  };
}

export async function refreshCodexTokens(
  refreshToken: string,
): Promise<CodexOAuthTokens> {
  const response = await fetch(OPENAI_AUTH_TOKEN_URL, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: OPENAI_AUTH_CLIENT_ID,
      refresh_token: refreshToken,
    }),
  });

  if (!response.ok) {
    throw new Error(
      `OpenAI OAuth refresh failed with ${response.status}: ${await response.text()}`,
    );
  }

  const payload = (await response.json()) as OpenAITokenResponse;

  if (
    !payload.access_token ||
    !payload.refresh_token ||
    typeof payload.expires_in !== "number"
  ) {
    throw new Error("OpenAI OAuth refresh response was missing expected fields");
  }

  return {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token,
    expiresAt: Date.now() + payload.expires_in * 1000,
    accountId: extractAccountIdFromTokens(payload),
  };
}

export function extractAccountId(token: string): string | undefined {
  const payload = decodeJwtPayload(token);
  if (!payload) {
    return undefined;
  }

  const topLevelAccountId = payload["chatgpt_account_id"];
  if (typeof topLevelAccountId === "string" && topLevelAccountId) {
    return topLevelAccountId;
  }

  const authClaims =
    (payload["https://api.openai.com/auth"] as Record<string, unknown>) ?? {};
  const nestedAccountId = authClaims["chatgpt_account_id"];
  if (typeof nestedAccountId === "string" && nestedAccountId) {
    return nestedAccountId;
  }

  const organizations = payload["organizations"];
  if (Array.isArray(organizations) && organizations.length > 0) {
    const firstOrganization = organizations[0];
    if (
      firstOrganization &&
      typeof firstOrganization === "object" &&
      "id" in firstOrganization &&
      typeof firstOrganization.id === "string" &&
      firstOrganization.id
    ) {
      return firstOrganization.id;
    }
  }

  return undefined;
}

export function extractAccountIdFromTokens(tokens: OpenAITokenResponse): string {
  const accountId =
    (tokens.id_token ? extractAccountId(tokens.id_token) : undefined) ??
    (tokens.access_token ? extractAccountId(tokens.access_token) : undefined);

  if (!accountId) {
    throw new Error("Could not extract chatgpt_account_id from OpenAI OAuth token");
  }

  return accountId;
}

export async function waitForAuthorizationCode(
  state: string,
  port: number,
  timeoutMs = 120_000,
): Promise<string | null> {
  let authorizationCode: string | null = null;
  const server = http.createServer((request, response) => {
    try {
      const url = new URL(request.url || "", `http://localhost:${port}`);
      if (url.pathname !== "/auth/callback") {
        response.statusCode = 404;
        response.end("Not found");
        return;
      }

      if (url.searchParams.get("state") !== state) {
        response.statusCode = 400;
        response.end("State mismatch");
        return;
      }

      const error = url.searchParams.get("error");
      const errorDescription = url.searchParams.get("error_description");
      if (error) {
        response.statusCode = 400;
        response.setHeader("content-type", "text/html; charset=utf-8");
        response.end(
          `<html><body><h1>Login failed</h1><p>${errorDescription || error}</p></body></html>`,
        );
        return;
      }

      authorizationCode = url.searchParams.get("code");
      response.statusCode = authorizationCode ? 200 : 400;
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(
        authorizationCode
          ? "<html><body><h1>Login complete</h1><p>You can return to the terminal.</p></body></html>"
          : "<html><body><h1>Login failed</h1><p>No authorization code was found.</p></body></html>",
      );
    } catch {
      response.statusCode = 500;
      response.end("Internal error");
    }
  });

  const ready = await new Promise<boolean>((resolve) => {
    server.listen(port, () => resolve(true));
    server.once("error", () => resolve(false));
  });

  if (!ready) {
    return null;
  }

  const started = Date.now();
  while (!authorizationCode && Date.now() - started < timeoutMs) {
    await sleep(100);
  }

  await new Promise<void>((resolve) => server.close(() => resolve()));
  return authorizationCode;
}

export async function openSystemBrowser(url: string): Promise<void> {
  const opener =
    os.platform() === "darwin"
      ? ["open"]
      : os.platform() === "win32"
        ? ["cmd", "/c", "start", ""]
        : ["xdg-open"];

  const child = spawn(opener[0]!, [...opener.slice(1), url], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}
