import fs from "node:fs/promises";
import type { AppPaths, HistoryEntry } from "./types.js";
import { ensureParentDir } from "./utils.js";

export class HistoryStore {
  constructor(private readonly paths: AppPaths) {}

  async append(entry: HistoryEntry): Promise<void> {
    await ensureParentDir(this.paths.historyFile);
    await fs.appendFile(this.paths.historyFile, `${JSON.stringify(entry)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  }

  async listRecent(limit = 25): Promise<HistoryEntry[]> {
    try {
      const raw = await fs.readFile(this.paths.historyFile, "utf8");
      return raw
        .trim()
        .split("\n")
        .filter(Boolean)
        .slice(-limit)
        .map((line) => JSON.parse(line) as HistoryEntry)
        .reverse();
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === "ENOENT") {
        return [];
      }

      throw error;
    }
  }
}
