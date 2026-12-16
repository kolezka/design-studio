import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = join(import.meta.dir, "..", "bin", "design-studio");
const browser = Bun.which("agent-browser");
const chrome = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", Bun.which("google-chrome"), Bun.which("chromium")].some((path) => path && existsSync(path));
const browserTest = test.skipIf(!browser || !chrome);
// A new session per start(): reusing a closed session's name sometimes left eval on an
// opaque-origin page instead of the new canvas, and the next start() timed out.
let starts = 0;
let session = `workspace-composer-${process.pid}-${starts}`;
let root = "";
let server: ReturnType<typeof Bun.spawn> | undefined;

afterEach(async () => {
  if (browser) Bun.spawnSync([browser, "--session", session, "close"], { stdout: "ignore", stderr: "ignore" });
  if (server) {
    server.kill();
    await server.exited;
    server = undefined;
  }
  if (root) rmSync(root, { recursive: true, force: true });
});

async function run(...args: string[]) {
  const process = Bun.spawn([browser!, "--session", session, ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited]);
  if (code !== 0) throw new Error(`agent-browser ${args[0]} (exit ${code}): ${err} ${out}`);
  return out.trim();
}

async function evaluate(js: string) {
  return JSON.parse(await run("eval", "--json", js)).data.result;
}

async function until(js: string) {
  await run("wait", "--fn", js);
}

function draft(target: string, version: number) {
  const dir = join(root, "project", ".design", "drafts", target, "alpha");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ variant: "alpha" }));
  writeFileSync(join(dir, `v${version}.html`), `<!doctype html><h1>${target} v${version}</h1>`);
}

async function start(history = false, query = "") {
  session = `workspace-composer-${process.pid}-${++starts}`;
  root = mkdtempSync(join(tmpdir(), "workspace-composer-"));
  draft("home", 1);
  draft("settings", 1);
  server = Bun.spawn(["bun", cli, "canvas", "--port", "0"], {
    cwd: join(root, "project"), stdout: "pipe", stderr: "pipe", env: { ...process.env, DESIGN_STUDIO_STATE_DIR: join(root, "state") },
  });
  const reader = server.stdout.getReader();
  let out = "";
  let address: RegExpMatchArray | null;
  while (!(address = out.match(/http:\/\/127\.0\.0\.1:\d+\/\?key=[0-9a-f]+/))) {
    const next = await reader.read();
    if (next.done) throw new Error(`canvas exited: ${await new Response(server.stderr).text()}`);
    out += new TextDecoder().decode(next.value);
  }
  await run("open", address[0] + (history ? "&view=history&static=1" : "") + query);
  if (history) await until(`!!document.querySelector('[data-node="home/alpha/v1"] button')`);
  else {
    await shown("home", 1);
    expect(await evaluate(`document.querySelector('#workspaceError').hidden`)).toBe(true);
    await click("#chatToggle");
  }
}

const current = `document.querySelector('#primaryBox iframe:not(.staged)')`;
const composer = `({ description: document.querySelector('#description').value, request: document.querySelector('#request').value })`;
const firstLine = `document.querySelector('#request').value.split('\\n')[0]`;
async function shown(target: string, version: number) {
  await until(`${current}?.getAttribute('src')?.includes('/${target}/alpha/v${version}.html?') && document.querySelector('#chatDraft').textContent.endsWith('v${version}')`);
}

async function click(selector: string) {
  await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
}

async function type(text: string) {
  await run("fill", "#description", text);
}

browserTest("a same-view live advance moves unsent text to the shown revision; navigation keeps drafts separate", async () => {
  await start();
  await type("Keep the header simple");
  expect(await evaluate(composer)).toMatchObject({ description: "Keep the header simple", request: expect.stringContaining("home/alpha (v1)") });

  draft("home", 2);
  await shown("home", 2);
  expect(await evaluate(composer)).toMatchObject({ description: "Keep the header simple", request: expect.stringContaining("home/alpha (v2)") });

  await click('#revisionList [data-version="1"]');
  await shown("home", 1);
  expect((await evaluate(composer)).description).toBe("");
  await type("A note for the older revision");
  await click("#backToLatest");
  await shown("home", 2);
  expect((await evaluate(composer)).description).toBe("Keep the header simple");

  await click('#viewTabs a:nth-child(2)');
  await shown("settings", 1);
  expect((await evaluate(composer)).description).toBe("");
  await type("The settings note");
  await click('#viewTabs a:nth-child(1)');
  await shown("home", 2);
  expect((await evaluate(composer)).description).toBe("Keep the header simple");
  await click('#revisionList [data-version="1"]');
  await shown("home", 1);
  expect((await evaluate(composer)).description).toBe("A note for the older revision");
}, 30_000);

