// The Monitor side of the channel: reads prompts typed on the canvas from this session's
// channel server and prints each as one JSON line, which the Monitor tool turns into an
// event in the session. This works without --dangerously-load-development-channels.
import { type ChannelEntry, findChannel } from "./registry";
import { readChatMessage } from "../shared/chat";
import { isRecord } from "../shared/guards";

const RETRY_MS = 500;

export interface InboxOptions {
  projectDir: string;
  write(line: string): void;
  registry?: string;
  /** This process's ancestors; the channel started by one of them is this session's. */
  ancestors?: readonly number[];
  /** How long to look for a channel, at start and after it goes away. */
  waitMs?: number;
}

/** Runs until the channel is gone for good. Resolves with the exit code. */
export async function runInbox({ projectDir, write, registry, ancestors = [], waitMs = 15_000 }: InboxOptions): Promise<number> {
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
          line(out);
        }
      }
    } catch {
      // The server went away; look for it again below.
    }
  }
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

/** This process's parent, grandparent and so on, as far as `ps` can see. */
export function ancestorPids(start = process.ppid): number[] {
  const pids: number[] = [];
  let pid = start;
  while (pid > 1 && pids.length < 32 && !pids.includes(pid)) {
    pids.push(pid);
    const result = Bun.spawnSync(["ps", "-o", "ppid=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
    const parent = Number.parseInt(result.stdout.toString().trim(), 10);
    if (!result.success || !Number.isSafeInteger(parent)) break;
    pid = parent;
  }
  return pids;
}
