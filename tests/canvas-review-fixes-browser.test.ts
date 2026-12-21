// Workspace paths found in review, each driven the way a user reaches it: real clicks and keys
// through the browser driver, which refuse hidden or covered controls.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "bin", "design-studio");
const browser = Bun.which("agent-browser");
const chrome = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", Bun.which("google-chrome"), Bun.which("chromium")].find((p) => p && existsSync(p));
const enabled = !!browser && !!chrome;
const children: ReturnType<typeof Bun.spawn>[] = [];
let session = "";
let starts = 0;
let root = "";

afterEach(async () => {
  if (browser) Bun.spawnSync([browser, "--session", session, "close"], { stdout: "ignore", stderr: "ignore" });
  for (const child of children.splice(0)) {
    child.kill();
    await child.exited;
  }
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

async function run(...args: string[]) {
  const proc = Bun.spawn([browser!, "--session", session, ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code) throw new Error(`agent-browser ${args[0]}: ${err} ${out}`);
  return out.trim();
}
async function evaluate(expression: string) {
  return JSON.parse(await run("eval", "--json", expression)).data.result;
}
async function until(expression: string, label: string, tries = 80) {
  for (let i = 0; i < tries; i++) {
    if (await evaluate(expression).catch(() => false)) return;
    await Bun.sleep(100);
  }
  throw new Error(`Timed out waiting for ${label}`);
}
/** A real pointer click: the driver refuses an element that is hidden or covered. */
async function click(selector: string) {
  await run("click", selector);
}
const visible = (selector: string) => evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); return !!e && e.checkVisibility({ checkVisibilityCSS: true }) && e.getBoundingClientRect().width > 0; })()`);
/** Presses the mouse at a point of a frame, in page coordinates. */
async function pressIn(frame: string, dx: number, dy: number) {
  const p = await evaluate(`(() => { const r = document.querySelector(${JSON.stringify(frame)}).getBoundingClientRect(); return { x: Math.round(r.left + ${dx}), y: Math.round(r.top + ${dy}) }; })()`);
  await run("mouse", "move", String(p.x), String(p.y));
  await run("mouse", "down");
  await run("mouse", "up");
}

function draft(target: string, id: string, meta: object, versions: number[]) {
  const dir = join(root, ".design", "drafts", target, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "meta.json"), JSON.stringify(meta));
  for (const version of versions) writeFileSync(join(dir, `v${version}.html`), `<!doctype html><h1 style="margin:0;font-size:120px">${id} v${version}</h1>`);
}

const ALPHA = {
  variant: "alpha",
  versions: {
    v1: { change: "First cut" },
    v2: { parent: { draft: "a", version: 1 }, change: "Trend under the map" },
    v3: { parent: { draft: "a", version: 2 }, change: "Health in the header", check: { status: "pending" } },
  },
};

async function variants() {
  draft("home", "a", ALPHA, [1, 2, 3]);
  await Bun.sleep(1100);
  draft("home", "b", { variant: "beta", versions: { v1: { change: "Tabs" } } }, [1]);
}

async function start(query: string, options: { env?: Record<string, string | undefined>; viewport?: string[]; init?: string; before?: () => Promise<void> } = {}) {
  session = `canvas-fix-${process.pid}-${++starts}`;
  const env = options.env ?? process.env;
  const canvas = Bun.spawn(["bun", CLI, "canvas", "--port", "0"], { cwd: root, stdout: "pipe", stderr: "pipe", env: { ...env, DESIGN_STUDIO_STATE_DIR: join(root, "state") } });
  children.push(canvas);
  const reader = canvas.stdout.getReader();
  let output = "";
  while (!/http:\/\/127\.0\.0\.1:\d+\/\S*/.test(output)) {
    const next = await reader.read();
    if (next.done) throw new Error(`canvas exited: ${await new Response(canvas.stderr).text()}`);
    output += new TextDecoder().decode(next.value);
  }
  const url = output.match(/http:\/\/127\.0\.0\.1:\d+\/\S*/)![0] + query;
  const viewport = options.viewport ?? ["1440", "900"];
  if (options.init) {
    const path = join(root, "init.js");
    writeFileSync(path, options.init);
    await run("open", "--init-script", path);
  } else await run("open");
  await run("set", "viewport", viewport[0]!, viewport[1]!);
  await options.before?.();
  await run("open", url);
}

function scratch() {
  root = mkdtempSync(join(tmpdir(), "canvas-fix-"));
  mkdirSync(join(root, ".design", "drafts"), { recursive: true });
}

/** A real channel process the canvas finds through the registry; `reply` sends canvas_reply. */
async function channel() {
  const registry = join(root, "channels");
  const env = { ...process.env, DESIGN_STUDIO_CHANNELS_DIR: registry, CLAUDE_PROJECT_DIR: root };
  const proc = Bun.spawn(["bun", CLI, "channel"], { cwd: root, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  children.push(proc);
  let id = 1;
  const rpc = (method: string, params: object) => {
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: id++, method, params })}\n`);
    proc.stdin.flush();
  };
  rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
  for (let i = 0; i < 80 && !(existsSync(registry) && readdirSync(registry).length); i++) await Bun.sleep(100);
  return { env, reply: (args: object) => rpc("tools/call", { name: "canvas_reply", arguments: args }) };
}

