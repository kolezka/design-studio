// The chat between the canvas and the agent session. The canvas sends prompts about one
// draft version; the agent answers through the session's transport.
import { isDraftName } from "./drafts";
import { isRecord } from "./guards";

/** How prompts reach the session: a Claude Code channel, a DSH agent, or nothing (copy by hand). */
export type Transport = "channel" | "dsh" | null;

export const MAX_PROMPT = 8000;
const MAX_REPLY = 8000;
const MESSAGE_ID = /^[A-Za-z0-9_-]{8,64}$/;

export interface PromptContext {
  target: string;
  draft: string;
  version: number;
}

/** What the canvas page posts to `api/prompt`. `text` is the whole request, context included. */
export interface PromptRequest {
  id: string;
  text: string;
  context: PromptContext;
}

export interface ChatMessage {
  id: string;
  from: "user" | "agent";
  text: string;
  at: number;
  /** For an agent message: the user message it answers, when the agent named one. */
  replyTo?: string;
  context?: PromptContext;
}

export interface ChatState {
  transport: Transport;
  messages: ChatMessage[];
}

export function isMessageId(value: unknown): value is string {
  return typeof value === "string" && MESSAGE_ID.test(value);
}

export function readPromptContext(value: unknown): PromptContext | null {
  if (!isRecord(value) || !isDraftName(value.target) || !isDraftName(value.draft)) return null;
  if (!Number.isSafeInteger(value.version) || (value.version as number) < 0) return null;
  return { target: value.target, draft: value.draft, version: value.version as number };
}

/** A prompt from the canvas page, or null when anything about it is off. */
export function readPromptRequest(value: unknown): PromptRequest | null {
  if (!isRecord(value) || !isMessageId(value.id) || typeof value.text !== "string") return null;
  const text = value.text.trim();
  const context = readPromptContext(value.context);
  if (!text || text.length > MAX_PROMPT || !context) return null;
  return { id: value.id, text, context };
}

/** A chat message relayed from a server. The page shows `text` as text only. */
export function readChatMessage(value: unknown): ChatMessage | null {
  if (!isRecord(value) || !isMessageId(value.id) || (value.from !== "user" && value.from !== "agent")) return null;
  if (typeof value.text !== "string" || value.text.length > MAX_REPLY || typeof value.at !== "number") return null;
  const message: ChatMessage = { id: value.id, from: value.from, text: value.text, at: value.at };
  if (isMessageId(value.replyTo)) message.replyTo = value.replyTo;
  const context = readPromptContext(value.context);
  if (context) message.context = context;
  return message;
}

export function readChatState(value: unknown): ChatState {
  if (!isRecord(value)) return { transport: null, messages: [] };
  const transport = value.transport === "channel" || value.transport === "dsh" ? value.transport : null;
  const messages = Array.isArray(value.messages) ? value.messages.map(readChatMessage).filter((m): m is ChatMessage => m !== null) : [];
  return { transport, messages };
}
