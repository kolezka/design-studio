// Local server for the proposal canvas. It never writes to the design directory; the only
// thing it sends anywhere is a prompt the user typed, to the session's channel.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { isDirectory, isMissingFile, readRegularFile } from "../drafts/files";
import { inReviewOrder, scanDrafts } from "../drafts/scan";
import { type ChatState, readPromptRequest } from "../shared/chat";
import { isDraftName } from "../shared/drafts";
import { ChangeFeed } from "./change-feed";
import { ChannelLink } from "./channel-link";
import { instrumentDraft } from "./instrument-draft";
import { renderCanvasPage } from "./page";

const LOCAL_HOST = /^(127\.0\.0\.1|localhost):\d+$/;
const DRAFT_ROUTE = /^\/d\/([^/]+)\/([^/]+)\/(v\d+\.html)$/;
const HTML = "text/html; charset=utf-8";

export interface CanvasServerOptions {
  /** The design directory, the one that contains `drafts/`. */
  root: string;
  /** Preferred port. When it is taken, the operating system picks a free one. */
  port: number;
  /** Where channel servers register. Tests point it at a scratch folder. */
  registry?: string;
  /**
   * The secret in the address given to the user. Only a page opened with it can send
   * prompts or read the chat: any local process, another user's included, can load `/`.
   */
  chatKey?: string;
  /** False to never look for a Claude Code channel, as behind DSH. */
  channel?: boolean;
  /** Explicit session project when drafts are stored in another worktree. */
  sessionProject?: string | undefined;
  /** Processes whose channel is this canvas's own session; defaults to this process's ancestors. */
  ancestors?: readonly number[];
}

export function startCanvasServer({ root, port, registry, chatKey = randomBytes(24).toString("hex"), channel: useChannel = true, sessionProject, ancestors }: CanvasServerOptions): Bun.Server<undefined> {
  const draftsDir = join(root, "drafts");
  const changes = new ChangeFeed(root);
  const projectName = projectNameOf(root);
  const listDrafts = () => inReviewOrder(scanDrafts(draftsDir));
  const channel = useChannel ? new ChannelLink(root, (message) => changes.broadcastChat(message), registry, sessionProject, ancestors) : null;
  const hasKey = (value: string | null) => value !== null && value.length === chatKey.length && timingSafeEqual(Buffer.from(value), Buffer.from(chatKey));

  const respond = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const host = request.headers.get("host") ?? "";
    // A page on another origin can reach 127.0.0.1 through DNS rebinding; its Host header gives it away.
    if (!LOCAL_HOST.test(host)) return new Response("forbidden host", { status: 403 });
    if (url.pathname === "/") {
      const page = renderCanvasPage({
        projectName,
        root,
        theme: url.searchParams.get("theme"),
        width: url.searchParams.get("w"),
        height: url.searchParams.get("h"),
        targets: listDrafts(),
        promptToken: hasKey(url.searchParams.get("key")) ? chatKey : "",
      });
      return new Response(page, { headers: { "content-type": HTML } });
    }
    if (url.pathname === "/api/drafts" && request.method === "GET") {
      return Response.json({ root, targets: listDrafts() }, { headers: { "cache-control": "no-store" } });
    }
    if (url.pathname === "/api/chat" && request.method === "GET") {
      const keyed = channel !== null && hasKey(request.headers.get("x-design-studio-token"));
      const state: ChatState = keyed ? { transport: channel.available ? "channel" : null, messages: channel.history() } : { transport: null, messages: [] };
      return Response.json(state, { headers: { "cache-control": "no-store" } });
    }
    if (url.pathname === "/api/prompt") {
      if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "POST" } });
      // Same origin and a JSON body stop other web pages; the key stops other local processes.
      if (request.headers.get("origin") !== `http://${host}`) return new Response("forbidden origin", { status: 403 });
      if (!request.headers.get("content-type")?.startsWith("application/json")) return new Response("expected JSON", { status: 415 });
      if (!hasKey(request.headers.get("x-design-studio-token"))) return Response.json({ ok: false, error: "Open the full canvas URL printed at startup, including its current ?key= parameter, to send messages." }, { status: 403 });
      if (!channel) return Response.json({ ok: false, error: "This canvas does not talk to a Claude Code session." }, { status: 503 });
      const prompt = readPromptRequest(await request.json().catch(() => null));
      if (!prompt) return Response.json({ ok: false, error: "Invalid prompt." }, { status: 400 });
      const delivery = await channel.deliver(prompt);
      return delivery.ok
        ? Response.json({ ok: true, transport: "channel" })
        : Response.json({ ok: false, error: delivery.error }, { status: delivery.status });
    }
    if (url.pathname === "/events") return changes.subscribe({ chat: hasKey(url.searchParams.get("key")) });
    return draftResponse(draftsDir, url.pathname) ?? new Response("not found", { status: 404 });
  };

  const listen = (onPort: number) => Bun.serve({ hostname: "127.0.0.1", port: onPort, idleTimeout: 0, fetch: respond });
  try {
    return listen(port);
  } catch (error) {
    if ((error as { code?: string } | null)?.code !== "EADDRINUSE") throw error;
    return listen(0);
  }
}

/** The header names the project, not the path: `app/.design` is shown as `app`. */
function projectNameOf(root: string): string {
  return basename(root) === ".design" ? basename(dirname(root)) : basename(root);
}

/** One draft version with the selection bridge added, or null when the path is not a draft. */
function draftResponse(draftsDir: string, pathname: string): Response | null {
  const [, target, draft, file] = DRAFT_ROUTE.exec(pathname) ?? [];
  if (!isDraftName(target) || !isDraftName(draft) || !file) return null;
  const targetDir = join(draftsDir, target);
  const path = join(targetDir, draft, file);
  try {
    if (!isDirectory(targetDir) || !isDirectory(dirname(path))) return null;
    return new Response(instrumentDraft(readRegularFile(path)), {
      headers: {
        "content-type": HTML,
        "x-content-type-options": "nosniff",
        // Drafts run scripts, but in an opaque origin that cannot reach this server's data.
        "content-security-policy": "sandbox allow-scripts",
      },
    });
  } catch (error) {
    if (!isMissingFile(error)) console.error(`Cannot serve draft ${path}:`, error);
    return null;
  }
}
