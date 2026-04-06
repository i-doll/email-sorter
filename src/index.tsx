import { ensureAppPaths, loadConfig, resolveAppPaths } from "./config.js";
import { HistoryStore } from "./history.js";
import { LearningStore } from "./learning.js";
import { SecretStore } from "./secrets.js";
import { runTui } from "./tui.js";
import type { ParsedArgs } from "./types.js";

function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--config") {
      const configPath = argv[index + 1];
      if (configPath) {
        parsed.configPath = configPath;
      }
      index += 1;
    }
  }
  return parsed;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const paths = resolveAppPaths(args.configPath);
  await ensureAppPaths(paths);
  const config = await loadConfig(paths);
  const secrets = new SecretStore(paths);
  const history = new HistoryStore(paths);
  const learning = new LearningStore(paths);
  await runTui(paths, config, secrets, history, learning);
}

main().catch((error: unknown) => {
  console.error((error as Error).stack ?? String(error));
  process.exitCode = 1;
});
