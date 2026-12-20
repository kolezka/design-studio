import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";

const chrome = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium", Bun.which("google-chrome"), Bun.which("chromium")].some((path) => path && existsSync(path));
const browser = Bun.which("agent-browser");
const browserTest = test.skipIf(!chrome || !browser);
const session = `workspace-chat-${process.pid}`;
const cssFile = Bun.file(new URL("../src/canvas/workspace-chat.css", import.meta.url));
const source = await Bun.build({ entrypoints: [new URL("../src/canvas/inspector.ts", import.meta.url).pathname], target: "browser", format: "esm" });
const inspectorScript = await source.outputs[0]!.text();
const server = Bun.serve({ port: 0, async fetch(request) {
  if (new URL(request.url).pathname === "/inspector.js") return new Response(inspectorScript, { headers: { "content-type": "text/javascript" } });
  const styles = await cssFile.exists() ? await cssFile.text() : "";
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>
  * {box-sizing: border-box} body {margin: 0} header {height: 48px} .workspace-surface {flex: 1; min-width: 0; min-height: 0}
  .workspace {height: calc(100dvh - 64px)} .preview {min-height: 0}
  @media (max-width: 750px) { .workspace {height: auto; min-height: calc(100dvh - 64px)} .preview {min-height: 92vh} }
  ${styles}</style><header></header>
  <main class="workspace" data-tab="chat"><section class="ws-chat"><aside id="inspector" hidden>
    <div class="chat-head"><h2>Ask the agent</h2><span id="chatStatus" class="chat-status"></span><button id="closeInspector">Close</button></div>
    <ol id="chatLog" class="chat-log" hidden></ol>
    <div class="chat-context"><span id="chatDraft" class="chat-chip" hidden></span><span id="selection"></span></div>
    <div class="chat-compose"><textarea id="description"></textarea><button id="send">Send</button></div>
    <details id="copyBox" class="chat-copy"><summary>Copy as text instead</summary><textarea id="request" readonly></textarea><button id="copy">Copy request</button></details>
  </aside></section><div class="workspace-surface" id="surface"><div class="preview"></div></div></main><div id="status"></div>
  <script type="module">
    import { Inspector } from '/inspector.js';
    const byId = (id) => document.getElementById(id);
    const calls = [];
    const node = (id, version = 1) => ({ target: 'home', id, version, key: 'home/' + id + '/v' + version, meta: {title: 'Readable ' + id} });
    const first = node('first');
    const second = node('second');
    const selected = {selector: 'main .hero > button', text: 'Get started', items: []};
    let active = [undefined, null];
    const inspector = new Inspector({ onClose: () => inspector.close(), onDescribe: () => inspector.show(...active),
      compose: (description, {node, selection, intent}) => intent?.action === 'invalid' ? '' : node
        ? (intent?.action ?? 'Refine') + ': ' + (description || node.target + '/' + node.id + (selection ? ' · ' + selection.selector : ''))
        : description,
      onSend: (text, id, context) => new Promise((resolve) => calls.push({ text, id, context, resolve })) });
    const show = (...scope) => { active = scope; inspector.show(...scope); };
    const type = (value) => { byId('description').value = value; byId('description').dispatchEvent(new Event('input')); };
    const settle = async (index, error) => { calls[index]?.resolve(error); await new Promise((resolve) => setTimeout(resolve, 0)); };
    Object.assign(window, { byId, calls, first, second, selected, inspector, show, type, settle });
    inspector.open();
    show(undefined, null);
  </script>`, { headers: { "content-type": "text/html" } });
} });

afterAll(() => {
  if (browser) Bun.spawnSync([browser, "--session", session, "close"], { stdout: "ignore", stderr: "ignore" });
  server.stop();
});

async function run(...args: string[]): Promise<string> {
  const process = Bun.spawn([browser!, "--session", session, ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited]);
  if (code !== 0) throw new Error(`${args.join(" ")} (exit ${code}): ${stderr} ${stdout}`);
  return stdout.trim();
}

async function open(): Promise<void> {
  await run("open", `http://127.0.0.1:${server.port}/`);
  await run("wait", "--fn", "!!window.inspector");
}

async function evaluate(js: string) {
  return JSON.parse(await run("eval", "--json", js)).data.result;
}

browserTest("project chat sends without a draft", async () => {
  await open();
  const result = await evaluate(`(() => {
    type('Create the first direction');
    byId('send').click();
    return {chip: byId('chatDraft').textContent, elementHidden: getComputedStyle(byId('selection')).display === 'none',
      request: byId('request').value, text: calls[0]?.text, project: calls[0]?.context?.node === undefined};
  })()`);
  expect(result).toEqual({ chip: "Project", elementHidden: true, request: "Create the first direction", text: "Create the first direction", project: true });
}, 30_000);

browserTest("element context shows a readable name and keyboard-accessible selectors", async () => {
  await open();
  const result = await evaluate(`(() => {
    show(first, selected);
    const control = document.querySelector('#inspector summary.chat-selectors-label');
    control?.focus();
    control?.click();
    return {view: byId('chatDraft').textContent, element: byId('selection').textContent,
      selectors: control?.parentElement.open ? control.parentElement.querySelector('code').textContent : '', focused: document.activeElement === control};
  })()`);
  expect(result).toEqual({ view: "Readable first · v1", element: "Get started", selectors: "main .hero > button", focused: true });
}, 30_000);

browserTest("retry delivers the failed prompt to its captured context without replacing another draft", async () => {
  await open();
  const result = await evaluate(`(async () => {
    const intent = {action: 'fork'};
    show(first, selected, intent);
    type('Make the selected button larger');
    byId('send').click();
    show(second, null);
    type('Keep this other draft');
    await settle(0, 'Transport unavailable');
    const retry = byId('chatLog').querySelector('button');
    const failed = retry && !retry.hidden && retry.closest('li').textContent.includes('Transport unavailable');
    retry?.click();
    await settle(1, null);
    const otherDraft = byId('description').value;
    show(first, selected, intent);
    return { failed, otherDraft, originalDraft: byId('description').value,
      retried: calls[1]?.text, originalScope: !!calls[0]?.context && calls[1]?.context === calls[0]?.context,
      intent: calls[1]?.context?.intent?.action, selector: calls[1]?.context?.selection?.selector };
  })()`);
  expect(result).toEqual({ failed: true, otherDraft: "Keep this other draft", originalDraft: "", retried: "Make the selected button larger", originalScope: true, intent: "fork", selector: "main .hero > button" });
}, 30_000);

browserTest("a successful send does not clear text edited while the request was pending", async () => {
  await open();
  const result = await evaluate(`(async () => {
    show(first, null);
    type('Initial prompt');
    byId('send').click();
    type('A follow-up typed during send');
    await settle(0, null);
    return { description: byId('description').value, request: byId('request').value, delivery: byId('chatLog').firstElementChild.dataset.delivery };
  })()`);
  expect(result).toEqual({ description: "A follow-up typed during send", request: expect.stringContaining("A follow-up typed during send"), delivery: "sent" });
}, 30_000);

browserTest("copy uses the captured action's prompt and a missing prompt blocks both click and Enter", async () => {
  await open();
  const result = await evaluate(`(() => {
    show(first, null, {action: 'fork'});
    type('  Use a quieter palette  ');
    const copy = byId('request').value;
    show(first, null, {action: 'invalid'});
    type('No usable request');
    byId('send').click();
    byId('description').dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter'}));
    return {copy, unavailable: byId('request').value, sendDisabled: byId('send').disabled, calls: calls.length};
  })()`);
  expect(result).toEqual({ copy: "fork: Use a quieter palette", unavailable: "", sendDisabled: true, calls: 0 });
}, 30_000);

browserTest("copy shows version and element context before typing, but Send waits for a prompt", async () => {
  await open();
  const result = await evaluate(`(() => {
    show(first, selected);
    byId('send').click();
    byId('description').dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter'}));
    return {request: byId('request').value, disabled: byId('send').disabled, sends: calls.length};
  })()`);
  expect(result).toEqual({ request: "Refine: home/first · main .hero > button", disabled: true, sends: 0 });
}, 30_000);

browserTest("an invalidated selection does not discard the unsent description for the same revision", async () => {
  await open();
  const result = await evaluate(`(() => {
    show(first, selected);
    type('Improve the heading');
    show({...first, versionHashes: {'1': 'rewritten'}}, null);
    return {description: byId('description').value, request: byId('request').value, selectionHidden: byId('selection').hidden};
  })()`);
  expect(result).toEqual({ description: "Improve the heading", request: "Refine: Improve the heading", selectionHidden: true });
}, 30_000);

browserTest("only live write markers show activity, independently of message delivery", async () => {
  await open();
  const result = await evaluate(`(async () => {
    const activity = () => document.querySelector('.chat-activity')?.textContent ?? '';
    show(first, null);
    type('Refine this draft');
    byId('send').click();
    const sending = activity();
    await settle(0, null);
    const sent = activity();
    inspector.receive({id: 'agent-answer', from: 'agent', text: 'Received', at: 1, replyTo: calls[0].id});
    const seen = activity();
    inspector.setActivity?.([{target: 'home', draft: 'second', version: 2, since: 1}]);
    const otherView = activity();
    inspector.setActivity?.([{target: 'home', draft: 'first', version: 2, since: 2}]);
    const writing = activity();
    inspector.setActivity?.([]);
    return { sending, sent, seen, otherView, writing, ended: activity(), delivery: byId('chatLog').firstElementChild.dataset.delivery };
  })()`);
  expect(result).toEqual({ sending: "", sent: "", seen: "", otherView: "", writing: "Agent writing home/first · v2", ended: "", delivery: "seen" });
}, 30_000);

// The chat is a column left of the preview on desktop; on a phone the Chat tab gives it the full width.
browserTest("the chat column sits left of the preview on desktop and takes the Chat tab on a phone", async () => {
  await run("set", "viewport", "1280", "800");
  await open();
  const geometry = `(() => {
    const surface = byId('surface').getBoundingClientRect();
    const panel = byId('inspector').getBoundingClientRect();
    return {left: panel.width > 0 && panel.right <= surface.left && panel.top === surface.top,
      full: panel.width > 0 && panel.left === 0 && Math.abs(panel.width - document.documentElement.clientWidth) < 1,
      fits: panel.right <= document.documentElement.clientWidth && panel.bottom <= window.innerHeight,
      composerAtBottom: panel.bottom - byId('send').getBoundingClientRect().bottom < 80};
  })()`;
  const desktop = await evaluate(geometry);
  await run("set", "viewport", "390", "844");
  const mobile = await evaluate(geometry);
  expect({ desktop, mobile }).toEqual({
    desktop: { left: true, full: false, fits: true, composerAtBottom: true },
    mobile: { left: false, full: true, fits: true, composerAtBottom: true },
  });
}, 30_000);
