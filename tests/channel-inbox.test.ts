// Canvas prompts without the development channels flag: a real `design-studio inbox`
// process, as the Monitor tool runs it, reading from a real channel server.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPrompt } from "../src/canvas/workspace/actions";
import { INBOX_LINE_BUDGET, runInbox } from "../src/channel/inbox";
import { findChannel, register } from "../src/channel/registry";

const CLI = join(import.meta.dir, "..", "bin", "design-studio");
const scratch = mkdtempSync(join(tmpdir(), "design-studio-inbox-"));
const project = join(scratch, "project");
const registry = join(scratch, "channels");
const env = { ...process.env, DESIGN_STUDIO_CHANNELS_DIR: registry, CLAUDE_PROJECT_DIR: project, TMPDIR: scratch };

type Proc = ReturnType<typeof Bun.spawn<"pipe", "pipe", "pipe">>;
let channel: Proc;
const rpc: Record<string, unknown>[] = [];
let nextId = 1;

function readLines(stream: ReadableStream<Uint8Array>, into: Record<string, unknown>[]) {
  void (async () => {
    let buffered = "";
    for await (const chunk of stream) {
      buffered += new TextDecoder().decode(chunk);
      let newline = buffered.indexOf("\n");
      while (newline !== -1) {
        into.push(JSON.parse(buffered.slice(0, newline)));
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf("\n");
      }
    }
  })();
}