async function openAlpha() {
  await until(`document.querySelector('#variantTitle')?.textContent === 'beta' && !!document.querySelector('#primaryBox iframe')`, "beta");
  await click(`#variantTabs button[data-variant="variant:alpha"]`);
  await until(`document.querySelector('#primaryLabel').textContent.includes('v3 · latest')`, "alpha v3");
}

test.skipIf(!enabled)("Fork on an older revision card binds that revision, even while (or after) it fails to load", async () => {
  scratch();
  await variants();
  const link = await channel();
  // v1 never loads, so the preview stays on v3 the whole time.
  await start("", { env: link.env, before: async () => void (await run("network", "route", "**/home/a/v1.html*", "--abort")) });
  await until(`document.querySelector('#chatStatus').textContent === 'Connected to Claude Code' && document.querySelector('#liveState').dataset.state === 'on'`, "connected");
  await openAlpha();
  link.reply({ text: "Wrote .design/drafts/home/a/v1.html.", target: "home", draft: "a", version: 1 });
  await until(`document.querySelector('#chatLog .chat-revision .rev-num')?.textContent === 'v1'`, "v1 card");
  await click("#chatLog .chat-revision .rev-actions button.link");
  await Bun.sleep(300);
  const state = await evaluate(`({ shown: document.querySelector('#primaryLabel').textContent.includes('v3'), request: document.querySelector('#request').value,
    intent: document.querySelector('#intentPicker').selectedOptions[0]?.textContent })`);
  expect(state.shown).toBe(true);
  expect(state.intent).toBe("Fork from v1");
  expect(state.request).toContain("fork design draft home/a (v1)");
}, 60_000);

test.skipIf(!enabled)("the workspace's Full preview attaches a picked element to the message", async () => {
  scratch();
  await variants();
  await start("&static=1");
  await openAlpha();
  await click("#fullPreview");
  await until(`document.querySelector('#dialog').open && document.querySelector('#dialogFrame').src.includes('ds_nonce')`, "full preview");
  await Bun.sleep(800);
  await pressIn("#dialogFrame", 60, 50);
  await until(`!document.querySelector('#inspector').hidden && !document.querySelector('#selection').hidden && document.querySelector('#selection').textContent.includes('a v3')`, "picked element in the composer", 40);
  expect(await evaluate(`document.querySelector('#request').value`)).toContain("a v3");
}, 60_000);

