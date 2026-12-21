// The canvas as one open view: theme and size change in place, the agent's writes show up
// as they happen, and the chat dock talks to the session through the channel.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "bin", "design-studio");
const CHROME = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium", Bun.which("google-chrome"), Bun.which("chromium")].find((path): path is string => !!path && existsSync(path));
const BROWSER = Bun.which("agent-browser");
const processes: ReturnType<typeof Bun.spawn>[] = [];
let root = "";
let session = "";
let sessionNumber = 0;

afterEach(async () => {
  if (BROWSER) Bun.spawnSync([BROWSER, "--session", session, "close"], { stdout: "ignore", stderr: "ignore" });
  for (const child of processes.splice(0)) {
    child.kill();
    await child.exited;
  }
  if (root) rmSync(root, { recursive: true, force: true });
});

async function browser(...args: string[]) {
  const child = Bun.spawn([BROWSER!, "--session", session, ...args], { stdout: "pipe", stderr: "pipe" });
  const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`agent-browser ${args[0]} failed: ${error} ${output}`);
  return output.trim();
}

async function evaluate(expression: string) {
  return JSON.parse(await browser("eval", "--json", expression)).data.result;
}

async function waitFor(expression: string, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return;
    await Bun.sleep(100);
  }
  throw new Error(`Timed out waiting for ${expression}`);
}

// Themed as the draft contract says, and reports every change of its theme class to the page.
const THEMED_DRAFT = `<!doctype html><html><head><meta charset="utf-8">
<script>document.documentElement.classList.toggle("dark", new URLSearchParams(location.search).get("theme") === "dark");</script>
<style>body{margin:0;background:#fff;color:#111}.dark body{background:#111;color:#eee}</style></head>
<body><h1>Hero heading</h1><p>Body copy</p><script>
new MutationObserver(() => parent.postMessage({ type: "test-theme", dark: document.documentElement.classList.contains("dark") }, "*"))
  .observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
</script></body></html>`;

async function startCanvas(env: Record<string, string | undefined> = process.env) {
  session = `canvas-live-session-${process.pid}-${++sessionNumber}`;
  root = mkdtempSync(join(tmpdir(), "canvas-live-session-"));
  const dir = join(root, ".design", "drafts", "home", "hero");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "v1.html"), THEMED_DRAFT);
  const canvas = Bun.spawn(["bun", CLI, "canvas", "--port", "0"], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
  processes.push(canvas);
  const reader = canvas.stdout.getReader();
  let output = "";
  while (!/http:\/\/127\.0\.0\.1:\d+\/\?key=[0-9a-f]+/.test(output)) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`canvas exited: ${await new Response(canvas.stderr).text()}`);
    output += new TextDecoder().decode(value);
  }
  await browser("set", "viewport", "1600", "1000");
  // The printed address carries the key that lets the page talk to the session.
  return /http:\/\/127\.0\.0\.1:\d+\/\?key=[0-9a-f]+/.exec(output)![0];
}

const FRAME = `document.querySelector('article[data-node="home/hero/v1"] iframe')`;
const READY = `(() => { const f = ${FRAME}; return !!f && f.dataset.ready === f.dataset.nonce; })()`;

test.skipIf(!CHROME || !BROWSER)("light, dark and the preview size switch in place: no page or draft reload", async () => {
  const url = await startCanvas();
  await browser("open", `${url}&view=history&theme=light&w=1440&h=900&static=1`);
  await waitFor(READY);
  await evaluate(`(window.__alive = true, window.__themes = [], addEventListener("message", (e) => e.data && e.data.type === "test-theme" && window.__themes.push(e.data.dark)), true)`);
  const before = await evaluate(`({ nonce: ${FRAME}.dataset.nonce, src: ${FRAME}.getAttribute("src"), transform: document.querySelector("#world").style.transform })`);

  await browser("click", "#dark");
  await waitFor(`window.__themes.includes(true)`);
  const dark = await evaluate(`({ alive: window.__alive, theme: document.documentElement.dataset.theme, current: document.querySelector("#dark").getAttribute("aria-current"), light: document.querySelector("#light").getAttribute("aria-current"), search: location.search, nonce: ${FRAME}.dataset.nonce, src: ${FRAME}.getAttribute("src"), transform: document.querySelector("#world").style.transform })`);
  expect(dark).toEqual({ alive: true, theme: "dark", current: "page", light: null, search: expect.stringContaining("theme=dark"), nonce: before.nonce, src: before.src, transform: before.transform });

  await browser("click", "#light");
  await waitFor(`window.__themes.at(-1) === false`);

  await browser("click", "#phone");
  await waitFor(`${FRAME}.style.width === "390px"`);
  const phone = await evaluate(`({ alive: window.__alive, nonce: ${FRAME}.dataset.nonce, height: ${FRAME}.style.height, current: document.querySelector("#phone").getAttribute("aria-current"), desktop: document.querySelector("#desktop").getAttribute("aria-current"), search: location.search })`);
  expect(phone).toEqual({ alive: true, nonce: before.nonce, height: "844px", current: "page", desktop: null, search: expect.stringContaining("w=390") });
}, 60_000);

