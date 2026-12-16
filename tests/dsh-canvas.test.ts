import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGraph } from "../src/canvas/graph/build";
import { buildPrompt } from "../src/canvas/workspace/actions";
// @ts-expect-error The adapter is plain JavaScript without types.
import { CANVAS_PREFIX, serveCanvas } from "../dsh/canvas.js";

type Handler = (req: IncomingMessage, res: ServerResponse) => unknown;

const pluginRoot = join(import.meta.dir, "..");
const scratch = mkdtempSync(join(tmpdir(), "design-studio-dsh-canvas-"));
const withDrafts = join(scratch, "with-drafts");
const withoutDrafts = join(scratch, "without-drafts");
const directories: Record<string, string> = { drafted: withDrafts, fresh: withDrafts, empty: withoutDrafts };
// Completion marks written through the spawned canvas stay in scratch, never in the real app state.
process.env.DESIGN_STUDIO_STATE_DIR = join(scratch, "state");

let signedIn = true;
const hostEvents: Record<string, (payload: unknown) => void> = {};
let handler: Handler | undefined;
let dispose: (() => void) | undefined;
let host: Server;
let base = "";

beforeAll(async () => {
  mkdirSync(join(withDrafts, ".design", "drafts", "home", "hero"), { recursive: true });
  writeFileSync(join(withDrafts, ".design", "drafts", "home", "hero", "v1.html"), "<!doctype html><title>Hero</title><h1>Hero</h1>");
  mkdirSync(withoutDrafts, { recursive: true });

  // The smallest DSH host the adapter needs: one prefix route, a login check, sessions and their folders.
  const ctx = {
    webServer: {
      register(route: { kind: string; path: string; handler: Handler }) {
        expect({ kind: route.kind, path: route.path }).toEqual({ kind: "prefix", path: CANVAS_PREFIX });
        handler = route.handler;
        return () => (handler = undefined);
      },
    },
    connection: { requestRejection: () => (signedIn ? undefined : 401) },
    sessions: { get: (id: string) => (id in directories ? { id } : undefined) },
    workingDirectory: { get: (session: { id: string }) => directories[session.id] },
    on: (event: string, listener: (payload: unknown) => void) => void (hostEvents[event] = listener),
    inject: (_services: string[], callback: (sub: unknown) => void) => callback(ctx),
    effect: (start: () => () => void) => (dispose = start()),
  };
  serveCanvas(ctx, pluginRoot);

  host = createServer((req, res) => (handler ? handler(req, res) : res.writeHead(503).end()));
  await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(host.address() as AddressInfo).port}`;
});

afterAll(() => {
  dispose?.();
  host.close();
  rmSync(scratch, { recursive: true, force: true });
});

test("a visitor who is not signed in to DSH gets nothing from the canvas", async () => {
  signedIn = false;
  try {
    const response = await fetch(`${base}/design-studio/drafted/`);
    expect(response.status).toBe(401);
    expect(await response.text()).toBe("");
  } finally {
    signedIn = true;
  }
});

test("only live sessions and read requests are served", async () => {
  expect((await fetch(`${base}/design-studio/nobody/`)).status).toBe(404);
  expect((await fetch(`${base}/design-studio/drafted`)).status).toBe(404);
  // A session id that is not valid percent-encoding is just an unknown session.
  expect((await fetch(`${base}/design-studio/%E0%A4%A/`)).status).toBe(404);
  const write = await fetch(`${base}/design-studio/drafted/api/drafts`, { method: "POST" });
  expect({ status: write.status, allow: write.headers.get("allow") }).toEqual({ status: 405, allow: "GET, HEAD" });
});

test("a session without drafts gets a page that says so", async () => {
  const response = await fetch(`${base}/design-studio/empty/`);
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(html).toContain("No drafts yet");
  // No meta refresh: it would wipe what the user is typing.
  expect(html).not.toContain('http-equiv="refresh"');
  expect(html).toContain("context: { scope: 'project' }");
  expect(html).not.toContain("Canvas preview:");
  expect((await fetch(`${base}/design-studio/empty/api/drafts`)).status).toBe(404);
});

test("a fresh session in a workspace with legacy drafts does not silently reopen them", async () => {
  expect(await (await fetch(`${base}/design-studio/fresh/`)).text()).toContain('No drafts yet');
  expect((await fetch(`${base}/design-studio/fresh/d/home/hero/v1.html`)).status).toBe(404);
});

test("a session with drafts gets its canvas, drafts and change feed through DSH", async () => {
  mkdirSync(join(withDrafts, '.design/sessions'), { recursive: true });
  writeFileSync(join(withDrafts, '.design/sessions/drafted'), '@legacy');
  const page = await fetch(`${base}/design-studio/drafted/?theme=dark`);
  expect(page.status).toBe(200);
  expect(page.headers.get("content-type")).toContain("text/html");
  const html = await page.text();
  expect(html).toContain('"theme":"dark"');
  expect(html).toContain(JSON.stringify(join(withDrafts, ".design")));

  const drafts = await fetch(`${base}/design-studio/drafted/api/drafts`);
  // Only the canvas page itself is served without the sandbox.
  expect(page.headers.get("content-security-policy")).toBeNull();
  expect(drafts.headers.get("content-security-policy")).toBe("sandbox allow-scripts");
  const { targets } = (await drafts.json()) as { targets: { target: string }[] };
  expect(targets.map((entry) => entry.target)).toEqual(["home"]);

  const draft = await fetch(`${base}/design-studio/drafted/d/home/hero/v1.html`);
  expect(draft.status).toBe(200);
  // Drafts run scripts, so they must stay sandboxed away from the DSH origin.
  expect(draft.headers.get("content-security-policy")).toBe("sandbox allow-scripts");
  expect(await draft.text()).toContain("<h1>Hero</h1>");

  const abort = new AbortController();
  const events = await fetch(`${base}/design-studio/drafted/events`, { signal: abort.signal });
  expect(events.status).toBe(200);
  expect(events.headers.get("content-type")).toContain("text/event-stream");
  abort.abort();
}, 30_000);

describe("prompts from the canvas", () => {
  const prompt = { id: "message-0001", text: "Please update design draft home/hero (v1).\nRequested change: bigger heading", context: { target: "home", draft: "hero", version: 1 } };
  const post = (session: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}/design-studio/${session}/api/prompt`, { method: "POST", headers: { origin: base, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  test("steer the session's root agent, which wakes it when idle", async () => {
    const steered: { content: { text: string }[]; source: { kind: string } }[] = [];
    const agent = { session: { header: { id: "drafted" } }, steer: (message: (typeof steered)[number]) => steered.push(message) };
    hostEvents["agent/created"]!({ agent });
    // A subagent of the same session is never the one steered.
    hostEvents["agent/created"]!({ agent: { session: { header: { id: "drafted", origin: "subagent" } }, steer: () => steered.push({ content: [{ text: "wrong agent" }], source: { kind: "user" } }) } });

    expect(await (await fetch(`${base}/design-studio/drafted/api/chat`)).json()).toEqual({ transport: "dsh", messages: [] });
    const response = await post("drafted", prompt);
    expect(await response.json()).toEqual({ ok: true, transport: "dsh" });
    expect(steered).toHaveLength(1);
    expect(steered[0]!.source.kind).toBe("user");
    expect(steered[0]!.content[0]!.text).toContain("Requested change: bigger heading");

    hostEvents["agent/disposed"]!({ agent });
    expect((await post("drafted", { ...prompt, id: "message-0002" })).status).toBe(503);
    expect(await (await fetch(`${base}/design-studio/drafted/api/chat`)).json()).toEqual({ transport: null, messages: [] });
  });

  test("a project prompt steers the agent with its scope and names no draft; a legacy version prompt names its draft", async () => {
    const steered: { content: { text: string }[] }[] = [];
    const agent = { session: { header: { id: "drafted" } }, steer: (message: (typeof steered)[number]) => steered.push(message) };
    hostEvents["agent/created"]!({ agent });
    try {
      const project = { id: "project-0001", text: "Start a new variant: a calmer onboarding direction", context: { scope: "project" } };
      expect(await (await post("drafted", project)).json()).toEqual({ ok: true, transport: "dsh" });
      expect(await (await post("drafted", { ...prompt, id: "message-0003" })).json()).toEqual({ ok: true, transport: "dsh" });
      expect(steered.map((message) => message.content[0]!.text)).toEqual([
        "Message from the design canvas (scope: project, no draft open):\nStart a new variant: a calmer onboarding direction",
        `Message from the design canvas (draft home/hero v1):\n${prompt.text}`,
      ]);
      // One scope only: a project prompt that also names a draft, or an unknown scope, is refused.
      expect((await post("drafted", { ...project, context: { scope: "project", target: "home", draft: "hero", version: 1 } })).status).toBe(400);
      expect((await post("drafted", { ...project, context: { scope: "view" } })).status).toBe(400);
      expect((await post("drafted", { ...project, context: [] })).status).toBe(400);
      // A missing name must not pass as the string "undefined".
      expect((await post("drafted", { ...prompt, context: { draft: "hero", version: 1 } })).status).toBe(400);
      expect((await post("drafted", { ...prompt, context: { target: "home", version: 1 } })).status).toBe(400);
      expect(steered).toHaveLength(2);
    } finally {
      hostEvents["agent/disposed"]!({ agent });
    }
  });

  test("the generated preview line is steered unchanged under the adapter's heading", async () => {
    const steered: string[] = [];
    const agent = { session: { header: { id: "drafted" } }, steer: (message: { content: { text: string }[] }) => steered.push(message.content[0]!.text) };
    hostEvents["agent/created"]!({ agent });
    try {
      const [node] = buildGraph([{ target: "home", drafts: [{ target: "home", id: "hero", meta: {}, metaError: null, versions: [1], versionHashes: { 1: "h1" } }] }]);
      const refine = buildPrompt({ node, selection: null, intent: null, preview: { width: 390, height: 844, theme: "dark" } }, "Tighter spacing")!;
      const project = buildPrompt({ node: undefined, selection: null, intent: { kind: "new-variant", first: false }, preview: { width: 768, height: 1024, theme: "light" } }, "Calmer")!;
      expect(refine.text.split("\n")[0]).toBe("Canvas preview: 390x844, dark");
      expect(project.text).toStartWith("Canvas preview: 768x1024, light\n");
      expect(await (await post("drafted", { id: "preview-0001", ...refine })).json()).toEqual({ ok: true, transport: "dsh" });
      expect(await (await post("drafted", { id: "preview-0002", ...project })).json()).toEqual({ ok: true, transport: "dsh" });
      expect(steered).toEqual([
        `Message from the design canvas (draft home/hero v1):\n${refine.text}`,
        `Message from the design canvas (scope: project, no draft open):\n${project.text}`,
      ]);
    } finally {
      hostEvents["agent/disposed"]!({ agent });
    }
  });

  test("a retried prompt id steers once and is acknowledged; a different payload under that id is refused", async () => {
    const steered: string[] = [];
    const agent = { session: { header: { id: "drafted" } }, steer: (message: { content: { text: string }[] }) => steered.push(message.content[0]!.text) };
    const fork = { id: "retry-0001", text: "Please fork design draft home/hero (v1) into a new variant.", context: { target: "home", draft: "hero", version: 1 } };
    // No agent: nothing was sent, so the same id may be retried once one runs.
    hostEvents["agent/disposed"]!({ agent });
    expect((await post("drafted", fork)).status).toBe(503);
    hostEvents["agent/created"]!({ agent });
    try {
      const answers = await Promise.all([post("drafted", fork), post("drafted", fork)]);
      expect(answers.map((r) => r.status)).toEqual([200, 200]);
      const bodies = await Promise.all(answers.map((r) => r.json()));
      expect(bodies.filter((b) => b.duplicate === true)).toHaveLength(1);
      expect(bodies.every((b) => b.ok === true && b.transport === "dsh")).toBe(true);
      expect(await (await post("drafted", fork)).json()).toEqual({ ok: true, transport: "dsh", duplicate: true });
      expect((await post("drafted", { ...fork, text: "something else" })).status).toBe(409);
      expect((await post("drafted", { ...fork, context: { scope: "project" } })).status).toBe(409);
      expect(steered).toHaveLength(1);
      // Ids are per session: the same id in another session is its own prompt.
      hostEvents["agent/created"]!({ agent: { session: { header: { id: "fresh" } }, steer: () => steered.push("fresh") } });
      expect((await post("fresh", fork)).status).toBe(200);
      expect(steered).toHaveLength(2);
    } finally {
      hostEvents["agent/disposed"]!({ agent });
    }
  });

  test("are refused from another origin, as a form post, signed out, or malformed", async () => {
    const steered: unknown[] = [];
    hostEvents["agent/created"]!({ agent: { session: { header: { id: "drafted" } }, steer: (message: unknown) => steered.push(message) } });
    expect((await post("drafted", prompt, { origin: "https://evil.example" })).status).toBe(403);
    expect((await post("drafted", prompt, { "content-type": "text/plain" })).status).toBe(415);
    expect((await post("drafted", { ...prompt, context: { ...prompt.context, target: "../x" } })).status).toBe(400);
    expect((await post("nobody", prompt)).status).toBe(404);
    expect((await fetch(`${base}/design-studio/drafted/api/prompt`)).status).toBe(405);
    signedIn = false;
    try {
      expect((await post("drafted", prompt)).status).toBe(401);
    } finally {
      signedIn = true;
    }
    expect(steered).toEqual([]);
  });
});

describe("workspace completion through DSH", () => {
  const url = () => `${base}/design-studio/drafted/api/workspace`;
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(url(), { method: "POST", headers: { origin: base, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  test("cross-site, form, other-method and signed-out calls are refused by the adapter", async () => {
    expect((await post({ key: "home", done: true }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await fetch(url(), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(403);
    expect((await post({ key: "home", done: true }, { "content-type": "text/plain" })).status).toBe(415);
    expect((await fetch(url(), { headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await fetch(url(), { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    const put = await fetch(url(), { method: "PUT", headers: { origin: base } });
    expect({ status: put.status, allow: put.headers.get("allow") }).toEqual({ status: 405, allow: "GET, HEAD, POST" });
    // Other canvas paths stay read-only.
    expect((await fetch(`${base}/design-studio/drafted/api/drafts`, { method: "POST", headers: { origin: base } })).status).toBe(405);
    signedIn = false;
    try {
      expect((await fetch(url())).status).toBe(401);
      expect((await post({ key: "home", done: true })).status).toBe(401);
    } finally {
      signedIn = true;
    }
  });

  // Needs the completion worker's GET/POST /api/workspace in src/server/canvas-server.ts.
  test("GET and POST reach the adapter-spawned canvas with its key, and a browser-sent token is ignored", async () => {
    mkdirSync(join(withDrafts, ".design/sessions"), { recursive: true });
    writeFileSync(join(withDrafts, ".design/sessions/drafted"), "@legacy");
    const read = async () => {
      const response = await fetch(url(), { headers: { origin: base, "x-design-studio-token": "forged" } });
      expect(response.status).toBe(200);
      return (await response.json()) as { done: string[] };
    };
    expect(Array.isArray((await read()).done)).toBe(true);
    const marked = await post({ key: "draft:home/hero", done: true });
    expect(marked.status).toBe(200);
    expect((await read()).done).toContain("draft:home/hero");
    expect((await post({ key: "draft:home/hero", done: false })).status).toBe(200);
    expect((await read()).done).not.toContain("draft:home/hero");
  }, 30_000);
});
