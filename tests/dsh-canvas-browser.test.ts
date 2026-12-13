import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error The adapter is plain JavaScript without types.
import { serveCanvas } from "../dsh/canvas.js";

type Handler = (req: IncomingMessage, res: ServerResponse) => unknown;

const CHROME = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium", Bun.which("google-chrome"), Bun.which("chromium")].find((p): p is string => !!p && existsSync(p));
const BROWSER = Bun.which("agent-browser");
const session = `dsh-canvas-test-${process.pid}`;
const project = mkdtempSync(join(tmpdir(), "design-studio-dsh-browser-"));
const drafts = join(project, ".design", "drafts", "home");

let handler: Handler | undefined;
let dispose: (() => void) | undefined;
let beforeFeed: (() => void) | undefined;
const hostEvents: Record<string, (payload: unknown) => void> = {};
let host: Server;
let base = "";

// Each one changes how the real handler's next answer to one route reaches the browser.
const interceptors: { method: string; path: string; apply: (res: ServerResponse) => Promise<void> | void }[] = [];

/** The request reaches the handler only at `release`, so its answer reflects the state at that moment. */
function holdRequest(method: string, path: string) {
  let arrive!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  const open = new Promise<void>((resolve) => (release = resolve));
  interceptors.push({ method, path, apply: () => (arrive(), open) });
  const timeout = Bun.sleep(9000).then(() => Promise.reject(new Error(`${method} ${path} never arrived`)));
  return { arrived: Promise.race([arrived, timeout]), release };
}

/** The handler runs as usual, but its answer is held back until `release`. */
function holdNext(method: string, path: string) {
  let arrive!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  const open = new Promise<void>((resolve) => (release = resolve));
  interceptors.push({
    method,
    path,
    apply: (res) => {
      const realEnd = res.end.bind(res) as (...args: unknown[]) => ServerResponse;
      res.end = ((...args: unknown[]) => (void open.then(() => realEnd(...args)), res)) as typeof res.end;
      arrive();
    },
  });
  const timeout = Bun.sleep(9000).then(() => Promise.reject(new Error(`${method} ${path} never arrived`)));
  return { arrived: Promise.race([arrived, timeout]), release };
}

/** The handler runs as usual, but the browser gets a gateway error instead of its answer. */
function loseNextReply(path: string) {
  interceptors.push({
    method: "POST",
    path,
    apply: (res) => {
      const realWriteHead = res.writeHead.bind(res) as (...args: unknown[]) => ServerResponse;
      const realEnd = res.end.bind(res) as (...args: unknown[]) => ServerResponse;
      res.writeHead = (() => realWriteHead(502, { "content-type": "text/plain" })) as typeof res.writeHead;
      res.end = (() => realEnd("reply lost")) as typeof res.end;
    },
  });
}

function writeDraft(id: string) {
  mkdirSync(join(drafts, id), { recursive: true });
  writeFileSync(join(drafts, id, "v1.html"), `<!doctype html><body><h1>${id}</h1></body>`);
}

async function browser(...args: string[]) {
  const process = Bun.spawn([BROWSER!, "--session", session, ...args], { stdout: "pipe", stderr: "pipe" });
  const [output, error, code] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited]);
  if (code !== 0) throw new Error(`agent-browser ${args[0]} failed: ${error} ${output}`);
  return output.trim();
}

/** Where each preview on the canvas really loads from, once the draft inside has answered. */
async function loadedPreviews(count: number): Promise<string[]> {
  const read = `[...document.querySelectorAll('iframe')].filter(f => f.dataset.ready && f.dataset.ready === f.dataset.nonce).map(f => new URL(f.src).pathname).sort()`;
  for (let attempt = 0; attempt < 40; attempt++) {
    const previews = JSON.parse(await browser("eval", "--json", read)).data.result as string[];
    if (previews.length >= count) return previews;
    await Bun.sleep(250);
  }
  throw new Error(`fewer than ${count} previews loaded`);
}