test.skipIf(!CHROME || !BROWSER)("a version the agent is writing appears as a placeholder, then turns into its preview", async () => {
  const url = await startCanvas();
  await browser("open", `${url}&view=history`);
  await waitFor(`document.querySelector("#status").textContent.includes("connected")`);
  const live = join(root, ".design", ".live", "writing");
  mkdirSync(live, { recursive: true });
  const marker = join(live, "home~hero~v2");
  writeFileSync(marker, "{}");

  await waitFor(`document.querySelector('article[data-node="home/hero/v2"]')?.classList.contains("pending")`);
  expect(await evaluate(`({ text: document.querySelector('article[data-node="home/hero/v2"] .writing').textContent, src: document.querySelector('article[data-node="home/hero/v2"] iframe').getAttribute("src"), edge: !!document.querySelector('svg path[data-target="home/hero/v2"]') })`)).toEqual({
    text: "Agent is writing this version…",
    src: null,
    edge: true,
  });

  writeFileSync(join(root, ".design", "drafts", "home", "hero", "v2.html"), THEMED_DRAFT.replace("Hero heading", "Second heading"));
  unlinkSync(marker);
  const card = `document.querySelector('article[data-node="home/hero/v2"]')`;
  await waitFor(`(() => { const c = ${card}; const f = c && c.querySelector("iframe:not(.staged)"); return !!c && !c.classList.contains("pending") && !c.classList.contains("working") && !!f && (f.getAttribute("src") || "").includes("/v2.html") && f.dataset.ready === f.dataset.nonce; })()`);
  expect(await evaluate(`document.querySelectorAll('article[data-node="home/hero/v2"]').length`)).toBe(1);
}, 60_000);

for (const mode of ["history", "editor"] as const) test.skipIf(!CHROME || !BROWSER)(`${mode} chat sends the selected element to the session and shows the agent's answer`, async () => {
  const registry = join(tmpdir(), `design-studio-channels-${process.pid}-${sessionNumber + 1}`);
  const env = { ...process.env, DESIGN_STUDIO_CHANNELS_DIR: registry };
  const url = await startCanvas(env);
  const channel = Bun.spawn(["bun", CLI, "channel"], { cwd: root, env: { ...env, CLAUDE_PROJECT_DIR: root }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  processes.push(channel);
  const lines: { method?: string; params?: { content: string; meta: Record<string, string> } }[] = [];
  void (async () => {
    let buffered = "";
    for await (const chunk of channel.stdout) {
      buffered += new TextDecoder().decode(chunk);
      for (let newline = buffered.indexOf("\n"); newline !== -1; newline = buffered.indexOf("\n")) {
        lines.push(JSON.parse(buffered.slice(0, newline)));
        buffered = buffered.slice(newline + 1);
      }
    }
  })();

  try {
    await browser("open", mode === "history" ? `${url}&view=history` : url);
    const frame = mode === "editor" ? `document.querySelector('#primaryBox iframe:not(.staged)')` : FRAME;
    await waitFor(`(() => { const f = ${frame}; return !!f?.dataset.ready && f.dataset.ready === f.dataset.nonce; })()`);
    const point = await evaluate(`(() => { const r = ${frame}.getBoundingClientRect(); return { x: Math.round(r.left + 20), y: Math.round(r.top + 20) }; })()`);
    await browser("mouse", "move", String(point.x), String(point.y));
    await browser("mouse", "down", "right");
    await browser("mouse", "up", "right");
    if (mode === "editor") {
      await waitFor(`document.querySelector("#selection").textContent.includes("Hero heading")`);
      // The chat column is open by default in the workspace; the right-click left it so.
      expect(await evaluate(`document.querySelector('#inspector').hidden`)).toBe(false);
    }
    await waitFor(`!document.querySelector("#inspector").hidden && document.querySelector("#selection").textContent.includes("Hero heading")`);
    expect(await evaluate(`document.querySelector("#chatDraft").textContent`)).toBe("home/hero · v1");

    await browser("fill", "#description", "Make this heading larger");
    // The canvas server looks for the channel every few seconds.
    const deadline = Date.now() + 10_000;
    let event: (typeof lines)[number] | undefined;
    while (!event && Date.now() < deadline) {
      await browser("click", "#send");
      await waitFor(`document.querySelector(".chat-message.from-user:last-child")?.dataset.delivery !== "sending"`);
      event = lines.find((line) => line.method === "notifications/claude/channel");
      if (!event) {
        await evaluate(`(document.querySelector("#description").value = "Make this heading larger", true)`);
        await Bun.sleep(500);
      }
    }
    expect(event?.params?.content).toContain("Selected text: Hero heading");
    expect(event?.params?.content).toContain("Requested change: Make this heading larger");
    expect(event?.params?.meta).toMatchObject({ target: "home", draft: "hero", version: "1" });
    expect(await evaluate(`document.querySelector("#description").value`)).toBe("");

    const messageId = event!.params!.meta.message_id;
    channel.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "canvas_reply", arguments: { text: "On it: v2 with a larger heading.", message_id: messageId } } })}\n`);
    channel.stdin.flush();
    await waitFor(`document.querySelector(".chat-message.from-agent")?.textContent.includes("On it: v2 with a larger heading.")`);
    expect(await evaluate(`document.querySelector('.chat-message[data-id="${messageId}"]').dataset.delivery`)).toBe("seen");
    expect(await evaluate(`document.querySelector("#chatStatus").textContent`)).toBe("Connected to Claude Code");
  } finally {
    channel.stdin.end();
    rmSync(registry, { recursive: true, force: true });
  }
}, 60_000);
