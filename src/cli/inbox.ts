import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { runInbox } from "../channel/inbox";
import { ancestorPids } from "../channel/registry";
import { CliError } from "./exit";

/** `design-studio inbox`: prints canvas prompts as JSON lines, for the Monitor tool. */
export async function runInboxCommand(args: string[]): Promise<void> {
  let values: { "session-project"?: string };
  try {
    ({ values } = parseArgs({ args, options: { "session-project": { type: "string" } } }));
  } catch (error) {
    throw new CliError(`${(error as Error).message}\nusage: design-studio inbox [--session-project DIR]`);
  }
  const projectDir = resolve(values["session-project"] ?? (process.env.CLAUDE_PROJECT_DIR || process.cwd()));
  const code = await runInbox({ projectDir, write: (line) => process.stdout.write(line), ancestors: ancestorPids() });
  process.exit(code);
}
