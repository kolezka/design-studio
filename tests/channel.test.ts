// The Claude Code channel end to end: a real `design-studio channel` process speaking MCP
// on stdio, and a real canvas server that finds it through the registry.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGraph } from "../src/canvas/graph/build";
import { buildPrompt } from "../src/canvas/workspace/actions";

const CLI = join(import.meta.dir, "..", "bin", "design-studio");
const scratch = mkdtempSync(join(tmpdir(), "design-studio-channel-"));
const project = join(scratch, "project");
const registry = join(scratch, "channels");
const env = { ...process.env, DESIGN_STUDIO_CHANNELS_DIR: registry, CLAUDE_PROJECT_DIR: project };

let channel: ReturnType<typeof Bun.spawn<"pipe", "pipe", "pipe">>;
let canvas: ReturnType<typeof Bun.spawn>;
let base = "";
let token = "";
const lines: unknown[] = [];
let nextId = 1;

function send(message: object) {
  channel.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  channel.stdin.flush();
}

async function waitFor<T>(find: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const found = find();
    if (found !== undefined) return found;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

async function call(method: string, params: object = {}) {
  const id = nextId++;
  send({ id, method, params });
  return waitFor(() => lines.find((line) => (line as { id?: number }).id === id) as { result?: Record<string, unknown>; error?: unknown } | undefined, method);
}

function post(body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${base}api/prompt`, {
    method: "POST",
    headers: { origin: base.slice(0, -1), "content-type": "application/json", "x-design-studio-token": token, ...headers },
    body: JSON.stringify(body),
  });
}

beforeAll(async () => {
  mkdirSync(join(project, ".design", "drafts", "home", "hero"), { recursive: true });
  writeFileSync(join(project, ".design", "drafts", "home", "hero", "v1.html"), "<h1>Hero</h1>");

  channel = Bun.spawn(["bun", CLI, "channel"], { cwd: project, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  void (async () => {
    let buffered = "";
    for await (const chunk of channel.stdout) {
      buffered += new TextDecoder().decode(chunk);
      let newline = buffered.indexOf("\n");
      while (newline !== -1) {
        lines.push(JSON.parse(buffered.slice(0, newline)));
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf("\n");
      }
    }
  })();

  canvas = Bun.spawn(["bun", CLI, "canvas", "--port", "0"], { cwd: project, env, stdout: "pipe", stderr: "pipe" });
  const reader = canvas.stdout.getReader();
  let output = "";
  while (!/http:\/\/127\.0\.0\.1:\d+\/\?key=[0-9a-f]+/.test(output)) {
    const { value, done } = await reader.read();
    if (done) throw new Error("canvas exited");
    output += new TextDecoder().decode(value);
  }
  const address = /http:\/\/127\.0\.0\.1:\d+\/\?key=[0-9a-f]+/.exec(output)![0];
  base = address.slice(0, address.indexOf("?"));
  const page = await (await fetch(address)).text();
  token = JSON.parse(/const initial = (\{.*\});/.exec(page)![1]!).promptToken;
});

afterAll(async () => {
  channel.stdin.end();
  canvas.kill();
  await Promise.all([channel.exited, canvas.exited]);
  rmSync(scratch, { recursive: true, force: true });
});

test("the channel declares itself and stays on a handshake Claude Code delivers channel messages on", async () => {
  const { result } = await call("initialize", { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  expect(result?.protocolVersion).toBe("2025-06-18");
  expect(result?.capabilities).toEqual({ experimental: { "claude/channel": {} }, tools: {} });
  const instructions = String(result?.instructions);
  expect(instructions).toContain("canvas_reply");
  expect(instructions).toContain("checks pending");
  expect(instructions).toContain("same message_id");
  expect(instructions).not.toContain("When done, call canvas_reply again with a one or two sentence summary.");
  // The skill resolves mode, scope and settings; the channel must not override it.
  expect(instructions).toContain("Resolve the mode, scope and render settings with the design-studio skill, including sizes, themes or a mode the user states");
  expect(instructions).not.toContain("at the size and theme of the request's \"Canvas preview:\" line");
  expect(instructions).toContain("A review-only request checks the existing revision: no Write, no publication notice and no fix");
  expect(instructions).toContain("Without a mode, an edit is a Sketch");
  // The edit step must keep the explicit in-place exception for the named file only, and restore stays new.
  expect(instructions).toContain("write the complete file first: the next version, or only the named version when the user explicitly asked to edit it in place; a restore always adds a new version");
  expect(instructions).toContain("naming the exact file written");
  const order = ["write the complete file first", "checks pending", "in the background"].map((phrase) => instructions.indexOf(phrase));
  expect(order.every((index) => index > 0)).toBe(true);
  expect(order).toEqual([...order].sort((a, b) => a - b));
  send({ method: "notifications/initialized" });
  const tools = await call("tools/list");
  expect((tools.result?.tools as { name: string }[]).map((tool) => tool.name)).toEqual(["canvas_reply"]);
});

test("a prompt from the canvas page reaches the session as a channel event", async () => {
  // The canvas looks for the channel every few seconds; wait until it reports one.
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && (await (await fetch(`${base}api/chat`, { headers: { "x-design-studio-token": token } })).json()).transport !== "channel") await Bun.sleep(100);
  expect((await (await fetch(`${base}api/chat`, { headers: { "x-design-studio-token": token } })).json()).transport).toBe("channel");

  const response = await post({ id: "message-0001", text: "Please update design draft home/hero (v1).\nRequested change: bigger heading", context: { target: "home", draft: "hero", version: 1 } });
  expect(await response.json()).toEqual({ ok: true, transport: "channel" });
  const event = await waitFor(() => lines.find((line) => (line as { method?: string }).method === "notifications/claude/channel") as { params: { content: string; meta: Record<string, string> } } | undefined, "channel event");
  expect(event.params.content).toContain("Requested change: bigger heading");
  expect(event.params.meta).toEqual({ target: "home", draft: "hero", version: "1", message_id: "message-0001" });
});

test("the agent's reply reaches the canvas chat, tied to the message it answers", async () => {
  const reply = await call("tools/call", { name: "canvas_reply", arguments: { text: "Making the heading bigger in v2.", message_id: "message-0001" } });
  expect(reply.result?.isError).toBeUndefined();
  const deadline = Date.now() + 5000;
  const chat = () => fetch(`${base}api/chat`, { headers: { "x-design-studio-token": token } });
  let state = await (await chat()).json();
  while (Date.now() < deadline && state.messages.length < 2) {
    await Bun.sleep(100);
    state = await (await chat()).json();
  }
  expect(state.messages.map((m: { from: string }) => m.from)).toEqual(["user", "agent"]);
  expect(state.messages[1]).toMatchObject({ from: "agent", text: "Making the heading bigger in v2.", replyTo: "message-0001" });
});

test("a publish notice names its revision, so the canvas can build a revision card from data", async () => {
  const bad = await call("tools/call", { name: "canvas_reply", arguments: { text: "Wrote v2.", message_id: "message-0001", target: "home", draft: "hero" } });
  expect(bad.result?.isError).toBe(true);
  const reply = await call("tools/call", { name: "canvas_reply", arguments: { text: "Wrote .design/drafts/home/hero/v2.html, checks pending.", message_id: "message-0001", target: "home", draft: "hero", version: 2 } });
  expect(reply.result?.isError).toBeUndefined();
  const deadline = Date.now() + 5000;
  let found: { revision?: unknown; replyTo?: string } | undefined;
  while (Date.now() < deadline && !found) {
    const state = await (await fetch(`${base}api/chat`, { headers: { "x-design-studio-token": token } })).json();
    found = state.messages.find((m: { text: string }) => m.text.startsWith("Wrote .design/drafts/home/hero/v2.html"));
    if (!found) await Bun.sleep(100);
  }
  expect(found).toMatchObject({ replyTo: "message-0001", revision: { target: "home", draft: "hero", version: 2 } });
});

test("a project prompt from the canvas page reaches the session with scope and no draft", async () => {
  const response = await post({ id: "project-0001", text: "Question about the project: which direction is strongest?", context: { scope: "project" } });
  expect(await response.json()).toEqual({ ok: true, transport: "channel" });
  const event = await waitFor(
    () => lines.find((line) => (line as { params?: { meta?: { message_id?: string } } }).params?.meta?.message_id === "project-0001") as { params: { content: string; meta: Record<string, string> } } | undefined,
    "project channel event",
  );
  expect(event.params.meta).toEqual({ scope: "project", message_id: "project-0001" });
  expect(event.params.content).toBe("Question about the project: which direction is strongest?");
  const reply = await call("tools/call", { name: "canvas_reply", arguments: { text: "Answering.", message_id: "project-0001" } });
  expect(reply.result?.isError).toBeUndefined();
  const state = await (await fetch(`${base}api/chat`, { headers: { "x-design-studio-token": token } })).json();
  expect(state.messages.find((m: { id: string }) => m.id === "project-0001")).toMatchObject({ from: "user", context: { scope: "project" } });
  expect(state.messages.find((m: { id: string }) => m.id === "message-0001")).toMatchObject({ context: { target: "home", draft: "hero", version: 1 } });
});

test("the generated preview line reaches the session unchanged, and the 8000 limit counts the whole composed request", async () => {
  const preview = { width: 768, height: 1024, theme: "light" as const };
  const captured = { node: undefined, selection: null, intent: { kind: "new-variant", first: false } as const, preview };
  const project = buildPrompt(captured, "A calmer tablet direction")!;
  expect(project.context).toEqual({ scope: "project" });
  expect(project.text).toStartWith("Canvas preview: 768x1024, light\n");
  expect(await (await post({ id: "preview-0001", ...project })).json()).toEqual({ ok: true, transport: "channel" });
  const event = await waitFor(
    () => lines.find((line) => (line as { params?: { meta?: { message_id?: string } } }).params?.meta?.message_id === "preview-0001") as { params: { content: string; meta: Record<string, string> } } | undefined,
    "preview channel event",
  );
  expect(event.params.content).toBe(project.text);
  expect(event.params.meta).toEqual({ scope: "project", message_id: "preview-0001" });

  const [node] = buildGraph([{ target: "home", drafts: [{ target: "home", id: "hero", meta: {}, metaError: null, versions: [1], versionHashes: { 1: "h1" } }] }]);
  const refine = buildPrompt({ node, selection: null, intent: null, preview: { width: 390, height: 844, theme: "dark" } }, "Tighter spacing")!;
  expect(refine.text.split("\n")[0]).toBe("Canvas preview: 390x844, dark");
  expect(await (await post({ id: "preview-0002", ...refine })).json()).toEqual({ ok: true, transport: "channel" });
  const refined = await waitFor(
    () => lines.find((line) => (line as { params?: { meta?: { message_id?: string } } }).params?.meta?.message_id === "preview-0002") as { params: { content: string } } | undefined,
    "refine channel event",
  );
  expect(refined.params.content).toBe(refine.text);

  // The bound applies to the composed text, so the generated line counts against it.
  const overhead = buildPrompt(captured, "")!.text.length;
  const at = (length: number) => buildPrompt(captured, "x".repeat(length - overhead))!;
  expect([at(8000).text.length, at(8001).text.length]).toEqual([8000, 8001]);
  const accepted8000 = await post({ id: "preview-0003", ...at(8000) });
  const refused8001 = await post({ id: "preview-0004", ...at(8001) });
  expect([accepted8000.status, refused8001.status]).toEqual([200, 400]);
});

test("a retry through the canvas with the same id is acknowledged but shown and delivered once", async () => {
  const body = { id: "retry-0001", text: "Please fork design draft home/hero (v1) into a new variant.", context: { target: "home", draft: "hero", version: 1 } };
  const answers = await Promise.all([post(body), post(body)]);
  expect(await Promise.all(answers.map((r) => r.json()))).toEqual([{ ok: true, transport: "channel" }, { ok: true, transport: "channel" }]);
  await Bun.sleep(300);
  expect(lines.filter((line) => (line as { params?: { meta?: { message_id?: string } } }).params?.meta?.message_id === "retry-0001")).toHaveLength(1);
  const state = await (await fetch(`${base}api/chat`, { headers: { "x-design-studio-token": token } })).json();
  expect(state.messages.filter((m: { id: string }) => m.id === "retry-0001")).toHaveLength(1);
  expect((await post({ ...body, text: "different" })).status).toBe(502);
});

test("prompts without the page's origin, token or JSON body are refused before reaching the session", async () => {
  const before = lines.length;
  const prompt = { id: "message-0002", text: "injected", context: { target: "home", draft: "hero", version: 1 } };
  expect((await post(prompt, { origin: "http://evil.example" })).status).toBe(403);
  expect((await post(prompt, { "x-design-studio-token": "wrong" })).status).toBe(403);
  expect((await post(prompt, { "content-type": "text/plain" })).status).toBe(415);
  expect((await fetch(`${base}api/prompt`)).status).toBe(405);
  expect((await post({ ...prompt, text: "" })).status).toBe(400);
  expect((await post({ ...prompt, context: { scope: "project", target: "home" } })).status).toBe(400);
  expect((await post({ ...prompt, context: { scope: "project" } }, { "x-design-studio-token": "wrong" })).status).toBe(403);
  await Bun.sleep(200);
  expect(lines.slice(before).filter((line) => (line as { method?: string }).method === "notifications/claude/channel")).toEqual([]);
});

test("a canvas started with --no-channel, as DSH does, never relays a Claude Code session in the same project", async () => {
  // DSH supplies a private key to its child; a standalone --no-channel launch does not.
  const other = Bun.spawn(["bun", CLI, "canvas", "--port", "0", "--no-channel"], {
    cwd: project, env: { ...env, DESIGN_STUDIO_CANVAS_KEY: "a".repeat(48) }, stdout: "pipe", stderr: "pipe",
  });
  try {
    const reader = other.stdout.getReader();
    let output = "";
    while (!/http:\/\/127\.0\.0\.1:\d+\/\S*/.test(output)) {
      const { value, done } = await reader.read();
      if (done) throw new Error("canvas exited");
      output += new TextDecoder().decode(value);
    }
    expect(/http:\/\/127\.0\.0\.1:\d+\/\S*/.exec(output)![0]).not.toContain("key=");
  } finally {
    other.kill();
    await other.exited;
  }
  // Even with the key, the server does not look for the channel registered above, which is live.
  const { startCanvasServer } = await import("../src/server/canvas-server");
  const chatKey = "k".repeat(48);
  const server = startCanvasServer({ root: join(project, ".design"), port: 0, registry, chatKey, channel: false });
  try {
    await Bun.sleep(300);
    const state = await (await fetch(`http://127.0.0.1:${server.port}/api/chat`, { headers: { "x-design-studio-token": chatKey } })).json();
    expect(state).toEqual({ transport: null, messages: [] });
  } finally {
    server.stop(true);
  }
}, 20_000);