test.skipIf(!enabled)("collapsing the chat on the overview keeps a console and a way back to the chat", async () => {
  scratch();
  await variants();
  await start("&static=1");
  await openAlpha();
  await click("#boardButton");
  await until(`document.querySelector('#workspace').dataset.screen === 'board'`, "overview");
  await click("#chatToggle");
  expect({ composer: await visible("#description"), expand: await visible("#consoleExpand") }).toEqual({ composer: true, expand: true });
  await click("#consoleExpand");
  expect(await visible("#inspector")).toBe(true);
}, 60_000);

test.skipIf(!enabled)("the floating console shows a non-edit intent and a failed send's Retry", async () => {
  scratch();
  await variants();
  await start("&static=1");
  await openAlpha();
  await run("select", "#intentPicker", "fork");
  await click("#chatToggle");
  expect(await visible("#intentPicker")).toBe(true);
  expect(await evaluate(`document.querySelector('#intentPicker').selectedOptions[0].textContent`)).toBe("Fork from v3");
  // The server cannot be reached, so the send fails; its Retry must be reachable from the console.
  await run("network", "route", "**/api/prompt", "--abort");
  await run("fill", "#description", "A darker map");
  await run("press", "Enter");
  await until(`document.querySelector('.chat-message')?.dataset.delivery === 'failed'`, "failed send");
  expect(await visible("#consoleDock .chat-retry")).toBe(true);
  expect(await visible("#consoleDock #copy")).toBe(true);
}, 60_000);

test.skipIf(!enabled)("compare: swapping A=v3 with B=v1 gives A=v1 and B=v3", async () => {
  scratch();
  await variants();
  await start("&static=1");
  await openAlpha();
  await click("#compareToggle");
  await until(`!document.querySelector('#compareBar').hidden`, "compare");
  await run("select", "#compareWith", "1");
  await until(`document.querySelector('#compareWith').value === '1'`, "B v1");
  await click("#compareSwap");
  await until(`document.querySelector('#primaryBox iframe:not(.staged)')?.getAttribute('src').includes('/home/a/v1.html')`, "v1 as A");
  expect(await evaluate(`({ a: document.querySelector('#compareA').value, b: document.querySelector('#compareWith').value })`)).toEqual({ a: "1", b: "3" });
  // And back: B=v3 is the latest, so A follows the latest again.
  await click("#compareSwap");
  await until(`document.querySelector('#primaryBox iframe:not(.staged)')?.getAttribute('src').includes('/home/a/v3.html')`, "v3 as A again");
  expect(await evaluate(`({ a: document.querySelector('#compareA').value, b: document.querySelector('#compareWith').value })`)).toEqual({ a: "3", b: "1" });
}, 60_000);

test.skipIf(!enabled)("compare keeps B on another variant's revision when that variant publishes a newer one", async () => {
  scratch();
  await variants();
  await start("");
  await until(`document.querySelector('#liveState').dataset.state === 'on'`, "live");
  await openAlpha();
  await click("#compareToggle");
  await until(`!document.querySelector('#compareBar').hidden`, "compare");
  await run("select", "#compareWith", "home/b/v1");
  await until(`document.querySelector('#compareBox iframe')?.getAttribute('src').includes('/home/b/v1.html')`, "beta v1 as B");
  draft("home", "b", { variant: "beta", versions: { v1: { change: "Tabs" }, v2: { parent: { draft: "b", version: 1 }, change: "Rail" } } }, [1, 2]);
  await until(`!!document.querySelector('#compareWith option[value="home/b/v2"]')`, "beta v2 offered");
  expect(await evaluate(`document.querySelector('#compareWith').value`)).toBe("home/b/v1");
  expect(await evaluate(`document.querySelector('#compareBox iframe').getAttribute('src')`)).toContain("/home/b/v1.html");
}, 60_000);

