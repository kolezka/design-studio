import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCanvasServer } from "../../src/server/canvas-server";
import { CompletionStore } from "../../src/server/completion-store";

const scratch = mkdtempSync(join(tmpdir(), "design-workspace-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const chatKey = "k".repeat(48);
let servers: Bun.Server<undefined>[] = [];
afterEach(() => {
  for (const server of servers) server.stop(true);
  servers = [];
});

let counter = 0;
function canvas() {
  const base = join(scratch, `case-${counter++}`);
  const root = join(base, "project", ".design");
  const state = join(base, "state");
  const draft = join(root, "drafts", "home", "bold");
  mkdirSync(draft, { recursive: true });
  writeFileSync(join(draft, "v1.html"), "<p>bold</p>");
  writeFileSync(join(draft, "meta.json"), JSON.stringify({ variant: "calm" }));
  const server = startCanvasServer({ root, port: 0, chatKey, channel: false, stateDir: state });
  servers.push(server);
  const origin = `http://127.0.0.1:${server.port}`;
  const get = () => fetch(`${origin}/api/workspace`);
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${origin}/api/workspace`, {
      method: "POST",
      headers: { origin, "content-type": "application/json", "x-design-studio-token": chatKey, ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  return { root, state, origin, get, post };
}

describe("/api/workspace", () => {
  test("starts with nothing done, without a token", async () => {
    const { get } = canvas();
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ done: [] });
  });

  test("marks and unmarks a variant and a draft, and the mark survives a restart", async () => {
    const { get, post, root, state } = canvas();
    expect(await (await post({ key: "variant:calm", done: true })).json()).toEqual({ done: ["variant:calm"] });
    expect(await (await post({ key: "draft:home/bold", done: true })).json()).toEqual({ done: ["draft:home/bold", "variant:calm"] });
    expect(await (await get()).json()).toEqual({ done: ["draft:home/bold", "variant:calm"] });
    const again = startCanvasServer({ root, port: 0, chatKey, channel: false, stateDir: state });
    servers.push(again);
    expect(await (await fetch(`http://127.0.0.1:${again.port}/api/workspace`)).json()).toEqual({ done: ["draft:home/bold", "variant:calm"] });
    expect(await (await post({ key: "variant:calm", done: false })).json()).toEqual({ done: ["draft:home/bold"] });
  });

  test("the design folder is not written to", async () => {
    const { post, root } = canvas();
    const before = JSON.stringify([readdirSync(root, { recursive: true }), readFileSync(join(root, "drafts", "home", "bold", "meta.json"), "utf8")]);
    expect((await post({ key: "variant:calm", done: true })).status).toBe(200);
    expect(JSON.stringify([readdirSync(root, { recursive: true }), readFileSync(join(root, "drafts", "home", "bold", "meta.json"), "utf8")])).toBe(before);
  });

  test("a write needs the same origin, a JSON body and the key", async () => {
    const { post, get } = canvas();
    expect((await post({ key: "variant:calm", done: true }, { origin: "http://evil.example" })).status).toBe(403);
    expect((await post({ key: "variant:calm", done: true }, { "content-type": "text/plain" })).status).toBe(415);
    expect((await post({ key: "variant:calm", done: true }, { "x-design-studio-token": "x".repeat(48) })).status).toBe(403);
    expect((await post({ key: "variant:calm", done: true }, { "x-design-studio-token": "" })).status).toBe(403);
    expect(await (await get()).json()).toEqual({ done: [] });
  });

  test("a forged host is refused", async () => {
    const { origin } = canvas();
    const response = await fetch(`${origin}/api/workspace`, { headers: { host: "evil.example:80" } });
    expect(response.status).toBe(403);
  });

  test("a malformed request is refused", async () => {
    const { post, get } = canvas();
    for (const body of ["{", "[]", { key: "variant:calm" }, { key: "variant:calm", done: "yes" }, { key: "variant:../x", done: true }, { key: "calm", done: true }, { key: "variant:calm", done: true, extra: 1 }, "x".repeat(10_000)]) {
      expect((await post(body)).status).toBe(400);
    }
    expect(await (await get()).json()).toEqual({ done: [] });
  });

  test("only names the canvas already shows can be marked or are reported", async () => {
    const { post, get, root, state } = canvas();
    expect((await post({ key: "variant:secret", done: true })).status).toBe(404);
    expect((await post({ key: "draft:home/secret", done: true })).status).toBe(404);
    // A mark for a draft that has since gone is kept but not reported.
    await new CompletionStore(root, state).set("draft:gone/away", true);
    expect(await (await get()).json()).toEqual({ done: [] });
    // Undoing is always allowed, so stale marks can be cleared.
    expect(await (await post({ key: "draft:gone/away", done: false })).json()).toEqual({ done: [] });
    expect(new CompletionStore(root, state).read()).toEqual([]);
  });

  test("other methods are refused", async () => {
    const { origin } = canvas();
    const response = await fetch(`${origin}/api/workspace`, { method: "PUT" });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, HEAD, POST");
    // DSH passes HEAD through, so it must answer like GET.
    expect((await fetch(`${origin}/api/workspace`, { method: "HEAD" })).status).toBe(200);
  });

  test("a corrupt record fails closed on read and write, after a valid one worked", async () => {
    const { post, get, root, state } = canvas();
    expect((await post({ key: "variant:calm", done: true })).status).toBe(200);
    const { file } = new CompletionStore(root, state);
    writeFileSync(file, "{ broken");
    const read = await get();
    expect(read.status).toBe(500);
    const body = await read.json();
    expect(body.done).toBeUndefined();
    expect(typeof body.error).toBe("string");
    expect((await post({ key: "draft:home/bold", done: true })).status).toBe(500);
    expect(readFileSync(file, "utf8")).toBe("{ broken");
  });
});
