import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const canvas = join(import.meta.dir, "..", "bin", "design-studio");
const browser = Bun.which("agent-browser");
const chrome = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", Bun.which("google-chrome"), Bun.which("chromium")].find((p) => p && existsSync(p));
// A new session per start(), as in the composer test: a reused name can leave eval on a stale page.
let starts = 0;
let session = `canvas-workspace-${process.pid}-${starts}`;
let launch: string[] = [];
let root = "";
let stateDir = "";
let server: ReturnType<typeof Bun.spawn> | undefined;
let base = "";

afterEach(async () => {
  if (browser) Bun.spawnSync([browser, "--session", session, "close"], { stdout: "ignore", stderr: "ignore" });
  if (server) {
    server.kill();
    await server.exited;
    server = undefined;
  }
  if (root) rmSync(root, { recursive: true, force: true });
  if (stateDir) rmSync(stateDir, { recursive: true, force: true });
  root = stateDir = "";
});

async function run(...args: string[]) {
  const flags = launch;
  launch = [];
  const proc = Bun.spawn([browser!, "--session", session, ...flags, ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code) throw new Error(`agent-browser ${args[0]}: ${err} ${out}`);
  return out.trim();
}
async function evaluate(expression: string) {
  return JSON.parse(await run("eval", "--json", expression)).data.result;
}
async function until(expression: string, label: string, tries = 80) {
  for (let i = 0; i < tries; i++) {
    // The page may be navigating; that reading is retried, not trusted.
    if (await evaluate(expression).catch(() => false)) return;
    await Bun.sleep(100);
  }
  throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(await evaluate(STATE))}`);
}
function at(query: string) {
  const url = new URL(base);
  for (const [name, value] of new URLSearchParams(query)) url.searchParams.set(name, value);
  return url.href;
}
async function click(selector: string) {
  await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
}
/** A real pointer click: unlike `click`, the driver refuses a hidden or covered control. */
async function press(selector: string) {
  await run("click", selector);
}
/** Picks "Edit this variant" in the intent picker, which cancels any other action. */
async function cancelIntent() {
  await evaluate(`(() => { const p = document.querySelector('#intentPicker'); p.value = 'edit'; p.dispatchEvent(new Event('change')); })()`);
}

function draft(target: string, id: string, meta: object, versions: number[]) {
  const dir = join(root, ".design", "drafts", target, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "meta.json"), JSON.stringify(meta));
  for (const version of versions) writeFileSync(join(dir, `v${version}.html`), `<!doctype html><h1>${target} ${id} v${version}</h1>`);
}

async function start(setup: () => Promise<void> | void, query = "", gate = false) {
  session = `canvas-workspace-${process.pid}-${++starts}`;
  root = mkdtempSync(join(tmpdir(), "canvas-workspace-"));
  mkdirSync(join(root, ".design", "drafts"), { recursive: true });
  if (gate) {
    writeFileSync(join(root, "gate.js"), GATE);
    launch = ["--init-script", join(root, "gate.js")];
  }
  await setup();
  stateDir = mkdtempSync(join(tmpdir(), "canvas-workspace-state-"));
  server = Bun.spawn(["bun", canvas, "canvas", "--port", "0"], {
    cwd: root, stdout: "pipe", stderr: "pipe", env: { ...process.env, DESIGN_STUDIO_STATE_DIR: stateDir },
  });
  const reader = server.stdout.getReader();
  let output = "";
  while (!/http:\/\/127\.0\.0\.1:\d+\//.test(output)) {
    const next = await reader.read();
    if (next.done) throw new Error(`canvas exited: ${await new Response(server.stderr).text()}`);
    output += new TextDecoder().decode(next.value);
  }
  // The full URL carries ?key=, which saving done state requires.
  base = output.match(/http:\/\/127\.0\.0\.1:\d+\/\S*/)![0];
  await run("set", "viewport", "1400", "900");
  await run("open", at(query));
}

const STATE = `(() => ({
  screen: document.querySelector('#workspace')?.dataset.screen,
  title: document.querySelector('#variantTitle')?.textContent,
  label: document.querySelector('#primaryLabel')?.textContent,
  done: document.querySelector('#doneToggle')?.textContent,
  chat: !document.querySelector('#inspector')?.hidden,
  intent: document.querySelector('#intentPicker')?.value === 'edit' ? '' : document.querySelector('#intentPicker')?.selectedOptions[0]?.textContent,
  description: document.querySelector('#description')?.value,
  change: document.querySelector('#viewChange')?.hidden ? '' : document.querySelector('#viewChange')?.textContent,
  error: document.querySelector('#workspaceError')?.hidden ? '' : document.querySelector('#workspaceError')?.textContent,
  focus: document.activeElement?.id,
}))()`;

async function twoVariants() {
  draft("home", "a", { variant: "alpha", versions: { v1: {}, v2: { parent: { draft: "a", version: 1 } }, v3: { parent: { draft: "a", version: 2 } } } }, [1, 2, 3]);
  draft("settings", "a", { variant: "alpha", versions: { v1: {} } }, [1]);
  // createdAt comes from the files, so beta must be written measurably later.
  await Bun.sleep(1100);
  draft("home", "b", { variant: "beta", variantParent: "alpha", versions: { v1: {} } }, [1]);
}

/** Real boxes: hidden parts take no space and the editor preview is inside the viewport. */
const LAYOUT = `(() => {
  const box = (s) => document.querySelector(s)?.getBoundingClientRect();
  const preview = box('#primaryBox');
  return {
    layout: box('.layout').height,
    top: box('#workspace').top < innerHeight / 2,
    preview: preview.width > 100 && preview.height > 100 && preview.top < innerHeight && preview.left >= 0 && preview.right <= innerWidth + 1,
    compare: box('#comparePane').height,
    restore: box('#restoreRevision').height,
  };
})()`;

const enabled = !!browser && !!chrome;

test.skipIf(!enabled)("opens the newest unfinished variant; Done and Resume keep the screen and drive the next entry", async () => {
  await start(twoVariants, "?static=1");
  await until(`document.querySelector('#workspace')?.dataset.screen === 'editor' && !!document.querySelector('#primaryBox iframe')`, "editor");
  // The chat column is open by default; collapsing it is the user's choice.
  expect(await evaluate(STATE)).toMatchObject({ screen: "editor", title: "beta", chat: true, error: "" });
  expect(await evaluate(`!!document.querySelector('.layout')?.hidden`)).toBe(true);
  // The editor is on screen, not pushed below a hidden-but-rendered graph.
  expect(await evaluate(LAYOUT)).toEqual({ layout: 0, top: true, preview: true, compare: 0, restore: 0 });
  expect(await evaluate(`document.title`)).toBe("Design Studio");

  await click("#doneToggle");
  await until(`document.querySelector('#doneToggle').textContent === 'Resume'`, "done saved");
  expect((await evaluate(STATE)).screen).toBe("editor");

  await click("#boardButton");
  const board = await evaluate(`[...document.querySelectorAll('.ws-card')].map(c => ({ key: c.dataset.variant, done: c.dataset.done }))`);
  expect(board).toEqual([{ key: "variant:alpha", done: "false" }, { key: "variant:beta", done: "true" }]);

  // Entry prefers unfinished work, so the reload opens alpha.
  await run("open", at("?static=1"));
  await until(`document.querySelector('#variantTitle')?.textContent === 'alpha'`, "alpha on entry");
  await click("#doneToggle");
  await until(`document.querySelector('#doneToggle').textContent === 'Resume'`, "alpha done");
  await run("open", at("?static=1"));
  await until(`document.querySelector('#workspace')?.dataset.screen === 'board'`, "board when everything is done");

  // Resuming from the board does not leave it.
  await click(`.ws-card[data-variant="variant:beta"] .ws-card-done`);
  await until(`document.querySelector('.ws-card[data-variant="variant:beta"]')?.dataset.done === 'false'`, "beta resumed");
  expect((await evaluate(STATE)).screen).toBe("board");
}, 60_000);

test.skipIf(!enabled)("revision history: inspect, compare and restore as the next revision; fork asks for a direction", async () => {
  await start(twoVariants, "?static=1");
  await until(`document.querySelector('#variantTitle')?.textContent === 'beta'`, "beta");
  await click(`.ws-card-title, #boardButton`);
  await until(`document.querySelector('#workspace')?.dataset.screen === 'board'`, "board");
  await click(`.ws-card[data-variant="variant:alpha"] .ws-card-title`);
  await until(`document.querySelector('#primaryLabel')?.textContent.includes('v3 · latest')`, "alpha latest");
  expect(await evaluate(`[...document.querySelectorAll('#viewTabs a')].map(a => a.textContent)`)).toEqual(["home", "settings"]);
  expect(await evaluate(`[...document.querySelectorAll('#revisionList .ws-revision .ws-rev-num')].map(b => b.textContent)`)).toEqual(["v3", "v2", "v1"]);

  await click(`#revisionList .ws-revision[data-version="1"]`);
  await until(`document.querySelector('#primaryLabel')?.textContent.endsWith('v1')`, "v1 shown");
  expect(await evaluate(`!document.querySelector('#restoreRevision').hidden && !document.querySelector('#backToLatest').hidden`)).toBe(true);

  await click("#compareToggle");
  await until(`!document.querySelector('#comparePane').hidden && !!document.querySelector('#compareBox iframe')`, "compare pane");
  expect(await evaluate(`document.querySelector('#compareWith').value`)).toBe("3");
  expect(await evaluate(`document.querySelector('#compareBox iframe').getAttribute('src')`)).toContain("/home/a/v3.html");
  expect(await evaluate(`document.querySelector('#primaryBox iframe:not(.staged)').getAttribute('src')`)).toContain("/home/a/v1.html");

  await click("#restoreRevision");
  const restoring = await evaluate(STATE);
  expect(restoring).toMatchObject({ chat: true, intent: "Restore v1", description: "Restore v1 as the next revision.", focus: "description" });
  expect(await evaluate(`document.querySelector('#request').value`)).toContain("content of v1");
  expect(await evaluate(`document.querySelector('#request').value`)).toStartWith("Canvas preview: 1440x900, light\nPlease restore design draft home/a:");

  // Moving to another revision drops a restore that named the old one.
  await click("#backToLatest");
  await until(`document.querySelector('#intentPicker').value === 'edit'`, "restore intent cleared");

  await click("#forkVariant");
  expect((await evaluate(STATE)).intent).toBe("Fork from v3");
  await cancelIntent();
  expect((await evaluate(STATE)).intent).toBe("");

  // The chat toggle collapses the column; the console's expand button, the one on screen, reopens it.
  await press("#chatToggle");
  expect((await evaluate(STATE)).chat).toBe(false);
  await press("#consoleExpand");
  expect((await evaluate(STATE)).chat).toBe(true);
}, 60_000);

