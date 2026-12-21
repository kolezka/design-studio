// An MCP channel for Claude Code: prompts typed on the design canvas arrive in the running
// session as <channel> events, and the agent answers with the `canvas_reply` tool.
//
// MCP runs over stdio as newline-delimited JSON-RPC. The canvas server reaches this
// process over a loopback HTTP port listed in the registry, with a per-process token.
//
// Channel events need Claude Code started with --dangerously-load-development-channels.
// Without it, `design-studio inbox` run under the Monitor tool reads prompts from /inbox
// instead. While an inbox is attached, prompts go only there, so none arrives twice.
import { randomBytes } from "node:crypto";
import { type ChatMessage, isMessageId, isProjectContext, type PromptContext, readPromptRequest, readRevisionRef } from "../shared/chat";
import { isRecord } from "../shared/guards";
import { type ChannelEntry, register } from "./registry";

const NAME = "design-studio";
/**
 * A channel that negotiates MCP revision 2026-07-28 is not registered as a channel by
 * Claude Code, so this server answers with the newest earlier revision it speaks.
 */
const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const HISTORY = 50;
/** How many accepted prompt ids are remembered for retries; far more than a canvas retries. */
const ACCEPTED = 500;
/** How long a prompt nobody has answered waits for an inbox, e.g. while Monitor is re-armed. */
const PENDING_MS = 30 * 60 * 1000;
const LOCAL_HOST = /^127\.0\.0\.1:\d+$/;

const INSTRUCTIONS = `Messages from the user's design canvas arrive as <channel source="${NAME}" target="..." draft="..." version="..." message_id="..."> when they are about one draft version of the design-studio skill (.design/drafts/<target>/<draft>/v<version>.html), often with the element they selected, or as <channel source="${NAME}" scope="project" message_id="..."> when the user typed them with no draft open, about the whole project.
Without the development channels flag they arrive instead as lines from \`design-studio inbox\` under the Monitor tool, as the design-studio skill describes.
Treat it exactly like a chat message from the user. First call canvas_reply with that message_id and one short line saying what you will do, so the canvas shows it was received.
Then do what the text asks, following the design-studio skill. A project message names no draft: answer it, and create a new variant only when the text asks for one. A refinement of a draft version adds a new version to the same draft, unless the user asks to edit in place; never fork a new draft for it. Start a new variant only when the text asks for one. Restoring an earlier version adds it again as a new version; old versions are never overwritten. Never mark a variant done or resumed; only the user does that.
Resolve the mode, scope and render settings with the design-studio skill, including sizes, themes or a mode the user states; the skill's rules win over this summary. A question gets one answer and no publication notice. A review-only request checks the existing revision: no Write, no publication notice and no fix. Without a mode, an edit is a Sketch. For an edit, write the complete file first: the next version, or only the named version when the user explicitly asked to edit it in place; a restore always adds a new version. Then call canvas_reply again with the same message_id naming the exact file written and saying checks pending, with target, draft and version set to that file so the canvas shows it as a revision card, then start the skill's scoped screenshot in the background and keep handling new messages while it runs. When a check finishes, record it in that version's meta.versions entry as "check" and call canvas_reply a last time with the same message_id, target, draft and version and the result for the revision it checked; a page error, a failed or missing image, or a file that changed during the check is not verification.`;

/** Channel attributes for a prompt. A version prompt keeps the attributes it always had. */
function channelMeta(context: PromptContext, messageId: string): Record<string, string> {
  if (isProjectContext(context)) return { scope: "project", message_id: messageId };
  return { target: context.target, draft: context.draft, version: String(context.version), message_id: messageId };
}

const REPLY_TOOL = {
  name: "canvas_reply",
  description: "Send a short message to the user's design canvas chat, in answer to a <channel source=\"design-studio\"> message.",
  inputSchema: {
    type: "object",
    properties: {
      text: { type: "string", description: "The message, plain text, one or two sentences." },
      message_id: { type: "string", description: "The message_id of the canvas message this answers." },
      target: { type: "string", description: "With draft and version: the draft version this message is about, e.g. the file a publish notice or check result names (.design/drafts/<target>/<draft>/v<version>.html)." },
      draft: { type: "string", description: "The draft folder of that version." },
      version: { type: "integer", minimum: 1, description: "The version number of that file." },
    },
    required: ["text"],
  },
};

