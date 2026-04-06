import test from "node:test";
import assert from "node:assert/strict";
import { resolveInboxScopedFolder } from "../src/imap.js";

test("resolveInboxScopedFolder prefers inbox namespace folders", () => {
  const folders = [
    { path: "INBOX", name: "INBOX", delimiter: "/" },
    { path: "INBOX/Newsletters", name: "Newsletters", delimiter: "/" },
    { path: "Archive", name: "Archive", delimiter: "/" },
  ];

  assert.equal(
    resolveInboxScopedFolder(folders, "INBOX", "Newsletters"),
    "INBOX/Newsletters",
  );
});

test("resolveInboxScopedFolder infers inbox namespace path when child does not exist yet", () => {
  const folders = [
    { path: "INBOX", name: "INBOX", delimiter: "/" },
    { path: "INBOX/Receipts", name: "Receipts", delimiter: "/" },
  ];

  assert.equal(
    resolveInboxScopedFolder(folders, "INBOX", "Follow Up"),
    "INBOX/Follow Up",
  );
});

test("resolveInboxScopedFolder leaves explicit paths unchanged", () => {
  const folders = [
    { path: "INBOX", name: "INBOX", delimiter: "/" },
    { path: "INBOX/Newsletters", name: "Newsletters", delimiter: "/" },
  ];

  assert.equal(
    resolveInboxScopedFolder(folders, "INBOX", "INBOX/Newsletters"),
    "INBOX/Newsletters",
  );
});