test.skipIf(!enabled)("a phone-width editor shows its preview, and the Chat tab shows the chat on screen", async () => {
  await start(twoVariants, "?static=1");
  await run("set", "viewport", "390", "844");
  await until(`document.querySelector('#workspace')?.dataset.screen === 'editor' && !!document.querySelector('#primaryBox iframe')`, "editor");
  expect(await evaluate(LAYOUT)).toEqual({ layout: 0, top: true, preview: true, compare: 0, restore: 0 });
  expect(await evaluate(`document.documentElement.scrollWidth <= innerWidth`)).toBe(true);
  await click("#tabChat");
  const chat = await evaluate(`(() => { const r = document.querySelector('#inspector').getBoundingClientRect(); return { width: r.width, height: r.height, left: r.left, right: r.right }; })()`);
  expect(chat.width).toBeGreaterThan(200);
  expect(chat.height).toBeGreaterThan(50);
  expect(chat.left).toBeGreaterThanOrEqual(0);
  expect(chat.right).toBeLessThanOrEqual(391);
}, 60_000);

test.skipIf(!enabled)("an empty project offers the first variant through the project chat", async () => {
  await start(() => {}, "?static=1");
  await until(`document.querySelector('#workspace')?.dataset.screen === 'empty'`, "empty screen");
  await click("#firstVariant");
  const state = await evaluate(STATE);
  expect(state).toMatchObject({ chat: true, intent: "First variant", focus: "description" });
  await evaluate(`(() => { const d = document.querySelector('#description'); d.value = 'Calm and minimal'; d.dispatchEvent(new Event('input')); })()`);
  const request = await evaluate(`document.querySelector('#request').value`);
  expect(request).toContain("the first variant");
  expect(request).toContain("Calm and minimal");
  expect(request).toStartWith("Canvas preview: 1440x900, light\nPlease create the first variant");
}, 60_000);