test("a separate drafts directory can be paired with an explicit session project", async () => {
  const root = join(scratch, "design-worktree", ".design");
  mkdirSync(join(root, "drafts"), { recursive: true });
  const { startCanvasServer } = await import("../src/server/canvas-server");
  for (const [sessionProject, expected] of [[undefined, null], [project, "channel"]] as const) {
    const chatKey = "k".repeat(48);
    // No ancestors: this test process started the channel, which would make it the canvas's own session.
    const server = startCanvasServer({ root, registry, port: 0, chatKey, sessionProject, ancestors: [] });
    try {
      const state = await (await fetch(`http://127.0.0.1:${server.port}/api/chat`, { headers: { "x-design-studio-token": chatKey } })).json();
      expect(state.transport).toBe(expected);
    } finally {
      server.stop(true);
    }
  }
});

test("without the key from the printed address, a local caller can load the canvas but not talk to the session", async () => {
  // The page itself is public on loopback; any local process, another user's included, can fetch it.
  const page = await (await fetch(base)).text();
  expect(JSON.parse(/const initial = (\{.*\});/.exec(page)![1]!).promptToken).toBe("");
  expect(await (await fetch(`${base}api/chat`)).json()).toEqual({ transport: null, messages: [] });
  const rejected = await post({ id: "message-0003", text: "x", context: { target: "home", draft: "hero", version: 1 } }, { "x-design-studio-token": "" });
  expect(rejected.status).toBe(403);
  expect((await rejected.json()).error).toContain("full canvas URL");

  // Chat events reach only a keyed stream.
  const read = async (path: string) => {
    const abort = new AbortController();
    const response = await fetch(`${base}${path}`, { signal: abort.signal });
    const reader = response.body!.getReader();
    let text = "";
    const until = Date.now() + 1500;
    void (async () => {
      while (Date.now() < until) {
        const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
        if (done) break;
        text += new TextDecoder().decode(value);
      }
    })();
    return { text: () => text, stop: () => abort.abort() };
  };
  const anonymous = await read("events");
  const keyed = await read(`events?key=${token}`);
  await Bun.sleep(200);
  await call("tools/call", { name: "canvas_reply", arguments: { text: "only for the keyed page" } });
  await Bun.sleep(600);
  expect(keyed.text()).toContain("only for the keyed page");
  expect(anonymous.text()).not.toContain("only for the keyed page");
  anonymous.stop();
  keyed.stop();
});
