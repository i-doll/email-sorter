import test from "node:test";
import assert from "node:assert/strict";
import { extractAccountId, extractAccountIdFromTokens } from "../src/oauth.js";

function buildJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString(
    "base64url",
  );
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.signature`;
}

test("extractAccountId reads top-level, nested, and organization claims", () => {
  assert.equal(
    extractAccountId(buildJwt({ chatgpt_account_id: "acct-top-level" })),
    "acct-top-level",
  );
  assert.equal(
    extractAccountId(
      buildJwt({
        "https://api.openai.com/auth": {
          chatgpt_account_id: "acct-nested",
        },
      }),
    ),
    "acct-nested",
  );
  assert.equal(
    extractAccountId(
      buildJwt({
        organizations: [{ id: "org-fallback" }],
      }),
    ),
    "org-fallback",
  );
});

test("extractAccountIdFromTokens prefers id_token over access_token", () => {
  assert.equal(
    extractAccountIdFromTokens({
      id_token: buildJwt({ chatgpt_account_id: "acct-id-token" }),
      access_token: buildJwt({ chatgpt_account_id: "acct-access-token" }),
      refresh_token: "refresh",
      expires_in: 3600,
    }),
    "acct-id-token",
  );
});