test.skipIf(!enabled)("live updates: a new revision replaces the preview in place; elsewhere it is offered, not jumped to", async () => {
  await start(twoVariants);
  await until(`document.querySelector('#variantTitle')?.textContent === 'beta' && !!document.querySelector('#primaryBox iframe')`, "beta");
  // The chat column is open by default.
  await evaluate(`document.querySelector('#description').focus()`);

  draft("home", "b", { variant: "beta", variantParent: "alpha", versions: { v1: {}, v2: { parent: { draft: "b", version: 1 } } } }, [1, 2]);
  await until(`document.querySelector('#primaryLabel')?.textContent.includes('v2 · latest')`, "beta v2");
  await until(`document.querySelectorAll('#primaryBox iframe').length === 1`, "staged frame committed");
  expect(await evaluate(`document.querySelector('#primaryBox iframe').getAttribute('src')`)).toContain("/home/b/v2.html");

  draft("home", "a", { variant: "alpha", versions: { v1: {}, v2: { parent: { draft: "a", version: 1 } }, v3: { parent: { draft: "a", version: 2 } }, v4: { parent: { draft: "a", version: 3 } } } }, [1, 2, 3, 4]);
  await until(`!document.querySelector('#viewChange').hidden`, "view change offer");
  const state = await evaluate(STATE);
  expect(state).toMatchObject({ screen: "editor", title: "beta", focus: "description" });
  expect(state.change).toContain("alpha");

  await click("#viewChange");
  await until(`document.querySelector('#primaryLabel')?.textContent.includes('v4 · latest')`, "alpha v4 after the user asked");
}, 60_000);

test.skipIf(!enabled)("?view=history keeps the lineage graph and links back to the workspace", async () => {
  await start(twoVariants, "?view=history&static=1");
  await until(`document.querySelectorAll('[data-node]').length === 5`, "graph cards");
  expect(await evaluate(`document.querySelector('#workspace').hidden`)).toBe(true);
  const back = new URL(await evaluate(`document.querySelector('#workspaceLink').href`));
  expect(back.searchParams.get("view")).toBeNull();
  expect(back.searchParams.has("static")).toBe(true);
  expect(await evaluate(`[...document.querySelectorAll('.topline')].map(t => t.textContent).join(' ')`)).not.toContain("Proposal graph");
}, 60_000);

