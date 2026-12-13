// The key a host adapter (DSH) hands its spawned canvas: accepted only with --no-channel and
// only in the format the adapter generates, so it can never open a session's prompt path.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "bin", "design-studio");
const scratch = mkdtempSync(join(tmpdir(), "design-studio-adapter-key-"));
mkdirSync(join(scratch, ".design", "drafts"), { recursive: true });
const KEY = "a".repeat(48);

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

async function start(args: string[], key: string) {
  const proc = Bun.spawn(["bun", CLI, "canvas", "--port", "0", ...args], {
    cwd: scratch,
    env: { ...process.env, DESIGN_STUDIO_CANVAS_KEY: key, DESIGN_STUDIO_CHANNELS_DIR: join(scratch, "channels") },
    stdout: "pipe",
    stderr: "pipe",
  });
  return proc;
}

test("standalone --no-channel printed URL allows completion without enabling chat", async () => {
  const project = join(scratch, "standalone");
  const draft = join(project, ".design", "drafts", "home", "hero");
  mkdirSync(draft, { recursive: true });
  await Bun.write(join(draft, "v1.html"), "<h1>Hero</h1>");
  const env = { ...process.env, DESIGN_STUDIO_STATE_DIR: join(scratch, "state") };
  delete (env as NodeJS.ProcessEnv).DESIGN_STUDIO_CANVAS_KEY;
  const proc = Bun.spawn(["bun", CLI, "canvas", "--no-channel", "--port", "0"], { cwd: project, env, stdout: "pipe", stderr: "pipe" });
  try {
    let line = "";
    for await (const bytes of proc.stdout) {
      line += new TextDecoder().decode(bytes);
      if (line.includes("\n")) break;
    }
    const url = new URL(line.split(" ")[3]!);
    const headers = { origin: url.origin, "content-type": "application/json", "x-design-studio-token": url.searchParams.get("key") ?? "" };
    const done = await fetch(new URL("api/workspace", url), { method: "POST", headers, body: JSON.stringify({ key: "draft:home/hero", done: true }) });
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ done: ["draft:home/hero"] });
    const chat = await fetch(new URL("api/prompt", url), { method: "POST", headers, body: JSON.stringify({ id: "message-0001", text: "Hello", context: { scope: "project" } }) });
    expect(chat.status).toBe(503);
  } finally {
    proc.kill();
    await proc.exited;
  }
});

test("with a channel, an adapter key is refused and the canvas does not start", async () => {
  const proc = await start([], KEY);
  const code = await proc.exited;
  expect(code).not.toBe(0);
  expect(await new Response(proc.stderr).text()).toContain("only accepted with --no-channel");
});

test("a malformed adapter key is refused instead of silently replaced", async () => {
  for (const bad of ["", "short", "A".repeat(48), `${KEY}0`]) {
    const proc = await start(["--no-channel"], bad);
    expect(await proc.exited).not.toBe(0);
    expect(await new Response(proc.stderr).text()).toContain("48 lowercase hex");
  }
});

test("with --no-channel, a valid key is used, never printed, and opens no prompt path", async () => {
  const proc = await start(["--no-channel"], KEY);
  try {
    const reader = proc.stdout.getReader();
    let printed = "";
    while (!/http:\/\/127\.0\.0\.1:\d+\//.test(printed)) {
      const { value, done } = await reader.read();
      if (done) break;
      printed += new TextDecoder().decode(value);
    }
    expect(printed).not.toContain(KEY);
    const base = /http:\/\/127\.0\.0\.1:\d+\//.exec(printed)![0];
    const prompt = await fetch(`${base}api/prompt`, {
      method: "POST",
      headers: { origin: base.slice(0, -1), "content-type": "application/json", "x-design-studio-token": KEY },
      body: JSON.stringify({ id: "message-0001", text: "x", context: { scope: "project" } }),
    });
    expect(prompt.status).toBe(503);
  } finally {
    proc.kill();
    await proc.exited;
  }
});
