// An MCP channel for Claude Code: prompts typed on the design canvas arrive in the running
// session as <channel> events, and the agent answers with the `canvas_reply` tool.
//
// MCP runs over stdio as newline-delimited JSON-RPC. The canvas server reaches this
// process over a loopback HTTP port listed in the registry, with a per-process token.
import { randomBytes } from "node:crypto";
import { type ChatMessage, isMessageId, readPromptRequest } from "../shared/chat";
import { isRecord } from "../shared/guards";
import { type ChannelEntry, register } from "./registry";

const NAME = "design-studio";
/**
 * A channel that negotiates MCP revision 2026-07-28 is not registered as a channel by
 * Claude Code, so this server answers with the newest earlier revision it speaks.
 */
const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const HISTORY = 50;
const LOCAL_HOST = /^127\.0\.0\.1:\d+$/;

const INSTRUCTIONS = `Messages from the user's design canvas arrive as <channel source="${NAME}" target="..." draft="..." version="..." message_id="...">.
Each one is a request the user typed on the canvas about one draft version of the design-studio skill (.design/drafts/<target>/<draft>/v<version>.html), often with the element they selected.
Treat it exactly like a chat message from the user. First call canvas_reply with that message_id and one short line saying what you will do, so the canvas shows it was received.
Then do the work following the design-studio skill (a change to a draft is a new version unless the user asks to edit in place). When done, call canvas_reply again with a one or two sentence summary.`;

const REPLY_TOOL = {
  name: "canvas_reply",
  description: "Send a short message to the user's design canvas chat, in answer to a <channel source=\"design-studio\"> message.",
  inputSchema: {
    type: "object",
    properties: {
      text: { type: "string", description: "The message, plain text, one or two sentences." },
      message_id: { type: "string", description: "The message_id of the canvas message this answers." },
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
      if (pathname === "/prompt" && request.method === "POST") {
        const prompt = readPromptRequest(await request.json().catch(() => null));
        if (!prompt) return Response.json({ ok: false, error: "invalid prompt" }, { status: 400 });
        const { target, draft, version: draftVersion } = prompt.context;
        send({
          method: "notifications/claude/channel",
          params: { content: prompt.text, meta: { target, draft, version: String(draftVersion), message_id: prompt.id } },
        });
        publish({ id: prompt.id, from: "user", text: prompt.text, at: Date.now(), context: prompt.context });
        return Response.json({ ok: true });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const entry: ChannelEntry = { pid: process.pid, port: http.port ?? 0, token, cwd, startedAt: Date.now() };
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
      const message: ChatMessage = { id: randomBytes(9).toString("base64url"), from: "agent", text: args.text.trim().slice(0, 8000), at: Date.now() };
      if (isMessageId(args.message_id)) message.replyTo = args.message_id;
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