const SCREENS = `(() => { window.__screens = []; const w = document.querySelector('#workspace'); window.__screens.push(w.dataset.screen); new MutationObserver(() => window.__screens.push(w.dataset.screen)).observe(w, { attributes: true, attributeFilter: ['data-screen'] }); })()`;
const REQUEST = `document.querySelector('#request').value`;
function marker(target: string, id: string, version: number) {
  const dir = join(root, ".design", ".live", "writing");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${target}~${id}~v${version}`), "");
}

test.skipIf(!enabled)("a staged preview binds the chat only once it is on show, and a failed one never takes over", async () => {
  await start(() => {
    draft("home", "s", { variant: "solo", versions: { v1: {}, v2: { parent: { draft: "s", version: 1 } } } }, [1, 2]);
    // Navigates away before the bridge can report ready: this revision never handshakes.
    writeFileSync(join(root, ".design", "drafts", "home", "s", "v2.html"), `<!doctype html><script>location.replace("about:blank")</script><h1>bad</h1>`);
  }, "?static=1");
  await until(`document.querySelector('#variantTitle')?.textContent === 'solo' && !!document.querySelector('#primaryBox iframe')`, "solo");
  // The chat column is open by default.
  await evaluate(`(() => { const d = document.querySelector('#description'); d.value = 'Tighter'; d.dispatchEvent(new Event('input')); })()`);

  await click(`#revisionList .ws-revision[data-version="1"]`);
  await until(`${REQUEST}.includes('home/s (v1)') && document.querySelectorAll('#primaryBox iframe').length === 1`, "v1 committed and bound");

  await click(`#revisionList .ws-revision[data-version="2"]`);
  // v2 is only staged: the picture and the request both stay on v1.
  expect(await evaluate(`document.querySelector('#primaryLabel').textContent`)).toContain("Loading v2");
  expect(await evaluate(REQUEST)).toContain("home/s (v1)");
  // Two visible attempts of 5 s each, plus margin.
  await until(`document.querySelector('#primaryLabel').textContent.includes('v2 failed to load')`, "failure reported", 130);
  expect(await evaluate(REQUEST)).toContain("home/s (v1)");
  expect(await evaluate(REQUEST)).not.toContain("(v2)");
  expect(await evaluate(`[...document.querySelectorAll('#primaryBox iframe')].map(f => f.getAttribute('src').split('?')[0])`)).toEqual(["./d/home/s/v1.html"]);
}, 60_000);

test.skipIf(!enabled)("entry during the agent's first write waits for the named variant instead of opening a placeholder", async () => {
  await start(() => marker("home", "n", 1));
  await until(`document.querySelector('#workspace')?.dataset.screen === 'empty'`, "empty while only a placeholder exists");
  await evaluate(SCREENS);
  await Bun.sleep(800);
  expect((await evaluate(STATE)).screen).toBe("empty");
  draft("home", "n", { variant: "north", versions: { v1: {} } }, [1]);
  await until(`document.querySelector('#variantTitle')?.textContent === 'north' && document.querySelector('#primaryLabel').textContent.includes('v1')`, "named variant opened");
  expect(await evaluate(`window.__screens`)).not.toContain("board");
}, 60_000);

test.skipIf(!enabled)("activity after load on the empty screen opens only the finished named variant, never via the board", async () => {
  await start(() => {});
  await until(`document.querySelector('#workspace')?.dataset.screen === 'empty'`, "empty");
  await evaluate(SCREENS);
  marker("home", "n", 1);
  await Bun.sleep(1200);
  expect((await evaluate(STATE)).screen).toBe("empty");
  draft("home", "n", { variant: "north", versions: { v1: {} } }, [1]);
  await until(`document.querySelector('#variantTitle')?.textContent === 'north' && document.querySelector('#primaryLabel').textContent.includes('v1')`, "named variant opened");
  expect(await evaluate(`window.__screens`)).not.toContain("board");
}, 60_000);

/** Counts real loads of every board thumbnail; a reload of a connected preview shows up here. */
const COUNT_BOARD_LOADS = `(() => { window.__loads = 0; for (const f of document.querySelectorAll('#boardList iframe')) f.addEventListener('load', () => window.__loads++); return document.querySelectorAll('#boardList iframe').length; })()`;
const BOARD_READY = `[...document.querySelectorAll('#boardList iframe')].length === 2 && [...document.querySelectorAll('#boardList iframe')].every(f => f.dataset.nonce && f.dataset.ready === f.dataset.nonce)`;

