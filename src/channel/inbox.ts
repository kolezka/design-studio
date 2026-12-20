// The Monitor side of the channel: reads prompts typed on the canvas from this session's
// channel server and prints each as one JSON line, which the Monitor tool turns into an
// event in the session. This works without --dangerously-load-development-channels.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ChannelEntry, findChannel } from "./registry";
import { isProjectContext, readChatMessage } from "../shared/chat";
import { isRecord } from "../shared/guards";

const RETRY_MS = 500;
/** The Monitor tool cuts an event line at about 500 characters; a prompt line stays under this. */
export const INBOX_LINE_BUDGET = 450;

export interface InboxOptions {
  projectDir: string;
  write(line: string): void;
  registry?: string;
  /** This process's ancestors; the channel started by one of them is this session's. */
  ancestors?: readonly number[];
  /** How long to look for a channel, at start and after it goes away. */
  waitMs?: number;
  /** Where a prompt too long for one Monitor line is written in full. */
  spillDir?: string;
}

/** Runs until the channel is gone for good. Resolves with the exit code. */
export async function runInbox({ projectDir, write, registry, ancestors = [], waitMs = 15_000, spillDir = join(tmpdir(), "design-studio-inbox") }: InboxOptions): Promise<number> {
  const line = (value: object) => write(`${JSON.stringify(value)}\n`);
  let ready = false;
  for (;;) {
    const channel = await waitForChannel(projectDir, registry, ancestors, waitMs);
    if (!channel) {
      line({
        type: "error",
        error: ready
          ? "The design-studio channel server stopped. Canvas prompts are no longer read."
          : `No design-studio channel server runs for ${projectDir}. Check that the design-studio plugin's MCP server is connected (/mcp).`,
      });
      return 1;
    }
    try {
      const response = await fetch(`http://127.0.0.1:${channel.port}/inbox`, { headers: { authorization: `Bearer ${channel.token}` } });
      if (!response.ok || !response.body) {
        line({ type: "error", error: `The channel server refused the inbox (HTTP ${response.status}).` });
        return 1;
      }
      let buffered = "";
      const decoder = new TextDecoder();
      for await (const chunk of response.body) {
        buffered += decoder.decode(chunk, { stream: true });
        let end = buffered.indexOf("\n\n");
        while (end !== -1) {
          const frame = buffered.slice(0, end);
          buffered = buffered.slice(end + 2);
          end = buffered.indexOf("\n\n");
          const out = readFrame(frame);
          if (!out) continue;
          if (out.type === "ready") {
            // Say so once; a reconnect to a restarted server is not news.
            if (ready) continue;
            ready = true;
          }
          line(fitLine(out, spillDir));
        }
      }
    } catch {
      // The server went away; look for it again below.
    }
  }
}

/**
 * A prompt whose line would be cut by the Monitor tool is written to a file, and the line
 * carries its path and only the start of the text, marked `truncated`.
 */
function fitLine(out: Record<string, unknown>, spillDir: string): Record<string, unknown> {
  if (out.type !== "prompt" || typeof out.text !== "string" || JSON.stringify(out).length <= INBOX_LINE_BUDGET) return out;
  mkdirSync(spillDir, { recursive: true, mode: 0o700 });
  chmodSync(spillDir, 0o700);
  // message_id is checked by readChatMessage to be [A-Za-z0-9_-], so it is safe as a file name.
  const file = join(spillDir, `${out.message_id}.txt`);
  writeFileSync(file, out.text, { mode: 0o600 });
  const short: Record<string, unknown> = { ...out, truncated: true, text_file: file, text: "" };
  const room = INBOX_LINE_BUDGET - JSON.stringify(short).length;
  let head = out.text.slice(0, Math.max(0, room));
  // Escapes make the JSON longer than the text, so shorten until the line fits.
  while (head && JSON.stringify({ ...short, text: head }).length > INBOX_LINE_BUDGET) head = head.slice(0, Math.floor(head.length * 0.9));
  return { ...short, text: head };
}

function readFrame(frame: string): Record<string, unknown> | null {
  const event = /^event: (.+)$/m.exec(frame)?.[1];
  const data = /^data: (.*)$/m.exec(frame)?.[1];
  if (!data) return null;
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  if (event === "ready" && isRecord(value)) return { type: "ready", source: "design-studio", channel_pid: value.pid, project: value.cwd };
  if (event !== "prompt") return null;
  const message = readChatMessage(value);
  if (!message?.context) return null;
  if (isProjectContext(message.context)) return { type: "prompt", source: "design-studio", message_id: message.id, scope: "project", text: message.text };
  const { target, draft, version } = message.context;
  return { type: "prompt", source: "design-studio", message_id: message.id, target, draft, version, text: message.text };
}

async function waitForChannel(projectDir: string, registry: string | undefined, ancestors: readonly number[], waitMs: number): Promise<ChannelEntry | null> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const channel = findChannel(projectDir, registry, ancestors);
    if (channel || Date.now() >= deadline) return channel;
    await Bun.sleep(RETRY_MS);
  }
}
