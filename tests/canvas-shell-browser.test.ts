// The chat-first shell in a real browser: the collapsible chat and its console, the variants
// overview, compare, the phone tabs, and revision cards built from a real channel's replies.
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
async function click(selector: string) {
  await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
}

function draft(target: string, id: string, meta: object, versions: number[]) {
  const dir = join(root, ".design", "drafts", target, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "meta.json"), JSON.stringify(meta));
  for (const version of versions) writeFileSync(join(dir, `v${version}.html`), `<!doctype html><h1>${id} v${version}</h1>`);
}

/** alpha with three versions, change notes and a pending check on the latest; beta with one. */
async function variants() {
  draft("home", "a", {
    variant: "alpha",
    direction: "Map fills the screen.",
    status: "candidate",
    versions: {
      v1: { change: "First cut" },
      v2: { parent: { draft: "a", version: 1 }, change: "Trend under the map", check: { status: "passed", summary: "1440x900 light: no page errors" } },
      v3: { parent: { draft: "a", version: 2 }, change: "Health in the header", check: { status: "pending" } },
    },
  }, [1, 2, 3]);
  await Bun.sleep(1100);
  draft("home", "b", { variant: "beta", versions: { v1: { change: "Tabs" } } }, [1]);
}

async function start(query: string, env: Record<string, string | undefined> = process.env, viewport = ["1440", "900"]) {
  session = `canvas-shell-${process.pid}-${++starts}`;
  const canvas = Bun.spawn(["bun", CLI, "canvas", "--port", "0"], { cwd: root, stdout: "pipe", stderr: "pipe", env: { ...env, DESIGN_STUDIO_STATE_DIR: join(root, "state") } });
  children.push(canvas);
  const reader = canvas.stdout.getReader();
  let output = "";
  while (!/http:\/\/127\.0\.0\.1:\d+\/\S*/.test(output)) {
    const next = await reader.read();
    if (next.done) throw new Error(`canvas exited: ${await new Response(canvas.stderr).text()}`);
    output += new TextDecoder().decode(next.value);
  }
  await run("set", "viewport", viewport[0]!, viewport[1]!);
  await run("open", output.match(/http:\/\/127\.0\.0\.1:\d+\/\S*/)![0] + query);
}

function scratch() {
  root = mkdtempSync(join(tmpdir(), "canvas-shell-"));
  mkdirSync(join(root, ".design", "drafts"), { recursive: true });
}

test.skipIf(!enabled)("collapsing the chat moves the composer into the floating console and back, with the typed text", async () => {
  scratch();
  await variants();
  await start("&static=1");
  await until(`document.querySelector('#variantTitle')?.textContent === 'beta' && !!document.querySelector('#primaryBox iframe')`, "beta");
  await click(`#variantTabs button[data-variant="variant:alpha"]`);
  await until(`document.querySelector('#primaryLabel').textContent.includes('v3 · latest')`, "alpha v3");
  await evaluate(`(() => { const d = document.querySelector('#description'); d.value = 'Legend under the chart'; d.dispatchEvent(new Event('input')); d.focus(); })()`);

  await click("#chatToggle");
  const collapsed = await evaluate(`({
    column: !document.querySelector('#inspector').hidden,
    console: !document.querySelector('#consoleDock').hidden,
    inConsole: !!document.querySelector('#console #description'),
    text: document.querySelector('#description').value,
    focus: document.activeElement?.id,
    status: document.querySelector('#consoleStatus').textContent,
    expanded: document.querySelector('#chatToggle').getAttribute('aria-expanded'),
  })`);
  expect(collapsed).toEqual({ column: false, console: true, inConsole: true, text: "Legend under the chart", focus: "description", status: "v3 · Checks pending", expanded: "false" });

  await click("#consoleExpand");
  expect(await evaluate(`({ column: !document.querySelector('#inspector').hidden, console: !document.querySelector('#consoleDock').hidden, inColumn: !!document.querySelector('#inspector #description') })`))
    .toEqual({ column: true, console: false, inColumn: true });
}, 60_000);