test.skipIf(!enabled)("board updates keep unchanged thumbnails loaded and the focused control focused", async () => {
  await start(twoVariants);
  await until(`document.querySelector('#variantTitle')?.textContent === 'beta' && !!document.querySelector('#primaryBox iframe')`, "beta");
  await click("#boardButton");
  await until(BOARD_READY, "thumbnails ready");
  expect(await evaluate(COUNT_BOARD_LOADS)).toBe(2);
  await evaluate(`(() => { window.__frames = [...document.querySelectorAll('#boardList iframe')]; const t = document.querySelector('.ws-card[data-variant="variant:alpha"] .ws-card-done'); t.focus(); t.click(); })()`);
  await until(`document.querySelector('.ws-card[data-variant="variant:alpha"]')?.dataset.done === 'true'`, "alpha done");
  // Activity on a revision that is not shown yet: a badge, not a new picture.
  marker("home", "a", 4);
  await until(`!!document.querySelector('.ws-card[data-variant="variant:alpha"] .ws-badge:not(.ws-done)')`, "writing badge");
  await Bun.sleep(500);
  expect(await evaluate(`({
    loads: window.__loads,
    same: [...document.querySelectorAll('#boardList iframe')].every((f, i) => f === window.__frames[i] && f.isConnected),
    focus: document.activeElement === document.querySelector('.ws-card[data-variant="variant:alpha"] .ws-card-done'),
  })`)).toEqual({ loads: 0, same: true, focus: true });
}, 60_000);

const SCOPE = `(() => ({
  label: document.querySelector('#primaryLabel').textContent,
  frames: [...document.querySelectorAll('#primaryBox iframe:not(.staged)')].map(f => f.getAttribute('src').split('?')[0]),
  restore: !document.querySelector('#restoreRevision').hidden,
  select: !document.querySelector('#selectElement').disabled,
  fork: !document.querySelector('#forkVariant').disabled,
  request: document.querySelector('#request').value,
}))()`;

test.skipIf(!enabled)("a different view that fails to load never leaves the old view's preview in scope; a same-view failure keeps it", async () => {
  await start(() => {
    draft("home", "a", { variant: "alpha", versions: { v1: {}, v2: { parent: { draft: "a", version: 1 } } } }, [1, 2]);
    draft("settings", "a", { variant: "alpha", versions: { v1: {} } }, [1]);
    writeFileSync(join(root, ".design", "drafts", "settings", "a", "v1.html"), `<!doctype html><script>location.replace("about:blank")</script><h1>bad</h1>`);
  }, "?static=1");
  await until(`document.querySelector('#variantTitle')?.textContent === 'alpha' && !!document.querySelector('#primaryBox iframe')`, "alpha");
  // The chat column is open by default.
  await until(`${REQUEST}.includes('home/a (v2)')`, "chat bound to home");

  await click(`#viewTabs a[data-view="settings/a"]`);
  // While settings loads, home may stay on screen but is not what actions or the chat are about.
  const loading = await evaluate(SCOPE);
  expect({ restore: loading.restore, select: loading.select, fork: loading.fork }).toEqual({ restore: false, select: false, fork: false });
  expect(loading.request).not.toContain("home/a");
  expect(loading.label).toContain("Loading settings v1");
  await until(`document.querySelector('#primaryLabel').textContent.includes('settings v1 failed to load')`, "failure reported", 130);
  const failed = await evaluate(SCOPE);
  expect(failed.frames).toEqual([]);
  expect({ restore: failed.restore, select: failed.select, fork: failed.fork }).toEqual({ restore: false, select: false, fork: false });
  expect(failed.request).not.toContain("home/a");

  // A same-view failure is the existing contract: the last good revision stays and stays bound.
  await click(`#viewTabs a[data-view="home/a"]`);
  await until(`${REQUEST}.includes('home/a (v2)') && document.querySelectorAll('#primaryBox iframe').length === 1`, "home again");
  expect((await evaluate(SCOPE)).select).toBe(true);
}, 60_000);

function sharedTarget() {
  draft("home", "a", { variant: "alpha", versions: { v1: {} } }, [1]);
  draft("home", "c", { variant: "alpha", versions: { v1: {} } }, [1]);
  draft("settings", "a", { variant: "alpha", versions: { v1: {} } }, [1]);
}

test.skipIf(!enabled)("tabs of drafts sharing a target are told apart", async () => {
  await start(sharedTarget, "?static=1");
  await until(`document.querySelector('#variantTitle')?.textContent === 'alpha' && document.querySelectorAll('#viewTabs a').length === 3`, "alpha");
  expect(await evaluate(`[...document.querySelectorAll('#viewTabs a')].map(a => a.textContent)`)).toEqual(["home (a)", "home (c)", "settings"]);
}, 60_000);

test.skipIf(!enabled)("a background offer clears only when its view is shown, not when the variant opens", async () => {
  await start(sharedTarget);
  await until(`document.querySelector('#variantTitle')?.textContent === 'alpha' && !!document.querySelector('#primaryBox iframe')`, "alpha");

  draft("settings", "a", { variant: "alpha", versions: { v1: {}, v2: { parent: { draft: "a", version: 1 } } } }, [1, 2]);
  await until(`!document.querySelector('#viewChange').hidden`, "offer for the settings view");
  expect((await evaluate(STATE)).change).toContain("settings v2");

  // Another view of the same variant is not the change.
  await click(`#viewTabs a[data-view="home/c"]`);
  await Bun.sleep(300);
  expect((await evaluate(STATE)).change).toContain("settings v2");

  // Reaching the view by its tab, not the button, settles the offer.
  await click(`#viewTabs a[data-view="settings/a"]`);
  await until(`document.querySelector('#primaryLabel').textContent.includes('v2 · latest')`, "settings v2 shown");
  await until(`document.querySelector('#viewChange').hidden`, "offer dismissed");
}, 60_000);

