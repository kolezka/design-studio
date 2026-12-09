// The canvas server's side of the Claude Code channel: finds the channel of the session that
// started this canvas, or of one running in this project or repository, forwards prompts to
// it and relays its chat back to the canvas.
import { basename, dirname } from "node:path";
import { type ChannelEntry, ancestorPids, findChannel } from "../channel/registry";
import { type ChatMessage, type PromptRequest, readChatMessage } from "../shared/chat";

const RETRY_MS = 3000;
const HISTORY = 50;

export type Delivery = { ok: true } | { ok: false; status: number; error: string };

export class ChannelLink {
  private connected: ChannelEntry | null = null;
  private messages: ChatMessage[] = [];
  private retry: ReturnType<typeof setTimeout> | undefined;
  private readonly projectDir: string;

  constructor(
    root: string,
    private readonly onMessage: (message: ChatMessage) => void,
    private readonly registry?: string,
    sessionProject?: string,
    private readonly ancestors: readonly number[] = ancestorPids(),
  ) {
    this.projectDir = sessionProject ?? projectDirOf(root);
    this.connect();
  }

  get available(): boolean {
    return this.connected !== null;
  }

  history(): ChatMessage[] {
    return [...this.messages];
  }

  async deliver(prompt: PromptRequest): Promise<Delivery> {
    // A session may have started since the last look.
    const channel = this.connected ?? findChannel(this.projectDir, this.registry, this.ancestors);
    if (!channel) return { ok: false, status: 503, error: "No Claude Code session with the design-studio channel is running in this project." };
    try {
      const response = await fetch(`http://127.0.0.1:${channel.port}/prompt`, {
        method: "POST",
        headers: { authorization: `Bearer ${channel.token}`, "content-type": "application/json" },
        body: JSON.stringify(prompt),
      });
      if (!response.ok) return { ok: false, status: 502, error: `The channel refused the message (HTTP ${response.status}).` };
      if (!this.connected) this.connect();
      return { ok: true };
    } catch {
      return { ok: false, status: 502, error: "The session's channel is not answering." };
    }
  }

  private connect(): void {
    clearTimeout(this.retry);
    const channel = findChannel(this.projectDir, this.registry, this.ancestors);
    if (!channel) {
      this.retry = setTimeout(() => this.connect(), RETRY_MS);
      this.retry.unref();
      return;
    }
    this.connected = channel;
    void this.follow(channel).finally(() => {
      if (this.connected === channel) this.connected = null;
      this.retry = setTimeout(() => this.connect(), RETRY_MS);
      this.retry.unref();
    });
  }

  /** Reads the channel's event stream until it ends. */
  private async follow(channel: ChannelEntry): Promise<void> {
    try {
      const response = await fetch(`http://127.0.0.1:${channel.port}/events`, { headers: { authorization: `Bearer ${channel.token}` } });
      if (!response.ok || !response.body) return;
      let buffered = "";
      const decoder = new TextDecoder();
      for await (const chunk of response.body) {
        buffered += decoder.decode(chunk, { stream: true });
        let end = buffered.indexOf("\n\n");
        while (end !== -1) {
          this.receive(buffered.slice(0, end));
          buffered = buffered.slice(end + 2);
          end = buffered.indexOf("\n\n");
        }
      }
    } catch {
      // The session ended or restarted; connect() looks for it again.
    }
  }

  private receive(frame: string): void {
    const event = /^event: (.+)$/m.exec(frame)?.[1];
    const data = /^data: (.*)$/m.exec(frame)?.[1];
    if (!data) return;
    let value: unknown;
    try {
      value = JSON.parse(data);
    } catch {
      return;
    }
    if (event === "history" && Array.isArray(value)) {
      this.messages = value.map(readChatMessage).filter((m): m is ChatMessage => m !== null).slice(-HISTORY);
    } else if (event === "chat") {
      const message = readChatMessage(value);
      if (!message) return;
      this.messages.push(message);
      if (this.messages.length > HISTORY) this.messages.shift();
      this.onMessage(message);
    }
  }
}

/** The project a design directory belongs to: the folder holding `.design`. */
export function projectDirOf(root: string): string {
  const briefs = dirname(root);
  if (basename(briefs) === "briefs" && basename(dirname(briefs)) === ".design") return dirname(dirname(briefs));
  return dirname(root);
}
