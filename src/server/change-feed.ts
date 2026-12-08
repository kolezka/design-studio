import { readdirSync, statSync, watch } from "node:fs";
import { join, sep } from "node:path";
import { LIVE_DIR, readMarkerName, STALE_MARKER_MS, WRITING_DIR, type WritingDraft } from "../shared/activity";

const CONNECTED = ": connected\n\n";
const CHANGED = "data: change\n\n";
const SETTLE_MS = 150;
/** Markers come and go within a tool call; report them sooner than draft rewrites. */
const ACTIVITY_SETTLE_MS = 40;
/** Comments keep idle connections from being closed by proxies, and let a stale marker expire on screen. */
const HEARTBEAT_MS = 15_000;

/**
 * Tells every open canvas, over server-sent events, what happened in the design directory:
 * drafts changed (an unnamed event), the agent started or finished writing a version
 * (`activity`), or a chat message arrived (`chat`).
 */
export class ChangeFeed {
  private readonly listeners = new Set<ReadableStreamDefaultController<string>>();
  /** The subset allowed to see the chat: pages opened with the canvas key. */
  private readonly chatListeners = new Set<ReadableStreamDefaultController<string>>();
  private pendingChange: ReturnType<typeof setTimeout> | undefined;
  private pendingActivity: ReturnType<typeof setTimeout> | undefined;
  private readonly writingDir: string;

  constructor(root: string) {
    this.writingDir = join(root, LIVE_DIR, WRITING_DIR);
    watch(root, { recursive: true }, (_event, file) => {
      // No name means the platform could not tell; treat it as both kinds.
      const live = typeof file === "string" && (file === LIVE_DIR || file.startsWith(LIVE_DIR + sep) || file.startsWith(`${LIVE_DIR}/`));
      if (file === null || live) this.announceActivitySoon();
      if (!live) this.announceChangeSoon();
    });
    setInterval(() => this.send(": heartbeat\n\n") && this.announceActivitySoon(), HEARTBEAT_MS).unref();
  }

  /** A response that stays open and receives the events. It starts with the current activity. */
  subscribe({ chat }: { chat: boolean }): Response {
    let listener: ReadableStreamDefaultController<string> | undefined;
    const stream = new ReadableStream<string>({
      start: (controller) => {
        listener = controller;
        this.listeners.add(controller);
        if (chat) this.chatListeners.add(controller);
        controller.enqueue(CONNECTED);
        controller.enqueue(activityEvent(this.writing()));
      },
      cancel: () => {
        if (!listener) return;
        this.listeners.delete(listener);
        this.chatListeners.delete(listener);
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
  }

  /** Sends a chat message to the canvases opened with the key. */
  broadcastChat(data: unknown): void {
    this.send(`event: chat\ndata: ${JSON.stringify(data)}\n\n`, this.chatListeners);
  }

  /** The draft versions being written now, oldest first. */
  writing(now = Date.now()): WritingDraft[] {
    let names: string[];
    try {
      names = readdirSync(this.writingDir);
    } catch {
      return [];
    }
    const writing: WritingDraft[] = [];
    for (const name of names) {
      const ref = readMarkerName(name);
      if (!ref) continue;
      try {
        const since = statSync(join(this.writingDir, name)).mtimeMs;
        if (now - since < STALE_MARKER_MS) writing.push({ ...ref, since });
      } catch {
        // Removed between the listing and the stat: the write just finished.
      }
    }
    return writing.sort((a, b) => a.since - b.since);
  }

  private send(chunk: string, to: Set<ReadableStreamDefaultController<string>> = this.listeners): true {
    for (const listener of to) {
      try {
        listener.enqueue(chunk);
      } catch {
        this.listeners.delete(listener);
        this.chatListeners.delete(listener);
      }
    }
    return true;
  }

  // One save often touches several files; wait until the burst is over.
  private announceChangeSoon(): void {
    clearTimeout(this.pendingChange);
    this.pendingChange = setTimeout(() => this.send(CHANGED), SETTLE_MS);
  }

  private announceActivitySoon(): void {
    clearTimeout(this.pendingActivity);
    this.pendingActivity = setTimeout(() => this.send(activityEvent(this.writing())), ACTIVITY_SETTLE_MS);
  }
}

function activityEvent(writing: WritingDraft[]): string {
  return `event: activity\ndata: ${JSON.stringify({ writing })}\n\n`;
}