/**
 * Holds every ready message from a staged editor frame at the parent, simulates page visibility,
 * and captures only the 5000 ms staged deadline so the test fires it, live or already cleared.
 * Ready messages are counted per nonce before holding, to catch a duplicate signal.
 */
// Registered before the app's own message listener, so a test can hold a message the app has not seen.
const GATE = `if (window.top === window) window.addEventListener('message', (e) => { if (window.__gate?.(e)) e.stopImmediatePropagation(); }, true);`;

const STAGE_HARNESS = `(() => {
  window.__held = []; window.__timers = []; window.__readies = {}; window.__added = [];
  let hidden = false, releasing = false;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => hidden ? 'hidden' : 'visible' });
  window.__setHidden = (on) => { hidden = on; document.dispatchEvent(new Event('visibilitychange')); };
  const realSet = window.setTimeout, realClear = window.clearTimeout;
  window.setTimeout = (fn, ms, ...rest) => ms === 5000 ? -__timers.push({ fn, live: true }) : realSet(fn, ms, ...rest);
  window.clearTimeout = (id) => { if (typeof id === 'number' && id < 0) { if (__timers[-id - 1]) __timers[-id - 1].live = false; } else realClear(id); };
  window.__fire = (index) => __timers[index].fn();
  window.__gate = (event) => {
    if (releasing || event.data?.type !== 'design-studio:ready') return false;
    __readies[event.data.nonce] = (__readies[event.data.nonce] ?? 0) + 1;
    const staged = [...document.querySelectorAll('#primaryBox iframe.staged')].find((f) => f.contentWindow === event.source);
    if (!staged) return false;
    __held.push({ data: event.data, source: event.source, ports: [...event.ports], nonce: staged.dataset.nonce });
    return true;
  };
  window.__release = (index, nonce) => {
    const held = __held[index];
    releasing = true;
    try { window.dispatchEvent(new MessageEvent('message', { data: nonce ? { ...held.data, nonce } : held.data, source: held.source, origin: 'null', ports: held.ports })); }
    finally { releasing = false; }
  };
  new MutationObserver((records) => { for (const r of records) for (const n of r.addedNodes) if (n instanceof HTMLIFrameElement) { __added.push(n.getAttribute('src').split('?')[0]); n.__loads = 0; n.addEventListener('load', () => n.__loads++); } })
    .observe(document.querySelector('#primaryBox'), { childList: true });
})()`;
const STAGED = `(() => {
  const f = document.querySelector('#primaryBox iframe.staged');
  return {
    nonce: f?.dataset.nonce,
    src: f?.getAttribute('src').split('?')[0],
    timer: __timers.length - 1,
    held: __held.length,
    label: document.querySelector('#primaryLabel').textContent,
    request: document.querySelector('#request').value,
    frames: [...document.querySelectorAll('#primaryBox iframe:not(.staged)')].map((x) => x.getAttribute('src').split('?')[0]),
  };
})()`;