async function waitFor<T>(find: () => T | undefined, what: string, ms = 8000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const found = find();
    if (found !== undefined) return found;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

async function call(method: string, params: object = {}) {
  const id = nextId++;
  channel.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  channel.stdin.flush();
  return waitFor(() => rpc.find((line) => line.id === id), method);
}

function channelEvents() {
  return rpc.filter((line) => line.method === "notifications/claude/channel") as { params: { content: string; meta: Record<string, string> } }[];
}

async function rawPrompt(id: string, text: string, context: object = { target: "home", draft: "hero", version: 1 }) {
  const entry = await waitFor(() => findChannel(project, registry) ?? undefined, "channel registration");
  return fetch(`http://127.0.0.1:${entry.port}/prompt`, {
    method: "POST",
    headers: { authorization: `Bearer ${entry.token}`, "content-type": "application/json" },
    body: JSON.stringify({ id, text, context }),
  });
}

async function prompt(id: string, text: string, context?: object) {
  expect((await rawPrompt(id, text, context)).status).toBe(200);
}

function startInbox() {
  const proc: Proc = Bun.spawn(["bun", CLI, "inbox"], { cwd: project, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const lines: Record<string, unknown>[] = [];
  readLines(proc.stdout, lines);
  return { proc, lines };
}

async function stop(proc: Proc) {
  proc.kill();
  await proc.exited;
}

beforeAll(async () => {
  mkdirSync(join(project, ".design", "drafts", "home", "hero"), { recursive: true });
  writeFileSync(join(project, ".design", "drafts", "home", "hero", "v1.html"), "<h1>Hero</h1>");
  channel = Bun.spawn(["bun", CLI, "channel"], { cwd: project, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  readLines(channel.stdout, rpc);
  await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
});

afterAll(async () => {
  channel.stdin.end();
  await channel.exited;
  rmSync(scratch, { recursive: true, force: true });
});

test("with an inbox attached, a canvas prompt arrives as one JSON line and not as a channel event", async () => {
  const inbox = startInbox();
  try {
    const ready = await waitFor(() => inbox.lines.find((line) => line.type === "ready"), "inbox ready");
    expect(ready).toMatchObject({ source: "design-studio", channel_pid: channel.pid });

    const before = channelEvents().length;
    await prompt("inbox-0001", "Please update design draft home/hero (v1).\nRequested change: bigger heading");
    const event = await waitFor(() => inbox.lines.find((line) => line.type === "prompt"), "inbox prompt");
    expect(event).toEqual({
      type: "prompt",
      source: "design-studio",
      message_id: "inbox-0001",
      target: "home",
      draft: "hero",
      version: 1,
      text: "Please update design draft home/hero (v1).\nRequested change: bigger heading",
    });
    await Bun.sleep(200);
    expect(channelEvents().length).toBe(before);
  } finally {
    await stop(inbox.proc);
  }
});

// The Monitor tool cuts an event line at about 500 characters, so a long prompt printed
// whole lost the user's request (2026-12-20: a selected chart card ate the whole line).
test("a prompt too long for one Monitor line keeps the line short and leaves the full text in a file", async () => {
  const inbox = startInbox();
  try {
    await waitFor(() => inbox.lines.find((line) => line.type === "ready"), "inbox ready");
    const text = `Please update design draft home/hero (v1).\nSelected text: ${"Live 30 min 1 h 3 h ".repeat(100)}\nRequested change: a better chart`;
    await prompt("inbox-long-0001", text);
    const event = await waitFor(() => inbox.lines.find((line) => line.message_id === "inbox-long-0001"), "long prompt");
    expect(JSON.stringify(event).length).toBeLessThanOrEqual(INBOX_LINE_BUDGET);
    expect(event).toMatchObject({ type: "prompt", target: "home", draft: "hero", version: 1, truncated: true });
    expect(readFileSync(event.text_file as string, "utf8")).toBe(text);
    expect(text.startsWith(event.text as string)).toBe(true);
  } finally {
    await stop(inbox.proc);
  }
});

test("project prompts reach the inbox with their scope and no draft, in the order sent with version prompts", async () => {
  const inbox = startInbox();
  try {
    await waitFor(() => inbox.lines.find((line) => line.type === "ready"), "inbox ready");
    await prompt("project-0001", "Question about the project: which variant is furthest along?", { scope: "project" });
    await prompt("project-0002", "Refine home/hero v1: tighter spacing", { target: "home", draft: "hero", version: 1 });
    await prompt("project-0003", "Start a new variant: a dense dashboard direction", { scope: "project" });
    await waitFor(() => (inbox.lines.filter((line) => line.type === "prompt").length === 3 ? true : undefined), "three prompts");
    expect(inbox.lines.filter((line) => line.type === "prompt")).toEqual([
      { type: "prompt", source: "design-studio", message_id: "project-0001", scope: "project", text: "Question about the project: which variant is furthest along?" },
      { type: "prompt", source: "design-studio", message_id: "project-0002", target: "home", draft: "hero", version: 1, text: "Refine home/hero v1: tighter spacing" },
      { type: "prompt", source: "design-studio", message_id: "project-0003", scope: "project", text: "Start a new variant: a dense dashboard direction" },
    ]);
  } finally {
    await stop(inbox.proc);
  }
});

test("a canvas prompt with its generated preview line reaches the inbox with that exact text", async () => {
  const inbox = startInbox();
  try {
    await waitFor(() => inbox.lines.find((line) => line.type === "ready"), "inbox ready");
    const generated = buildPrompt({ node: undefined, selection: null, intent: { kind: "new-variant", first: false }, preview: { width: 390, height: 844, theme: "dark" } }, "A denser phone direction")!;
    expect(generated.text.split("\n")[0]).toBe("Canvas preview: 390x844, dark");
    await prompt("preview-0001", generated.text, generated.context);
    const event = await waitFor(() => inbox.lines.find((line) => line.message_id === "preview-0001"), "preview prompt");
    expect(event).toEqual({ type: "prompt", source: "design-studio", message_id: "preview-0001", scope: "project", text: generated.text });
  } finally {
    await stop(inbox.proc);
  }
});

test("a project prompt sent with no inbox goes out as a scope-only channel event and is replayed to the next inbox", async () => {
  await prompt("project-0004", "What should the next direction be?", { scope: "project" });
  const event = await waitFor(() => channelEvents().find((e) => e.params.meta.message_id === "project-0004"), "project channel event");
  expect(event.params.meta).toEqual({ scope: "project", message_id: "project-0004" });
  const inbox = startInbox();
  try {
    const replayed = await waitFor(() => inbox.lines.find((line) => line.message_id === "project-0004"), "replayed project prompt");
    expect(replayed).toEqual({ type: "prompt", source: "design-studio", message_id: "project-0004", scope: "project", text: "What should the next direction be?" });
  } finally {
    await stop(inbox.proc);
  }
});

test("a prompt that names both the project scope and a draft is refused by the channel", async () => {
  const entry = await waitFor(() => findChannel(project, registry) ?? undefined, "channel registration");
  const send = (context: unknown) =>
    fetch(`http://127.0.0.1:${entry.port}/prompt`, {
      method: "POST",
      headers: { authorization: `Bearer ${entry.token}`, "content-type": "application/json" },
      body: JSON.stringify({ id: "project-bad1", text: "x", context }),
    });
  expect((await send({ scope: "project", target: "home", draft: "hero", version: 1 })).status).toBe(400);
  expect((await send({ scope: "view" })).status).toBe(400);
  expect((await send({})).status).toBe(400);
});

test("a retried prompt id reaches the inbox once and is acknowledged; a different payload under it is refused", async () => {
  const inbox = startInbox();
  try {
    await waitFor(() => inbox.lines.find((line) => line.type === "ready"), "inbox ready");
    const text = "Please restore design draft home/hero: write v3 with the content of v1, unchanged.";
    const answers = await Promise.all([rawPrompt("retry-0001", text), rawPrompt("retry-0001", text)]);
    expect(answers.map((r) => r.status)).toEqual([200, 200]);
    const bodies = await Promise.all(answers.map((r) => r.json()));
    expect(bodies.filter((b) => b.duplicate === true)).toHaveLength(1);
    expect((await rawPrompt("retry-0001", "a different request")).status).toBe(409);
    await Bun.sleep(300);
    expect(inbox.lines.filter((line) => line.message_id === "retry-0001")).toHaveLength(1);
  } finally {
    await stop(inbox.proc);
  }
  // Without an inbox, a retry is not sent again as a channel event either.
  const before = channelEvents().length;
  await prompt("retry-0002", "a question", { scope: "project" });
  await prompt("retry-0002", "a question", { scope: "project" });
  await Bun.sleep(300);
  expect(channelEvents().length - before).toBe(1);
  // Nor replayed twice to the next inbox.
  const next = startInbox();
  try {
    await waitFor(() => next.lines.find((line) => line.message_id === "retry-0002"), "replayed retry");
    await Bun.sleep(200);
    expect(next.lines.filter((line) => line.message_id === "retry-0002")).toHaveLength(1);
  } finally {
    await stop(next.proc);
  }
});

test("a prompt sent while no inbox listens reaches the next inbox, unless the agent already answered it", async () => {
  // No inbox: the prompt goes out as a channel event, which without the flag reaches nobody.
  await prompt("inbox-0002", "answered over the channel");
  await prompt("inbox-0003", "lost without the flag");
  await waitFor(() => (channelEvents().filter((e) => e.params.meta.message_id.startsWith("inbox-000")).length === 2 ? true : undefined), "two channel events");
  const reply = await call("tools/call", { name: "canvas_reply", arguments: { text: "On it.", message_id: "inbox-0002" } });
  expect((reply.result as { isError?: boolean }).isError).toBeUndefined();

  const inbox = startInbox();
  try {
    await waitFor(() => inbox.lines.find((line) => line.type === "prompt"), "replayed prompt");
    await Bun.sleep(200);
    expect(inbox.lines.filter((line) => line.type === "prompt").map((line) => line.message_id)).toEqual(["inbox-0003"]);
  } finally {
    await stop(inbox.proc);
  }

  // Delivered once: a later inbox does not get it again.
  const again = startInbox();
  try {
    await waitFor(() => again.lines.find((line) => line.type === "ready"), "inbox ready");
    await Bun.sleep(200);
    expect(again.lines.filter((line) => line.type === "prompt")).toEqual([]);
  } finally {
    await stop(again.proc);
  }
});

test("the inbox picks its own session's channel over a newer one in the same project", () => {
  const dir = join(scratch, "pick");
  const base = { port: 1, token: "t".repeat(64), cwd: project };
  // Both pids must be alive; this process stands in for both servers.
  const unregisterOwn = register({ ...base, pid: process.pid, ppid: 111, startedAt: 1 }, dir);
  writeFileSync(join(dir,`${process.ppid}.json`), JSON.stringify({ ...base, pid: process.ppid, ppid: 222, startedAt: 2 }));
  try {
    expect(findChannel(project, dir)?.ppid).toBe(222);
    expect(findChannel(project, dir, [999, 111])?.ppid).toBe(111);
    expect(findChannel(project, dir, [333])?.ppid).toBe(222);
  } finally {
    unregisterOwn();
  }
});

test("with no channel server for the project the inbox says so and fails, instead of staying silent", async () => {
  const out: string[] = [];
  const code = await runInbox({ projectDir: join(scratch, "nowhere"), registry, write: (line) => out.push(line), waitMs: 100 });
  expect(code).toBe(1);
  expect(out).toHaveLength(1);
  expect(JSON.parse(out[0]!)).toMatchObject({ type: "error" });
  expect(out[0]).toContain("No design-studio channel server");
});

test("when the session ends, an attached inbox reports it and exits non-zero", async () => {
  const other = join(scratch, "ending");
  mkdirSync(other, { recursive: true });
  const session: Proc = Bun.spawn(["bun", CLI, "channel"], { cwd: other, env: { ...env, CLAUDE_PROJECT_DIR: other }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const out: string[] = [];
  await waitFor(() => findChannel(other, registry) ?? undefined, "second channel");
  const done = runInbox({ projectDir: other, registry, write: (line) => out.push(line), waitMs: 300 });
  await waitFor(() => (out.some((line) => line.includes('"ready"')) ? true : undefined), "inbox ready");
  session.stdin.end();
  await session.exited;
  expect(await done).toBe(1);
  expect(JSON.parse(out.at(-1)!)).toMatchObject({ type: "error" });
  expect(out.at(-1)).toContain("stopped");
}, 15_000);

// A session started in the main checkout that works in a worktree: drafts and the canvas
// live in the worktree, the channel is registered with the main checkout.
function gitRepoWithWorktree(name: string) {
  const main = join(scratch, name, "main");
  const tree = join(scratch, name, "tree");
  mkdirSync(main, { recursive: true });
  const git = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    if (!result.success) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  };
  git(main, "init", "-q");
  git(main, "commit", "-q", "--allow-empty", "-m", "init");
  git(main, "worktree", "add", "-q", tree);
  mkdirSync(join(tree, ".design", "drafts"), { recursive: true });
  return { main, tree };
}

test("a canvas in a worktree finds the channel of its session started in the main checkout", async () => {
  const { main, tree } = gitRepoWithWorktree("session-tree");
  const session: Proc = Bun.spawn(["bun", CLI, "channel"], { cwd: main, env: { ...env, CLAUDE_PROJECT_DIR: main }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  try {
    await waitFor(() => findChannel(main, registry) ?? undefined, "main checkout channel");
    const { startCanvasServer } = await import("../src/server/canvas-server");
    const chatKey = "k".repeat(48);
    const server = startCanvasServer({ root: join(tree, ".design"), registry, port: 0, chatKey });
    try {
      const state = await (await fetch(`http://127.0.0.1:${server.port}/api/chat`, { headers: { "x-design-studio-token": chatKey } })).json();
      expect(state.transport).toBe("channel");
    } finally {
      server.stop(true);
    }
  } finally {
    session.stdin.end();
    await session.exited;
  }
}, 15_000);

test("an inbox run from a worktree reads its own session's channel registered in the main checkout", async () => {
  const { main, tree } = gitRepoWithWorktree("inbox-tree");
  const session: Proc = Bun.spawn(["bun", CLI, "channel"], { cwd: main, env: { ...env, CLAUDE_PROJECT_DIR: main }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const { CLAUDE_PROJECT_DIR: _, ...noProject } = env;
  const inbox: Proc = Bun.spawn(["bun", CLI, "inbox"], { cwd: tree, env: noProject, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const lines: Record<string, unknown>[] = [];
  readLines(inbox.stdout, lines);
  try {
    const ready = await waitFor(() => lines.find((line) => line.type === "ready" || line.type === "error"), "inbox ready", 20_000);
    expect(ready).toMatchObject({ type: "ready", channel_pid: session.pid });
  } finally {
    await stop(inbox);
    session.stdin.end();
    await session.exited;
  }
}, 30_000);

test("a channel from another worktree of the same repository is used when no own session or exact project matches", () => {
  const { main, tree } = gitRepoWithWorktree("same-repo");
  const { tree: otherTree } = gitRepoWithWorktree("other-repo");
  const dir = join(scratch, "same-repo-registry");
  const base = { port: 1, token: "t".repeat(64), startedAt: 1 };
  const unregister = register({ ...base, pid: process.pid, cwd: main }, dir);
  try {
    expect(findChannel(tree, dir)?.cwd).toBe(main);
    expect(findChannel(otherTree, dir)).toBeNull();
  } finally {
    unregister();
  }
});

test("the caller's own session wins even when it was started in an unrelated directory", () => {
  const dir = join(scratch, "own-elsewhere");
  const base = { port: 1, token: "t".repeat(64) };
  const unregisterOwn = register({ ...base, pid: process.pid, ppid: 111, cwd: join(scratch, "elsewhere"), startedAt: 1 }, dir);
  writeFileSync(join(dir, `${process.ppid}.json`), JSON.stringify({ ...base, pid: process.ppid, ppid: 222, cwd: project, startedAt: 2 }));
  try {
    expect(findChannel(project, dir, [111])?.ppid).toBe(111);
    expect(findChannel(project, dir, [])?.ppid).toBe(222);
  } finally {
    unregisterOwn();
  }
});
