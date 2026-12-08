import { readFileSync } from "node:fs";
import { runChannelServer } from "../channel/server";

/** `design-studio channel`: the MCP channel server Claude Code starts from the plugin's `.mcp.json`. */
export async function runChannel(): Promise<void> {
  const manifest = JSON.parse(readFileSync(new URL("../../.claude-plugin/plugin.json", import.meta.url), "utf8")) as { version?: string };
  await runChannelServer({
    input: Bun.stdin.stream(),
    write: (line) => process.stdout.write(line),
    cwd: process.env.CLAUDE_PROJECT_DIR || process.cwd(),
    version: manifest.version ?? "0.0.0",
  });
  process.exit(0);
}