test.skipIf(!enabled)("a staged replacement waits while hidden, retries once in a new frame and ignores late callbacks", async () => {
  await start(() => {
    draft("home", "s", { variant: "solo", versions: { v1: {}, v2: { parent: { draft: "s", version: 1 } } } }, [1, 2]);
    draft("settings", "s", { variant: "solo", versions: { v1: {} } }, [1]);
  }, "", true);
  await until(`document.querySelector('#primaryLabel')?.textContent.includes('v2 · latest') && document.querySelectorAll('#primaryBox iframe').length === 1`, "solo v2");
  // The chat column is open by default.
  await evaluate(STAGE_HARNESS);
  const pick = async (version: number) => {
    const held = (await evaluate(STAGED)).held;
    await click(`#revisionList .ws-revision[data-version="${version}"]`);
    await until(`__held.length === ${held + 1}`, `v${version} ready held`);
    return evaluate(STAGED);
  };
  const v1 = await pick(1);
  await evaluate(`__release(${v1.held - 1})`);
  await until(`${REQUEST}.includes('home/s (v1)') && document.querySelectorAll('#primaryBox iframe').length === 1`, "v1 committed");

  // Ready while hidden, and a deadline that expires while hidden: neither swaps nor fails.
  const v2 = await pick(2);
  await evaluate(`__setHidden(true)`);
  await evaluate(`__release(${v2.held - 1})`);
  await evaluate(`__fire(${v2.timer})`);
  const hidden = await evaluate(STAGED);
  expect(hidden.request).toContain("home/s (v1)");
  expect(hidden.nonce).toBe(v2.nonce);
  expect(hidden.label).not.toContain("failed");
  await evaluate(`__setHidden(false)`);
  await until(`${REQUEST}.includes('home/s (v2)')`, "v2 shown on return");
  const resumed = await evaluate(STAGED);
  expect(resumed.request).toContain("home/s (v2)");
  expect(resumed.frames).toEqual(["./d/home/s/v2.html"]);

  // First visible timeout: the same revision again, in a different frame.
  await pick(1).then((back) => evaluate(`__release(${back.held - 1})`));
  await until(`${REQUEST}.includes('home/s (v1)') && document.querySelectorAll('#primaryBox iframe').length === 1`, "v1 again");
  await evaluate(`__added.length = 0`);
  const first = await pick(2);
  await evaluate(`__fire(${first.timer})`);
  const retry = await evaluate(STAGED);
  expect(retry.src).toBe("./d/home/s/v2.html");
  expect(retry.nonce).toBeDefined();
  expect(retry.nonce).not.toBe(first.nonce);
  await until(`__held.length === ${first.held + 1}`, "retry ready held");
  // Late callbacks from the first attempt and a wrong nonce from the retry change nothing.
  await evaluate(`__release(${first.held - 1})`);
  await evaluate(`__fire(${first.timer})`);
  await evaluate(`__release(${first.held}, 'not-the-nonce')`);
  const late = await evaluate(STAGED);
  expect({ nonce: late.nonce, request: late.request.includes("home/s (v1)"), failed: late.label.includes("failed") }).toEqual({ nonce: retry.nonce, request: true, failed: false });
  // A hidden expiry does not spend the retry; the fresh deadline after return does.
  const retryTimer = late.timer;
  await evaluate(`__setHidden(true)`);
  expect(await evaluate(`__timers[${retryTimer}].live`)).toBe(false);
  await evaluate(`__fire(${retryTimer})`);
  await evaluate(`__setHidden(false)`);
  const returned = await evaluate(STAGED);
  expect(returned.nonce).toBe(retry.nonce);
  expect(returned.timer).toBeGreaterThan(retryTimer);
  // The pre-hide timer, fired late against the same staged frame, is not the fresh deadline.
  await evaluate(`__fire(${retryTimer})`);
  const stale = await evaluate(STAGED);
  expect({ nonce: stale.nonce, request: stale.request, label: stale.label, frames: stale.frames }).toEqual({ nonce: returned.nonce, request: returned.request, label: returned.label, frames: returned.frames });
  expect(stale.label).not.toContain("failed");
  expect(stale.request).toContain("home/s (v1)");
  await evaluate(`__fire(${returned.timer})`);
  const permanent = { ...(await evaluate(STAGED)), attempts: (await evaluate(`__added`)).filter((src: string) => src.endsWith("/v2.html")).length };
  expect(permanent.attempts).toBe(2);
  expect(permanent.label).toContain("v2 failed to load");
  expect(permanent.nonce).toBeUndefined();
  expect(permanent.frames).toEqual(["./d/home/s/v1.html"]);
  expect(permanent.request).toContain("home/s (v1)");
  // Routine renders do not reload a failed revision.
  await click("#compareToggle");
  await click("#compareToggle");
  expect((await evaluate(STAGED)).nonce).toBeUndefined();

  // An explicit revisit tries again; it fails again, then a changed file starts afresh.
  await click(`#revisionList .ws-revision[data-version="1"]`);
  const revisit = await pick(2);
  expect(revisit.nonce).toBeDefined();
  await evaluate(`__fire(${revisit.timer})`);
  await evaluate(`__fire((${STAGED}).timer)`);
  expect((await evaluate(STAGED)).label).toContain("v2 failed to load");
  const failedHeld = (await evaluate(STAGED)).held;
  writeFileSync(join(root, ".design", "drafts", "home", "s", "v2.html"), `<!doctype html><h1>home s v2 rewritten</h1>`);
  await until(`!!document.querySelector('#primaryBox iframe.staged') && __held.length === ${failedHeld + 1}`, "changed file staged");
  await evaluate(`__release(${failedHeld})`);
  await until(`${REQUEST}.includes('home/s (v2)') && document.querySelectorAll('#primaryBox iframe').length === 1`, "rewritten v2 shown");

  // Moving to another view cancels the pending stage; its late callbacks cannot win.
  const pending = await pick(1);
  await click(`#viewTabs a[data-view="settings/s"]`);
  await until(`__held.length === ${pending.held + 1}`, "settings ready held");
  const settings = await evaluate(STAGED);
  expect(settings.src).toBe("./d/settings/s/v1.html");
  await evaluate(`__release(${pending.held - 1})`);
  await evaluate(`__fire(${pending.timer})`);
  expect((await evaluate(STAGED)).nonce).toBe(settings.nonce);
  await evaluate(`__release(${settings.held - 1})`);
  await until(`${REQUEST}.includes('settings/s (v1)')`, "settings shown");
  expect((await evaluate(STAGED)).frames).toEqual(["./d/settings/s/v1.html"]);
  // The bridge announced each load at most once.
  expect(Object.values(await evaluate(`__readies`)).every((count) => count === 1)).toBe(true);
}, 60_000);

async function rightClickShown() {
  // The box, not the scaled frame: the frame's own rectangle can start off screen.
  const point = await evaluate(`(() => { const r = document.querySelector('#primaryBox').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + Math.min(r.height, innerHeight - r.top) / 2) }; })()`);
  await run("mouse", "move", String(point.x), String(point.y));
  await run("mouse", "down", "right");
  await run("mouse", "up", "right");
}