test.skipIf(!enabled)("the revision strip and the overview show change notes and check state from meta.json", async () => {
  scratch();
  await variants();
  await start("&static=1");
  await until(`document.querySelector('#variantTitle')?.textContent === 'beta'`, "beta");
  await click(`#variantTabs button[data-variant="variant:alpha"]`);
  await until(`document.querySelectorAll('#revisionList .ws-revision').length === 3`, "alpha strip");
  expect(await evaluate(`[...document.querySelectorAll('#revisionList .ws-revision')].map(b => [b.dataset.version, b.querySelector('.ws-note')?.textContent ?? '', b.dataset.state ?? ''])`))
    .toEqual([["3", "Health in the header", "pending"], ["2", "Trend under the map", ""], ["1", "First cut", ""]]);

  await click("#boardButton");
  await until(`document.querySelector('#workspace').dataset.screen === 'board' && document.querySelectorAll('.ws-card').length === 2`, "overview");
  const alpha = await evaluate(`(() => { const c = document.querySelector('.ws-card[data-variant="variant:alpha"]'); return {
    current: c.dataset.current, latest: c.querySelector('.ws-card-latest').textContent, direction: c.querySelector('.ws-card-dir').textContent,
    change: c.querySelector('.ws-card-change').textContent, check: c.querySelector('.ws-card-check').textContent, meta: c.querySelector('.ws-card-meta').textContent }; })()`);
  expect(alpha).toEqual({ current: "true", latest: "v3 latest", direction: "Map fills the screen.", change: "v3 Health in the header", check: "v3 checks pending", meta: "1 view · 3 revisions" });
  expect(await evaluate(`document.querySelector('#boardButton').getAttribute('aria-expanded')`)).toBe("true");
  expect(await evaluate(`!!document.querySelector('#boardList .ws-card-new')`)).toBe(true);

  await click("#boardBack");
  await until(`document.querySelector('#workspace').dataset.screen === 'editor' && document.querySelector('#variantTitle').textContent === 'alpha'`, "back to alpha");
}, 60_000);

test.skipIf(!enabled)("compare picks A and B, swaps them and exits", async () => {
  scratch();
  await variants();
  await start("&static=1");
  await until(`document.querySelector('#variantTitle')?.textContent === 'beta'`, "beta");
  await click(`#variantTabs button[data-variant="variant:alpha"]`);
  await until(`document.querySelector('#primaryLabel').textContent.includes('v3 · latest')`, "alpha v3");
  await click("#compareToggle");
  await until(`!document.querySelector('#compareBar').hidden && !!document.querySelector('#compareBox iframe')`, "compare");
  const picks = `({ a: document.querySelector('#compareA').value, b: document.querySelector('#compareWith').value, capB: document.querySelector('#compareCap').textContent,
    tags: [...document.querySelectorAll('#revisionList .ab')].map(t => t.textContent + t.closest('.ws-revision').dataset.version) })`;
  expect(await evaluate(picks)).toEqual({ a: "3", b: "2", capB: "Balpha · v2parent of ATrend under the map", tags: ["A3", "B2"] });

  // Another variant can be B; swapping needs two revisions of the same view.
  await evaluate(`(() => { const s = document.querySelector('#compareWith'); s.value = 'home/b/v1'; s.dispatchEvent(new Event('change')); })()`);
  await until(`document.querySelector('#compareBox iframe')?.getAttribute('src').includes('/home/b/v1.html')`, "beta as B");
  expect(await evaluate(`document.querySelector('#compareSwap').disabled`)).toBe(true);

  await evaluate(`(() => { const s = document.querySelector('#compareWith'); s.value = '2'; s.dispatchEvent(new Event('change')); })()`);
  await click("#compareSwap");
  await until(`document.querySelector('#compareA').value === '2' && document.querySelector('#compareWith').value === '3'`, "swapped");
  await until(`document.querySelector('#primaryBox iframe:not(.staged)')?.getAttribute('src').includes('/home/a/v2.html')`, "v2 as A");

  await click("#compareExit");
  expect(await evaluate(`({ bar: document.querySelector('#compareBar').hidden, pane: document.querySelector('#comparePane').hidden, pressed: document.querySelector('#compareToggle').getAttribute('aria-pressed') })`))
    .toEqual({ bar: true, pane: true, pressed: "false" });
}, 60_000);