test.skipIf(!enabled)("Show on a reply about a revision not on the canvas yet keeps it unread", async () => {
  scratch();
  await variants();
  const link = await channel();
  await start("", { env: link.env });
  await until(`document.querySelector('#chatStatus').textContent === 'Connected to Claude Code' && document.querySelector('#liveState').dataset.state === 'on'`, "connected");
  await openAlpha();
  await click("#chatToggle");
  link.reply({ text: "Wrote .design/drafts/home/c/v1.html.", target: "home", draft: "c", version: 1 });
  await until(`!document.querySelector('#peek').hidden`, "peek");
  await click("#peekShow");
  await Bun.sleep(200);
  expect(await evaluate(`({ peek: !document.querySelector('#peek').hidden, dot: !document.querySelector('#consoleUnread').hidden })`)).toEqual({ peek: true, dot: true });
}, 60_000);

test.skipIf(!enabled)("history at phone width keeps the theme and size controls", async () => {
  scratch();
  await variants();
  await start("&static=1&view=history", { viewport: ["390", "844"] });
  await until(`document.querySelectorAll('.node').length >= 4`, "graph");
  expect({ light: await visible("#light"), desktop: await visible("#desktop") }).toEqual({ light: true, desktop: true });
  expect(await evaluate(`[document.documentElement.scrollWidth, document.querySelector('#desktop').getBoundingClientRect().right <= innerWidth]`)).toEqual([390, true]);
  await click("#dark");
  await until(`document.querySelector('#dark').getAttribute('aria-current') === 'page'`, "dark picked", 20);
}, 60_000);

test.skipIf(!enabled)("Escape inside the preview ends select mode in the canvas too, and the select button keeps a name", async () => {
  scratch();
  await variants();
  await start("&static=1", { viewport: ["390", "844"] });
  await until(`document.querySelector('#workspace')?.dataset.screen === 'editor' && !!document.querySelector('#primaryBox iframe')`, "editor");
  expect(await evaluate(`document.querySelector('#selectElement').getAttribute('aria-label') || document.querySelector('#selectElement').innerText.trim()`)).toBeTruthy();
  await run("set", "viewport", "1440", "900");
  await openAlpha();
  await click("#selectElement");
  await until(`document.querySelector('#selectElement').getAttribute('aria-pressed') === 'true'`, "selecting");
  await run("focus", "#primaryBox iframe:not(.staged)");
  // Positive control: keys reach the draft, so the arrow key picks an element there.
  await run("press", "ArrowDown");
  await until(`!document.querySelector('#selection').hidden`, "arrow key selection");
  await run("press", "Escape");
  await until(`document.querySelector('#selectElement').getAttribute('aria-pressed') === 'false'`, "select mode off", 20);
  expect(await evaluate(`document.querySelector('#workspace').dataset.selecting`)).toBe("false");
}, 60_000);

// Holds the first chat history request until the test releases it.
const HOLD_CHAT = `if (window.top === window) {
  const original = window.fetch;
  let release;
  const held = new Promise((resolve) => (release = resolve));
  window.__releaseChat = () => release();
  window.fetch = (path, init) => String(path) === 'api/chat' ? held.then(() => original(path, init)) : original(path, init);
}`;

test.skipIf(!enabled)("a live reply that arrives before the chat history loads stays unread", async () => {
  scratch();
  await variants();
  const link = await channel();
  await start("", { env: link.env, init: HOLD_CHAT });
  await until(`document.querySelector('#liveState').dataset.state === 'on' && document.querySelector('#workspace').dataset.screen === 'editor'`, "live");
  await click("#chatToggle");
  link.reply({ text: "Early reply" });
  await until(`[...document.querySelectorAll('#chatLog .chat-text')].some(t => t.textContent === 'Early reply')`, "early reply in the log");
  await evaluate(`window.__releaseChat()`);
  await until(`document.querySelector('#chatStatus').textContent === 'Connected to Claude Code'`, "history loaded");
  await Bun.sleep(200);
  expect(await evaluate(`({ peek: !document.querySelector('#peek').hidden, text: document.querySelector('#peekText').textContent, dot: !document.querySelector('#consoleUnread').hidden })`))
    .toEqual({ peek: true, text: "Early reply", dot: true });
}, 60_000);