/** Staged v1 reports ready while hidden, then its frame gets a new document before the page is shown again. */
/** `release` replays the replacement's own real ready, while hidden or just after the page shows again. */
async function navigatedAfterReady(mode: "blank" | "script", release?: "hidden" | "resumed") {
  await start(() => {
    draft("home", "s", { variant: "solo", versions: { v1: {}, v2: { parent: { draft: "s", version: 1 } } } }, [1, 2]);
    // Leaves on request, after the bridge has reported ready. The scripted target keeps the address's nonce.
    writeFileSync(join(root, ".design", "drafts", "home", "s", "v1.html"), `<!doctype html><script>addEventListener("message", (e) => {
      if (e.data === "blank") location.replace("about:blank");
      if (e.data === "script") location.replace(location.href.replace("/home/s/v1.html", "/probe/p/v1.html"));
    })</script><main style="min-height: 100vh">home s v1 leaver</main>`);
    writeFileSync(join(root, ".design", "drafts", "home", "s", "v2.html"), `<!doctype html><main style="min-height: 100vh">home s v2 kept</main>`);
    // A benign replacement with its own bridge: it records what reaches it and reports on request.
    draft("probe", "p", { variant: "probe", versions: { v1: {} } }, [1]);
    writeFileSync(join(root, ".design", "drafts", "probe", "p", "v1.html"), `<!doctype html><script>const got = []; addEventListener("message", (e) => {
      if (e.data === "report") parent.postMessage({ type: "probe-report", got }, "*");
      else got.push({ type: e.data?.type ?? String(e.data), ports: e.ports.length });
    })</script><main>probe replacement</main>`);
  }, "?static=1", true);
  await until(`!!document.querySelector('.ws-card-title, #primaryBox iframe')`, "workspace");
  if ((await evaluate(STATE)).title !== "solo") {
    await click("#boardButton");
    await until(`!!document.querySelector('.ws-card[data-variant="variant:solo"] .ws-card-title')`, "board");
    await click(`.ws-card[data-variant="variant:solo"] .ws-card-title`);
  }
  await until(`document.querySelector('#variantTitle')?.textContent === 'solo' && document.querySelector('#primaryLabel')?.textContent.includes('v2 · latest') && document.querySelectorAll('#primaryBox iframe').length === 1 && document.querySelector('#primaryBox iframe').dataset.ready === document.querySelector('#primaryBox iframe').dataset.nonce`, "solo v2 ready");
  // The chat column is open by default.
  await evaluate(STAGE_HARNESS);
  await evaluate(`(() => { const gate = __gate; window.__report = null; __gate = (e) => e.data?.type === 'probe-report' ? (__report = e.data.got, true) : gate(e); })()`);
  await click(`#revisionList .ws-revision[data-version="1"]`);
  await until(`__held.length === 1`, "v1 ready held");
  const loads = `document.querySelector('#primaryBox iframe.staged').__loads`;
  await evaluate(`__setHidden(true)`);
  await evaluate(`__release(0)`);
  // Its first load may come after ready (slow assets); only a later one is the navigation.
  await until(`${loads} === 1`, "first document loaded");
  await evaluate(`document.querySelector('#primaryBox iframe.staged').contentWindow.postMessage('${mode}', '*')`);
  await until(`${loads} === 2`, "staged frame navigated");
  if (mode === "script") await until(`__held.length === 2`, "replacement announced ready itself");
  if (release === "hidden") await evaluate(`__release(1)`);
  await evaluate(`__setHidden(false)`);
  if (release === "resumed") await evaluate(`__release(1)`);
  await Bun.sleep(1000);
  const resumed = await evaluate(STAGED);
  expect(resumed.request).toContain("home/s (v2)");
  expect(resumed.label).toContain("Loading v1");
  if (mode === "script") {
    await evaluate(`document.querySelector('#primaryBox iframe.staged').contentWindow.postMessage('report', '*')`);
    await until(`Array.isArray(__report)`, "probe report");
    // The new document got no confirmation request and no port.
    expect(await evaluate(`__report`)).toEqual([]);
  }
  // The picture on show is v2's document: it answers a right-click with its own text.
  await rightClickShown();
  await until(`${REQUEST}.includes('Selected text: home s v2 kept')`, "v2 content selected");
  expect(await evaluate(REQUEST)).toContain("home/s (v2)");
}

test.skipIf(!enabled)("a staged document that reported ready while hidden and then went blank is not shown on return", () => navigatedAfterReady("blank"), 60_000);
test.skipIf(!enabled)("a staged document that reported ready while hidden and was replaced by a scripted page is not shown on return", () => navigatedAfterReady("script"), 60_000);
test.skipIf(!enabled)("the replacement's own ready, released while hidden, neither replaces the first channel nor is shown", () => navigatedAfterReady("script", "hidden"), 60_000);
test.skipIf(!enabled)("the replacement's own ready, released just after return, does not bypass confirmation", () => navigatedAfterReady("script", "resumed"), 60_000);