// Intercept only prompt POSTs and the clipboard; keep the real app, live updates and preview commits.
const intercept = `(() => {
  const fetch = window.fetch;
  window.promptCalls = [];
  window.fetch = (path, init) => path === 'api/prompt' && init?.method === 'POST'
    ? new Promise((resolve) => promptCalls.push({ request: JSON.parse(init.body), resolve }))
    : fetch(path, init);
  window.settlePrompt = (index, ok) => promptCalls[index].resolve(Response.json(
    ok ? {ok: true, transport: 'dsh'} : {ok: false, error: 'Test delivery failure'}, {status: ok ? 200 : 503}));
  window.copiedTexts = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { copiedTexts.push(text); } } });
})()`;

/** Clicks Copy and returns exactly what it wrote to the clipboard. */
async function copyRequest() {
  const before = await evaluate(`copiedTexts.length`);
  await click("#copy");
  await until(`copiedTexts.length === ${before + 1}`);
  return evaluate(`copiedTexts.at(-1)`);
}

browserTest("a fork draft survives a live advance and Retry uses the captured revision and intent", async () => {
  await start();
  await evaluate(intercept);
  await click("#forkVariant");
  await type("Make a quieter fork");
  expect(await evaluate(composer)).toMatchObject({ description: "Make a quieter fork", request: expect.stringContaining("fork design draft home/alpha (v1)") });

  draft("home", 2);
  await shown("home", 2);
  expect(await evaluate(composer)).toMatchObject({ description: "Make a quieter fork", request: expect.stringContaining("fork design draft home/alpha (v2)") });

  // Preview follows the header without resetting the typed text or the intent.
  await click("#phone");
  await click("#dark");
  expect(await evaluate(composer)).toMatchObject({ description: "Make a quieter fork", request: expect.stringContaining("fork design draft home/alpha (v2)") });
  expect(await evaluate(firstLine)).toBe("Canvas preview: 390x844, dark");
  const copied = await copyRequest();
  expect(copied).toBe((await evaluate(composer)).request);

  await click("#send");
  await until(`window.promptCalls.length === 1`);
  const sent = await evaluate(`promptCalls[0].request`);
  // Field checks, not toMatchObject: Bun's asymmetric matchers can replace fields on the received object.
  expect(sent.context).toEqual({ target: "home", draft: "alpha", version: 2 });
  expect(sent.text).toContain("New direction: Make a quieter fork");
  expect(sent.text.split("\n")[0]).toBe("Canvas preview: 390x844, dark");
  expect(sent.text).toBe(copied);
  await type("A follow-up while sending");
  draft("home", 3);
  await shown("home", 3);
  expect(await evaluate(composer)).toMatchObject({ description: "A follow-up while sending", request: expect.stringContaining("fork design draft home/alpha (v3)") });
  expect(await evaluate(`document.querySelector('#send').disabled`)).toBe(true);
  // The retry follows the original send, not the header.
  await click("#tablet");
  await click("#light");
  expect(await evaluate(firstLine)).toBe("Canvas preview: 768x1024, light");
  expect(await evaluate(composer)).toMatchObject({ description: "A follow-up while sending", request: expect.stringContaining("fork design draft home/alpha (v3)") });
  expect(await evaluate(`document.querySelector('#chatIntent').hidden`)).toBe(false);
  await evaluate(`settlePrompt(0, false)`);
  await until(`document.querySelector('.chat-message')?.dataset.delivery === 'failed'`);
  await click(".chat-retry");
  await until(`window.promptCalls.length === 2`);
  expect(await evaluate(`promptCalls[1].request`)).toEqual(sent);
  await evaluate(`settlePrompt(1, true)`);
  await until(`document.querySelector('.chat-message')?.dataset.delivery === 'sent'`);
  expect(await evaluate(composer)).toMatchObject({ description: "A follow-up while sending", request: expect.stringContaining("fork design draft home/alpha (v3)") });

  await click("#cancelIntent");
  expect((await evaluate(composer)).description).toBe("");
  await click("#forkVariant");
  expect((await evaluate(composer)).description).toBe("");

  // A new variant is a project prompt: current settings, no draft.
  await click("#cancelIntent");
  await click("#newVariant");
  await type("A calmer direction");
  await click("#send");
  await until(`window.promptCalls.length === 3`);
  const project = await evaluate(`promptCalls[2].request`);
  expect(project.context).toEqual({ scope: "project" });
  expect(project.text).toStartWith("Canvas preview: 768x1024, light\n");
  expect(project.text).not.toContain("home/alpha");
}, 30_000);