beforeAll(async () => {
  writeDraft("hero");
  mkdirSync(join(project, '.design/sessions'), { recursive: true });
  writeFileSync(join(project, '.design/sessions/s1'), '@legacy');
  const ctx = {
    webServer: { register: (route: { handler: Handler }) => ((handler = route.handler), () => (handler = undefined)) },
    connection: { requestRejection: () => undefined },
    // s2 has no brief yet, so it gets the empty page, even though legacy drafts exist in the project.
    sessions: { get: (id: string) => (["s1", "s2", "s3", "s4"].includes(id) ? { id } : undefined) },
    on: (event: string, listener: (payload: unknown) => void) => void (hostEvents[event] = listener),
    workingDirectory: { get: () => project },
    inject: (_services: string[], callback: (sub: unknown) => void) => callback(ctx),
    effect: (start: () => () => void) => (dispose = start()),
  };
  serveCanvas(ctx, join(import.meta.dir, ".."));
  host = createServer((req, res) => {
    if (req.url?.split('?')[0]?.endsWith('/events') && beforeFeed) {
      const switchBrief = beforeFeed;
      beforeFeed = undefined;
      switchBrief();
    }
    const caught = interceptors.findIndex((one) => one.method === req.method && req.url?.split("?")[0] === one.path);
    const waitFor = caught >= 0 ? interceptors.splice(caught, 1)[0]!.apply(res) : undefined;
    if (waitFor) return waitFor.then(() => (handler ? handler(req, res) : res.writeHead(503).end()));
    return handler ? handler(req, res) : res.writeHead(503).end();
  });
  await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(host.address() as AddressInfo).port}`;
});

afterAll(() => {
  if (BROWSER) Bun.spawnSync([BROWSER, "--session", session, "close"], { stdout: "ignore", stderr: "ignore" });
  dispose?.();
  host.close();
  rmSync(project, { recursive: true, force: true });
});

// The canvas used to address its drafts, change feed and theme links from the site root,
// which only works when it owns the whole origin. Under DSH it lives below a path.
test.skipIf(!CHROME || !BROWSER)("the canvas works when it is served below a path, as it is inside DSH", async () => {
  await browser("open", `${base}/design-studio/s1/?view=history&theme=dark`);
  await browser("set", "viewport", "1600", "1000");
  expect(await loadedPreviews(1)).toEqual(["/design-studio/s1/d/home/hero/v1.html"]);

  // A new draft arrives over the change feed, with no reload.
  writeDraft("split");
  expect(await loadedPreviews(2)).toEqual(["/design-studio/s1/d/home/hero/v1.html", "/design-studio/s1/d/home/split/v1.html"]);

  // The theme switch stays on the canvas instead of leaving for the site root.
  await browser("eval", "--json", "document.getElementById('light').click()");
  await loadedPreviews(2);
  const page = JSON.parse(await browser("eval", "--json", "({ path: location.pathname, theme: document.documentElement.dataset.theme })")).data.result;
  expect(page).toEqual({ path: "/design-studio/s1/", theme: "light" });

  const fresh = join(project, '.design/briefs/store/drafts/shop/cart');
  mkdirSync(fresh, { recursive: true });
  writeFileSync(join(fresh, 'v1.html'), '<h1>Fresh cart</h1>');
  writeFileSync(join(project, '.design/sessions/s1'), 'store');
  let visible: string[] = [];
  for (let attempt = 0; attempt < 20; attempt++) {
    visible = await loadedPreviews(1);
    if (visible.includes('/design-studio/s1/d/shop/cart/v1.html')) break;
    await Bun.sleep(200);
  }
  expect(visible).toEqual(['/design-studio/s1/d/shop/cart/v1.html']);
}, 60_000);

test.skipIf(!CHROME || !BROWSER)('a brief switch before the event stream opens also replaces the project header', async () => {
  const pointer = join(project, '.design/sessions/s1');
  const drafts = join(project, '.design/briefs/next/drafts/shop/cart');
  mkdirSync(drafts, { recursive: true });
  writeFileSync(join(drafts, 'v1.html'), '<h1>Next cart</h1>');
  writeFileSync(pointer, '@legacy');
  beforeFeed = () => writeFileSync(pointer, 'next');
  await browser('open', `${base}/design-studio/s1/?view=history&theme=dark`);
  let header = '';
  for (let attempt = 0; attempt < 30; attempt++) {
    header = JSON.parse(await browser('eval', '--json', "document.querySelector('#project')?.textContent ?? ''")).data.result;
    if (header === 'next') break;
    await Bun.sleep(100);
  }
  expect(beforeFeed).toBeUndefined();
  expect(header).toBe('next');
  expect(await loadedPreviews(1)).toEqual(['/design-studio/s1/d/shop/cart/v1.html']);
}, 30_000);

test.skipIf(!CHROME || !BROWSER)("an empty DSH session sends a project question or the first variant, and never reloads over typing", async () => {
  const steered: string[] = [];
  const agent = { session: { header: { id: "s2" } }, steer: (message: { content: { text: string }[] }) => steered.push(message.content[0]!.text) };
  hostEvents["agent/created"]!({ agent });
  const read = async (script: string) => JSON.parse(await browser("eval", "--json", script)).data.result;
  try {
    await browser("open", `${base}/design-studio/s2/`);
    // No legacy draft is discovered for a session without a brief.
    expect(await read("document.querySelectorAll('iframe').length")).toBe(0);
    await read("(() => { const m = document.getElementById('message'); m.value = 'Which direction suits a dense admin tool?'; document.getElementById('ask').click(); return true })()");
    for (let i = 0; i < 40 && steered.length < 1; i++) await Bun.sleep(100);
    await read("(() => { const m = document.getElementById('message'); m.value = 'A calm onboarding flow'; document.getElementById('firstVariant').click(); return true })()");
    for (let i = 0; i < 40 && steered.length < 2; i++) await Bun.sleep(100);
    expect(steered).toEqual([
      "Message from the design canvas (scope: project, no draft open):\nAbout this design project (no draft open):\nWhich direction suits a dense admin tool?",
      'Message from the design canvas (scope: project, no draft open):\nPlease create the first variant of this design project: a new design direction as new drafts, each with "variant" set in meta.json.\nDo not change existing drafts.\nDirection: A calm onboarding flow',
    ]);

    // Half-typed text survives the refresh interval, even once drafts exist for this session.
    await read("(() => { const m = document.getElementById('message'); m.focus(); m.value = 'half typed'; window.marker = 1; return true })()");
    const fresh = join(project, ".design/briefs/empty-s2/drafts/home/one");
    mkdirSync(fresh, { recursive: true });
    writeFileSync(join(fresh, "v1.html"), "<h1>One</h1>");
    writeFileSync(join(project, ".design/sessions/s2"), "empty-s2");
    await Bun.sleep(6500);
    expect(await read("({ marker: window.marker, text: document.getElementById('message')?.value })")).toEqual({ marker: 1, text: "half typed" });

    // Once the box is empty and unfocused, the page moves on to the canvas.
    await read("(() => { const m = document.getElementById('message'); m.value = ''; m.blur(); return true })()");
    let empty = true;
    for (let i = 0; i < 40 && empty; i++) {
      await Bun.sleep(250);
      empty = await read("!!document.querySelector('[data-empty-canvas]')").catch(() => true);
    }
    expect(empty).toBe(false);
  } finally {
    hostEvents["agent/disposed"]!({ agent });
  }
}, 45_000);

const read = async (script: string) => JSON.parse(await browser("eval", "--json", script)).data.result;
const until = async (check: () => boolean, ms = 4000) => {
  for (let i = 0; i < ms / 50 && !check(); i++) await Bun.sleep(50);
};
/** What a keystroke in the box does: the value changes and an input event fires. */
const typeInBox = (text: string) =>
  read(`(() => { const m = document.getElementById('message'); m.value = ${JSON.stringify(text)}; m.dispatchEvent(new InputEvent('input', { bubbles: true })); return true })()`);
const click = (id: "ask" | "firstVariant") => read(`(document.getElementById('${id}').click(), true)`);
const status = () => read("document.getElementById('status').textContent");

function steeredAgent(id: string) {
  const steered: string[] = [];
  const agent = { session: { header: { id } }, steer: (message: { content: { text: string }[] }) => steered.push(message.content[0]!.text) };
  hostEvents["agent/created"]!({ agent });
  return { steered, dispose: () => hostEvents["agent/disposed"]!({ agent }) };
}

test.skipIf(!CHROME || !BROWSER)("an empty page retries an unconfirmed prompt under its id, and a changed prompt gets a new one", async () => {
  const { steered, dispose } = steeredAgent("s3");
  try {
    await browser("open", `${base}/design-studio/s3/`);
    await typeInBox("A dark dashboard");
    // The adapter steers the agent, but the browser only sees a gateway error.
    loseNextReply("/design-studio/s3/api/prompt");
    await click("ask");
    await until(() => steered.length >= 1);
    for (let i = 0; i < 40 && !String(await status()).startsWith("Not sent"); i++) await Bun.sleep(50);
    expect(await status()).toBe("Not sent: HTTP 502");
    await click("ask");
    for (let i = 0; i < 40 && (await status()) !== "Sent to the agent."; i++) await Bun.sleep(50);
    expect(await status()).toBe("Sent to the agent.");
    expect(steered).toHaveLength(1);

    // The same words under another action are a different prompt, so they are not taken for a retry.
    await typeInBox("A light dashboard");
    loseNextReply("/design-studio/s3/api/prompt");
    await click("ask");
    await until(() => steered.length >= 2);
    for (let i = 0; i < 40 && !String(await status()).startsWith("Not sent"); i++) await Bun.sleep(50);
    await click("firstVariant");
    await until(() => steered.length >= 3);
    expect(await status()).toBe("Sent to the agent.");
    expect(steered.map((text) => text.split("\n").at(-1))).toEqual(["A dark dashboard", "A light dashboard", "Direction: A light dashboard"]);
  } finally {
    dispose();
  }
}, 30_000);

test.skipIf(!CHROME || !BROWSER)("a prompt that succeeds does not erase what was typed while it was sending", async () => {
  const { steered, dispose } = steeredAgent("s3");
  try {
    await browser("open", `${base}/design-studio/s3/`);
    await typeInBox("first");
    let held = holdNext("POST", "/design-studio/s3/api/prompt");
    await click("ask");
    await held.arrived;
    await typeInBox("first, then more");
    held.release();
    for (let i = 0; i < 40 && (await status()) !== "Sent to the agent."; i++) await Bun.sleep(50);
    expect(await read("document.getElementById('message').value")).toBe("first, then more");

    // Typing away and back to the sent words is still new typing.
    await typeInBox("second");
    held = holdNext("POST", "/design-studio/s3/api/prompt");
    await click("ask");
    await held.arrived;
    await typeInBox("second!");
    await typeInBox("second");
    held.release();
    for (let i = 0; i < 40 && steered.length < 2; i++) await Bun.sleep(50);
    for (let i = 0; i < 40 && (await status()) !== "Sent to the agent."; i++) await Bun.sleep(50);
    expect(await read("document.getElementById('message').value")).toBe("second");

    // Untouched, the box is cleared as before.
    await typeInBox("third");
    await click("ask");
    for (let i = 0; i < 40 && steered.length < 3; i++) await Bun.sleep(50);
    for (let i = 0; i < 40 && (await read("document.getElementById('message').value")) !== ""; i++) await Bun.sleep(50);
    expect(await read("document.getElementById('message').value")).toBe("");
  } finally {
    dispose();
  }
}, 30_000);

test.skipIf(!CHROME || !BROWSER)("the empty page rechecks the box after its refresh check returns, before it reloads", async () => {
  const { dispose } = steeredAgent("s4");
  const pointer = join(project, ".design/sessions/s4");
  const cases: [string, () => Promise<unknown>][] = [
    ["typing", () => typeInBox("half typed")],
    ["focus", () => read("(document.getElementById('message').focus(), true)")],
    ["a send in flight", async () => {
      await typeInBox("in flight");
      const send = holdNext("POST", "/design-studio/s4/api/prompt");
      await click("ask");
      await send.arrived;
      // Unblur, so only the pending send can be what stops the reload.
      await read("(document.activeElement.blur(), true)");
      held.push(send.release);
    }],
    ["a finished send", async () => {
      await typeInBox("quick one");
      await click("ask");
      for (let i = 0; i < 40 && (await status()) !== "Sent to the agent."; i++) await Bun.sleep(50);
    }],
  ];
  const held: (() => void)[] = [];
  const kept: { name: string; marker: unknown }[] = [];
  try {
    for (const [name, act] of cases) {
      rmSync(pointer, { force: true });
      await browser("open", `${base}/design-studio/s4/`);
      await read("(window.marker = 1, true)");
      const poll = holdRequest("GET", "/design-studio/s4/");
      await poll.arrived;
      await act();
      const fresh = join(project, ".design/briefs/empty-s4/drafts/home/one");
      mkdirSync(fresh, { recursive: true });
      writeFileSync(join(fresh, "v1.html"), "<h1>One</h1>");
      writeFileSync(pointer, "empty-s4");
      poll.release();
      await Bun.sleep(1500);
      kept.push({ name, marker: await read("window.marker ?? null") });
      for (const release of held.splice(0)) release();
    }
    expect(kept).toEqual(cases.map(([name]) => ({ name, marker: 1 })));
  } finally {
    for (const release of held) release();
    interceptors.length = 0;
    dispose();
  }
}, 90_000);
