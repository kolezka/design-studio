import { readWritingList, type WritingDraft } from "../shared/activity";
import { type ChatMessage, readChatMessage } from "../shared/chat";
import { isRecord } from "../shared/guards";
import { announce } from "./dom";

export interface LiveHandlers {
  /** The server's current drafts, after any change in the design directory. */
  onDrafts(targets: unknown[]): void;
  /** The draft versions the agent is writing now. Called only when the list changes. */
  onActivity(writing: WritingDraft[]): void;
  onChat(message: ChatMessage): void;
}

/** Follows the server's event stream: draft changes, the agent's writes and chat messages. */
export function followDrafts(root: string, handlers: LiveHandlers, chatKey: string): void {
  // Both URLs are relative to the page, so they follow it under a path prefix. Chat
  // messages come only to a page that has the canvas key.
  const events = new EventSource(chatKey ? `events?key=${encodeURIComponent(chatKey)}` : "events");
  let latestRequest = 0;
  let lastActivity = "[]";

  const refresh = async () => {
    const request = ++latestRequest;
    try {
      const snapshot = await fetchDrafts();
      // A newer request is on its way, and its answer is the one to show.
      if (request !== latestRequest) return;
      // The selected brief may have changed while there was no event stream.
      if (snapshot.root !== root) {
        events.close();
        location.reload();
        return;
      }
      handlers.onDrafts(snapshot.targets);
      if (events.readyState === EventSource.OPEN) announce("Live updates connected");
    } catch (error) {
      console.error("Cannot refresh drafts:", error);
      if (request === latestRequest) announce("Could not refresh drafts");
    }
  };

  // Opening counts as a change: drafts may have moved on while the stream was down.
  events.addEventListener("brief-changed", () => location.reload());
  events.addEventListener("activity", (event) => {
    const writing = readWritingList(parse((event as MessageEvent).data));
    const signature = JSON.stringify(writing.map(({ target, draft, version }) => [target, draft, version]));
    if (signature === lastActivity) return;
    lastActivity = signature;
    handlers.onActivity(writing);
  });
  events.addEventListener("chat", (event) => {
    const message = readChatMessage(parse((event as MessageEvent).data));
    if (message) handlers.onChat(message);
  });
  events.onopen = refresh;
  events.onmessage = refresh;
  events.onerror = () => announce("Live updates reconnecting");
}

function parse(data: unknown): unknown {
  try {
    return typeof data === "string" ? JSON.parse(data) : null;
  } catch {
    return null;
  }
}

async function fetchDrafts(): Promise<{ root: string; targets: unknown[] }> {
  const response = await fetch("api/drafts", { cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body: unknown = await response.json();
  if (!isRecord(body) || typeof body.root !== "string" || !Array.isArray(body.targets)) throw new Error("Invalid response");
  return { root: body.root, targets: body.targets };
}