browserTest("Retry after navigating away resends the original POST; Copy keeps an over-limit request that is refused without Retry", async () => {
  await start();
  await evaluate(intercept);
  await type("Tighten the spacing");
  const copied = await copyRequest();
  await click("#send");
  await until(`window.promptCalls.length === 1`);
  const sent = await evaluate(`promptCalls[0].request`);
  expect(sent.text).toBe(copied);
  await evaluate(`settlePrompt(0, false)`);
  await until(`document.querySelector('.chat-message')?.dataset.delivery === 'failed'`);
  // A delivery failure can succeed later, so it offers Retry.
  expect(await evaluate(`document.querySelector('.chat-message .chat-retry')?.hidden`)).toBe(false);
  await click('#viewTabs a:nth-child(2)');
  await shown("settings", 1);
  await click("#phone");
  await click(".chat-retry");
  await until(`window.promptCalls.length === 2`);
  expect(await evaluate(`promptCalls[1].request`)).toEqual(sent);
  expect(sent).toEqual({ id: sent.id, context: { target: "home", draft: "alpha", version: 1 }, text: copied });
  await evaluate(`settlePrompt(1, true)`);
  await until(`document.querySelector('.chat-message')?.dataset.delivery === 'sent'`);

  // The 8000 limit counts the whole composed request, generated line included.
  const fill = (length: number) => evaluate(`(() => {
    const d = document.querySelector('#description');
    d.value = 'x'; d.dispatchEvent(new Event('input'));
    const overhead = document.querySelector('#request').value.length - 1;
    d.value = 'x'.repeat(${length} - overhead); d.dispatchEvent(new Event('input'));
    return document.querySelector('#request').value.length;
  })()`);
  expect(await fill(8000)).toBe(8000);
  await click("#send");
  await until(`window.promptCalls.length === 3`);
  expect((await evaluate(`promptCalls[2].request`)).text).toHaveLength(8000);
  await evaluate(`settlePrompt(2, true)`);
  await until(`document.querySelectorAll('.chat-message')[1]?.dataset.delivery === 'sent'`);

  expect(await fill(8001)).toBe(8001);
  const description = (await evaluate(composer)).description;
  expect(await copyRequest()).toHaveLength(8001);
  await click("#send");
  await until(`document.querySelectorAll('.chat-message')[2]?.dataset.delivery === 'failed'`);
  const refused = await evaluate(`(() => {
    const item = document.querySelectorAll('.chat-message')[2];
    const retry = item.querySelector('.chat-retry');
    return { label: item.querySelector('.chat-delivery').textContent, retry: !!retry && !retry.hidden };
  })()`);
  expect(refused).toEqual({ label: "Not sent: The request is 8001 characters; the limit is 8000. Shorten the message.", retry: false });
  expect(await evaluate(`promptCalls.length`)).toBe(3);
  expect((await evaluate(composer)).description).toBe(description);
  expect(await evaluate(`document.querySelector('#description').readOnly || document.querySelector('#description').disabled`)).toBe(false);
  expect(await copyRequest()).toHaveLength(8001);
}, 60_000);

browserTest("the preview size is a whole number at bootstrap, so the frame, address and hint agree", async () => {
  for (const [query, size] of [["&w=1000&h=700", "1000x700"], ["&w=1000.6&h=700.4", "1001x700"]] as const) {
    await start(false, query);
    expect(await evaluate(firstLine)).toBe(`Canvas preview: ${size}, light`);
    const [width, height] = size.split("x");
    expect(await evaluate(`(() => { const q = new URLSearchParams(location.search); return q.get('w') + 'x' + q.get('h'); })()`)).toBe(size);
    expect(await evaluate(`${current}.style.width + 'x' + ${current}.style.height`)).toBe(`${width}pxx${height}px`);
    if (browser) Bun.spawnSync([browser, "--session", session, "close"], { stdout: "ignore", stderr: "ignore" });
    server?.kill();
    await server?.exited;
    server = undefined;
    rmSync(root, { recursive: true, force: true });
    root = "";
  }
}, 60_000);

browserTest("an embedded canvas that follows the system theme updates the request without losing the text", async () => {
  await start(false, "&theme=auto");
  await run("set", "media", "light");
  await until(`${firstLine} === 'Canvas preview: 1440x900, light'`);
  await type("Follow the host");
  await run("set", "media", "dark");
  await until(`${firstLine} === 'Canvas preview: 1440x900, dark'`);
  expect((await evaluate(composer)).description).toBe("Follow the host");
  // An explicit pick stops following the system.
  await click("#light");
  await run("set", "media", "light");
  await run("set", "media", "dark");
  expect(await evaluate(firstLine)).toBe("Canvas preview: 1440x900, light");
}, 30_000);

browserTest("legacy history resets text when the active node changes", async () => {
  await start(true);
  await click('[data-node="home/alpha/v1"] button');
  await type("An old history draft");
  expect((await evaluate(composer)).description).toBe("An old history draft");
  await click('[data-node="settings/alpha/v1"] button');
  expect((await evaluate(composer)).description).toBe("");
  await click('[data-node="home/alpha/v1"] button');
  expect((await evaluate(composer)).description).toBe("");
}, 30_000);
