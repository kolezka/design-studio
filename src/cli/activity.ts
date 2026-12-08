// `design-studio activity`: a tool hook. Before a Write or Edit of a draft version it
// drops a marker the canvas shows as "writing"; after the tool it removes the marker.
// It must never get in the agent's way, so every failure ends quietly with exit 0.
import { lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { draftVersionOfPath, LIVE_DIR, markerName, WRITING_DIR } from "../shared/activity";
import { isRecord } from "../shared/guards";

const STARTS = new Set(["PreToolUse"]);
const ENDS = new Set(["PostToolUse", "PostToolUseFailure"]);

export async function runActivity(): Promise<void> {
  try {
    record(JSON.parse(await Bun.stdin.text()));
  } catch (error) {
    // A hook that prints on stdout talks to the agent; stderr only reaches debug logs.
    console.error("design-studio activity:", error);
  }
}

/** Applies one hook event. Exported for tests, which pass the hook's JSON directly. */
export function record(input: unknown): void {
  if (!isRecord(input) || typeof input.hook_event_name !== "string" || !isRecord(input.tool_input)) return;
  const event = input.hook_event_name;
  if (!STARTS.has(event) && !ENDS.has(event)) return;
  const filePath = input.tool_input.file_path;
  if (typeof filePath !== "string" || !filePath) return;
  const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
  const draft = draftVersionOfPath(isAbsolute(filePath) ? filePath : resolve(cwd, filePath));
  if (!draft) return;

  const live = join(draft.root, LIVE_DIR);
  const writing = join(live, WRITING_DIR);
  const marker = join(writing, markerName(draft));
  // rm removes a link itself, never what it points to.
  rmSync(marker, { force: true });
  if (ENDS.has(event)) return;
  // A repository can ship symlinks here; never write through one.
  mkdirSync(live, { recursive: true });
  if (!isRealDirectory(live)) return;
  mkdirSync(writing, { recursive: true });
  if (!isRealDirectory(writing)) return;
  // Live state is not design history; keep it out of commits without touching the project's .gitignore.
  createOnly(join(live, ".gitignore"), "*\n");
  createOnly(marker, JSON.stringify({ tool: input.tool_name ?? null, session: input.session_id ?? null }));
}

function isRealDirectory(path: string): boolean {
  return lstatSync(path).isDirectory();
}

/** Exclusive create: fails on anything already there, a symlink included, instead of following it. */
function createOnly(path: string, content: string): void {
  try {
    writeFileSync(path, content, { flag: "wx" });
  } catch (error) {
    if ((error as { code?: string }).code !== "EEXIST") throw error;
  }
}