test.skipIf(!enabled)("a phone gets Chat and Preview tabs, the console docked on Preview and no sideways scroll", async () => {
  scratch();
  await variants();
  await start("&static=1", process.env, ["390", "844"]);
  await until(`document.querySelector('#workspace')?.dataset.screen === 'editor' && !!document.querySelector('#primaryBox iframe')`, "editor");
  const preview = await evaluate(`({
    tab: document.querySelector('#workspace').dataset.tab,
    column: getComputedStyle(document.querySelector('#chatColumn')).display,
    console: !document.querySelector('#consoleDock').hidden && document.querySelector('#consoleDock').getBoundingClientRect().bottom <= innerHeight,
    tabs: getComputedStyle(document.querySelector('.ws-tabs')).display,
    scroll: document.documentElement.scrollWidth,
  })`);
  expect(preview).toEqual({ tab: "preview", column: "none", console: true, tabs: "flex", scroll: 390 });

  await click("#tabChat");
  const chat = await evaluate(`({
    selected: document.querySelector('#tabChat').getAttribute('aria-selected'),
    surface: getComputedStyle(document.querySelector('#workspaceSurface')).display,
    composer: !!document.querySelector('#inspector #description'),
    width: Math.round(document.querySelector('#chatColumn').getBoundingClientRect().width),
    scroll: document.documentElement.scrollWidth,
  })`);
  expect(chat).toEqual({ selected: "true", surface: "none", composer: true, width: 390, scroll: 390 });
}, 60_000);

test.skipIf(!enabled)("an agent reply about a revision becomes a card, and peeks over the console while the chat is collapsed", async () => {
  scratch();
  await variants();
  const registry = join(root, "channels");
  const env = { ...process.env, DESIGN_STUDIO_CHANNELS_DIR: registry, CLAUDE_PROJECT_DIR: root };
  const channel = Bun.spawn(["bun", CLI, "channel"], { cwd: root, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  children.push(channel);
  let id = 1;
  const rpc = (method: string, params: object) => {
    channel.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: id++, method, params })}\n`);
    channel.stdin.flush();
  };
  rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
  // The canvas finds the channel through the registry, so the channel must be listed first.
  for (let i = 0; i < 80 && !(existsSync(registry) && readdirSync(registry).length); i++) await Bun.sleep(100);
  await start("", env);
  await until(`document.querySelector('#chatStatus').textContent === 'Connected to Claude Code' && document.querySelector('#liveState').dataset.state === 'on'`, "connected and live");
  await click(`#variantTabs button[data-variant="variant:alpha"]`);
  await until(`document.querySelector('#primaryLabel').textContent.includes('v3 · latest')`, "alpha v3");
  await click("#chatToggle");

  rpc("tools/call", { name: "canvas_reply", arguments: { text: "Wrote .design/drafts/home/a/v3.html, checks pending.", target: "home", draft: "a", version: 3 } });
  await until(`!document.querySelector('#peek').hidden`, "peek");
  const peek = await evaluate(`({ text: document.querySelector('#peekText').textContent, show: document.querySelector('#peekShow').textContent,
    dot: !document.querySelector('#consoleUnread').hidden, label: document.querySelector('#consoleExpand').getAttribute('aria-label') })`);
  expect(peek).toEqual({ text: "Wrote .design/drafts/home/a/v3.html, checks pending.", show: "Show v3", dot: true, label: "Open the chat column, 1 unread reply" });

  await click("#peekOpen");
  const card = await evaluate(`(() => { const c = document.querySelector('#chatLog .chat-revision'); return c && {
    num: c.querySelector('.rev-num').textContent, check: c.querySelector('.rev-check').textContent, change: c.querySelector('.rev-change').textContent,
    detail: c.querySelector('.chat-text').textContent, unread: c.dataset.unread, peek: document.querySelector('#peek').hidden, dot: document.querySelector('#consoleUnread').hidden }; })()`);
  expect(card).toEqual({ num: "v3", check: "Checks pending", change: "Health in the header", detail: "Wrote .design/drafts/home/a/v3.html, checks pending.", unread: "false", peek: true, dot: true });

  // The check result lands in meta.json; the card follows the data, not the text.
  draft("home", "a", {
    variant: "alpha",
    versions: { v1: {}, v2: { parent: { draft: "a", version: 1 } }, v3: { parent: { draft: "a", version: 2 }, change: "Health in the header", check: { status: "passed", summary: "390x844 dark: no page errors" } } },
  }, [1, 2, 3]);
  await until(`document.querySelector('#chatLog .chat-revision .rev-check')?.textContent === 'Checked'`, "checked card");
}, 60_000);