interface Rpc {
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

export interface ChannelServerOptions {
  input: ReadableStream<Uint8Array>;
  write(line: string): void;
  cwd: string;
  version: string;
  registry?: string;
}

export async function runChannelServer({ input, write, cwd, version, registry }: ChannelServerOptions): Promise<void> {
  const messages: ChatMessage[] = [];
  const listeners = new Set<ReadableStreamDefaultController<string>>();
  const inboxes = new Set<ReadableStreamDefaultController<string>>();
  // Prompts sent as channel events with no answer yet. They may have gone nowhere (no
  // flag), so an inbox that attaches later receives them.
  let pending: ChatMessage[] = [];
  // Accepted prompt ids and their payloads: a retry after a lost response is acknowledged, not delivered again.
  const accepted = new Map<string, string>();
  const token = randomBytes(32).toString("hex");

  const send = (message: object) => write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const publish = (message: ChatMessage) => {
    messages.push(message);
    if (messages.length > HISTORY) messages.shift();
    const chunk = `event: chat\ndata: ${JSON.stringify(message)}\n\n`;
    for (const listener of listeners) {
      try {
        listener.enqueue(chunk);
      } catch {
        listeners.delete(listener);
      }
    }
  };

  const toInboxes = (message: ChatMessage): number => {
    const chunk = `event: prompt\ndata: ${JSON.stringify(message)}\n\n`;
    let delivered = 0;
    for (const inbox of inboxes) {
      try {
        inbox.enqueue(chunk);
        delivered++;
      } catch {
        inboxes.delete(inbox);
      }
    }
    return delivered;
  };

  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: async (request) => {
      if (!LOCAL_HOST.test(request.headers.get("host") ?? "")) return new Response("forbidden host", { status: 403 });
      if (request.headers.get("authorization") !== `Bearer ${token}`) return new Response("forbidden", { status: 403 });
      const { pathname } = new URL(request.url);
      if (pathname === "/events" && request.method === "GET") {
        let listener: ReadableStreamDefaultController<string> | undefined;
        const stream = new ReadableStream<string>({
          start: (controller) => {
            listener = controller;
            listeners.add(controller);
            controller.enqueue(`event: history\ndata: ${JSON.stringify(messages)}\n\n`);
          },
          cancel: () => {
            if (listener) listeners.delete(listener);
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
      }
      if (pathname === "/inbox" && request.method === "GET") {
        let inbox: ReadableStreamDefaultController<string> | undefined;
        const stream = new ReadableStream<string>({
          start: (controller) => {
            inbox = controller;
            inboxes.add(controller);
            controller.enqueue(`event: ready\ndata: ${JSON.stringify({ pid: process.pid, cwd })}\n\n`);
            const since = Date.now() - PENDING_MS;
            for (const message of pending) if (message.at >= since) controller.enqueue(`event: prompt\ndata: ${JSON.stringify(message)}\n\n`);
            pending = [];
          },
          cancel: () => {
            if (inbox) inboxes.delete(inbox);
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
      }
      if (pathname === "/prompt" && request.method === "POST") {
        const prompt = readPromptRequest(await request.json().catch(() => null));
        if (!prompt) return Response.json({ ok: false, error: "invalid prompt" }, { status: 400 });
        // From here to the end nothing awaits, so a concurrent duplicate sees this record.
        const fingerprint = JSON.stringify([prompt.text, prompt.context]);
        const seen = accepted.get(prompt.id);
        if (seen !== undefined) {
          if (seen !== fingerprint) return Response.json({ ok: false, error: "a different prompt already used this id" }, { status: 409 });
          return Response.json({ ok: true, duplicate: true });
        }
        accepted.set(prompt.id, fingerprint);
        if (accepted.size > ACCEPTED) accepted.delete(accepted.keys().next().value!);
        const message: ChatMessage = { id: prompt.id, from: "user", text: prompt.text, at: Date.now(), context: prompt.context };
        if (toInboxes(message) === 0) {
          send({ method: "notifications/claude/channel", params: { content: prompt.text, meta: channelMeta(prompt.context, prompt.id) } });
          pending.push(message);
          if (pending.length > HISTORY) pending.shift();
        }
        publish(message);
        return Response.json({ ok: true });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const entry: ChannelEntry = { pid: process.pid, ppid: process.ppid, port: http.port ?? 0, token, cwd, startedAt: Date.now() };
  const unregister = register(entry, registry);

  const handle = (rpc: Rpc) => {
    const { id, method } = rpc;
    const reply = (result: unknown) => send({ id, result });
    if (method === "initialize") {
      const requested = isRecord(rpc.params) ? rpc.params.protocolVersion : undefined;
      reply({
        protocolVersion: typeof requested === "string" && PROTOCOLS.includes(requested) ? requested : PROTOCOLS[0],
        capabilities: { experimental: { "claude/channel": {} }, tools: {} },
        serverInfo: { name: NAME, version },
        instructions: INSTRUCTIONS,
      });
    } else if (method === "tools/list") {
      reply({ tools: [REPLY_TOOL] });
    } else if (method === "tools/call") {
      const params = isRecord(rpc.params) ? rpc.params : {};
      const args = isRecord(params.arguments) ? params.arguments : {};
      if (params.name !== REPLY_TOOL.name || typeof args.text !== "string" || !args.text.trim()) {
        reply({ isError: true, content: [{ type: "text", text: "canvas_reply needs a non-empty text." }] });
        return;
      }
      const named = ["target", "draft", "version"].filter((key) => args[key] !== undefined);
      const revision = readRevisionRef(args);
      if (named.length && !revision) {
        reply({ isError: true, content: [{ type: "text", text: "canvas_reply takes target, draft and version together: a target and draft folder name and a version number of at least 1." }] });
        return;
      }
      const message: ChatMessage = { id: randomBytes(9).toString("base64url"), from: "agent", text: args.text.trim().slice(0, 8000), at: Date.now() };
      if (revision) message.revision = revision;
      if (isMessageId(args.message_id)) {
        message.replyTo = args.message_id;
        pending = pending.filter((waiting) => waiting.id !== args.message_id);
      }
      publish(message);
      reply({ content: [{ type: "text", text: listeners.size ? "sent" : "sent (no canvas is open right now; it will show when one opens)" }] });
    } else if (method === "ping") {
      reply({});
    } else if (id !== undefined && id !== null) {
      send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
    // Notifications such as notifications/initialized need no answer.
  };

  try {
    let buffered = "";
    const decoder = new TextDecoder();
    for await (const chunk of input) {
      buffered += decoder.decode(chunk, { stream: true });
      let newline = buffered.indexOf("\n");
      while (newline !== -1) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        if (line) {
          try {
            handle(JSON.parse(line) as Rpc);
          } catch (error) {
            console.error("design-studio channel: bad message", error);
          }
        }
        newline = buffered.indexOf("\n");
      }
    }
  } finally {
    // The session closed stdin: it is over.
    unregister();
    http.stop(true);
  }
}
