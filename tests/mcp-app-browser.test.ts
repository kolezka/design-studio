import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { panelHtml } from "../openclaw/src/panel";
import { findChrome } from "../src/screenshot/chrome";
import { instrumentDraft } from "../src/server/instrument-draft";

// Raw CDP, because agent-browser cannot see into an opaque iframe and the panel runs in one.
const chrome = findChrome();
const TIMEOUT = 60_000;
/** Longer than any debounce the panel could use to attach on its own. */
const QUIET = 500;

const revision = (version: number, change: string) => ({ target: "screen", draft: "alpha", version, title: "Alpha", change });
const REVISIONS = [revision(2, "second"), revision(1, "first")];
const REFRESHED = [revision(3, "third"), ...REVISIONS];
const PICKED_SELECTOR = "main:nth-of-type(1) > button:nth-of-type(2)";

const previews = Object.fromEntries(
  REFRESHED.map(({ version }) => [
    `screen/alpha/v${version}`,
    instrumentDraft(`<!doctype html><html><body style="margin:0"><main data-draft-version="${version}">
      <button style="display:block;height:40px">Other v${version}</button>
      <button id="pick" style="display:block;height:40px" onclick="this.dataset.activated='yes'">Pick v${version}</button>
      <a href="#end" onclick="this.dataset.clicked='yes'">Jump</a>
      <div style="height:950px"></div><p id="end">End</p>
    </main></body></html>`),
  ]),
);

/** The spec's default policy for a UI resource that declares no domains. */
const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'";

interface HostMessage {
  id?: string | number;
  method: string;
  params?: { name?: string; arguments?: unknown; [key: string]: unknown };
}

/** Runs in the host page. Records what the panel sends and answers like a chat host. */
function hostScript(config: { app: string; previews: Record<string, string>; initial: unknown[]; refreshed: unknown[] }) {
  const frame = document.querySelector<HTMLIFrameElement>("#app")!;
  const sent: HostMessage[] = [];
  Object.assign(window, { sent });
  const post = (message: object) => frame.contentWindow!.postMessage({ jsonrpc: "2.0", ...message }, "*");
  const catalog = (revisions: unknown[]) => ({ content: [], structuredContent: { revisions, focus: revisions === config.initial ? "screen/alpha/v2" : undefined } });

  function answer({ method, params }: HostMessage): object | undefined {
    if (method === "ui/initialize") {
      return {
        protocolVersion: params!.protocolVersion,
        hostInfo: { name: "fake-host", version: "1.0.0" },
        hostCapabilities: { serverTools: {}, updateModelContext: { text: {} }, message: { text: {} } },
        hostContext: { theme: "light", displayMode: "inline" },
      };
    }
    if (method === "ui/update-model-context" || method === "ping") return {};
    if (method !== "tools/call") return undefined;
    if (params!.name === "design_studio_refresh") {
      if (sent.filter(item => item.params?.name === "design_studio_refresh").length === 1) return { isError: true, content: [] };
      return catalog(config.refreshed);
    }
    if (params!.name !== "design_studio_preview") return undefined;
    const { target, draft, version } = params!.arguments as { target: string; draft: string; version: number };
    const html = config.previews[`${target}/${draft}/v${version}`];
    return html ? { content: [], structuredContent: { html } } : undefined;
  }

  window.addEventListener("message", (event) => {
    if (event.source !== frame.contentWindow || event.data?.jsonrpc !== "2.0" || !event.data.method) return;
    const message: HostMessage = event.data;
    sent.push(message);
    if (message.method === "ui/notifications/initialized") post({ method: "ui/notifications/tool-result", params: catalog(config.initial) });
    if (message.id === undefined) return;
    const result = answer(message);
    post(result ? { id: message.id, result } : { id: message.id, error: { code: -32601, message: `Unsupported: ${message.method}` } });
  });
  frame.srcdoc = config.app;
}

function hostPage(app: string): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${CSP}">`;
  const doctype = /^\s*<!doctype[^>]*>/i.exec(app)?.[0] ?? "";
  const config = { app: doctype + meta + app.slice(doctype.length), previews, initial: REVISIONS.toReversed(), refreshed: REFRESHED };
  return `<!doctype html><meta charset="utf-8"><style>body{margin:0}iframe{display:block;border:0;width:100vw;height:100vh}</style>
<iframe id="app" sandbox="allow-scripts"></iframe><script>(${hostScript})(${JSON.stringify(config).replaceAll("<", "\\u003c")})</script>`;
}

/** A document in the page: its CDP session (own process or not) and execution context. */
interface Context {
  session: string;
  id: number;
}

class Page {
  readonly errors: string[] = [];
  private contexts: Context[] = [];
  private pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  private nextId = 0;
  private root = "";

  private constructor(private socket: WebSocket) {
    socket.onmessage = ({ data }) => this.receive(JSON.parse(String(data)));
    socket.onclose = () => {
      for (const { reject } of this.pending.values()) reject(new Error("Chromium closed the DevTools connection"));
      this.pending.clear();
    };
  }

  static async open(endpoint: string, url: string): Promise<Page> {
    const socket = new WebSocket(endpoint);
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error(`Cannot connect to ${endpoint}`));
    });
    const page = new Page(socket);
    const { targetId } = await page.send("Target.createTarget", { url: "about:blank" });
    page.root = (await page.send("Target.attachToTarget", { targetId, flatten: true })).sessionId;
    await page.watch(page.root);
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }, page.root);
    await page.send("Page.navigate", { url }, page.root);
    return page;
  }

  close(): void {
    this.socket.close();
  }

  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }

  /** Sandboxed frames may get their own process, so every session attaches its children too. */
  private async watch(session: string): Promise<void> {
    await this.send("Runtime.enable", {}, session);
    await this.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, session);
  }

  private receive({ id, result, error, method, params, sessionId }: any): void {
    if (id !== undefined) {
      const call = this.pending.get(id);
      this.pending.delete(id);
      if (error) call?.reject(new Error(error.message));
      else call?.resolve(result);
    } else if (method === "Target.attachedToTarget" && this.root) {
      // A frame can be gone before it is watched; its document is then never found.
      this.watch(params.sessionId).catch(() => {});
    } else if (method === "Target.detachedFromTarget") {
      this.contexts = this.contexts.filter((context) => context.session !== params.sessionId);
    } else if (method === "Runtime.executionContextCreated") {
      if (params.context.auxData?.isDefault) this.contexts.push({ session: sessionId, id: params.context.id });
    } else if (method === "Runtime.executionContextDestroyed") {
      this.contexts = this.contexts.filter((context) => context.session !== sessionId || context.id !== params.executionContextId);
    } else if (method === "Runtime.executionContextsCleared") {
      this.contexts = this.contexts.filter((context) => context.session !== sessionId);
    } else if (method === "Runtime.exceptionThrown") {
      this.errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
    }
  }

  async evaluate(context: Context, expression: string): Promise<any> {
    const { result, exceptionDetails } = await this.send("Runtime.evaluate", { expression, contextId: context.id, returnByValue: true, awaitPromise: true }, context.session);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }

  /** Every live document in which `expression` is true. */
  async documents(expression: string): Promise<Context[]> {
    const matches = await Promise.all(this.contexts.map(async (context) => ((await this.evaluate(context, expression).catch(() => false)) ? context : null)));
    return matches.filter((context) => context !== null);
  }

  async until<T>(label: string, read: () => Promise<T | false | null | undefined>): Promise<T> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const value = await read();
      if (value) return value;
      await Bun.sleep(50);
    }
    const sent = await this.sent().catch(() => []);
    throw new Error(`Timed out waiting for ${label}. Page errors: ${JSON.stringify(this.errors)}. Panel sent: ${JSON.stringify(sent)}`);
  }

  document(label: string, expression: string): Promise<Context> {
    return this.until(label, async () => (await this.documents(expression))[0]);
  }

  async sent(method?: string): Promise<HostMessage[]> {
    const [host] = await this.documents("Array.isArray(window.sent)");
    if (!host) throw new Error("The host page is gone");
    const messages: HostMessage[] = await this.evaluate(host, "window.sent");
    return method ? messages.filter((message) => message.method === method) : messages;
  }

  async mouse(type: "mouseMoved" | "mousePressed" | "mouseReleased", x: number, y: number): Promise<void> {
    const button = type === "mouseMoved" ? {} : { button: "left", clickCount: 1 };
    await this.send("Input.dispatchMouseEvent", { type, x, y, ...button }, this.root);
  }

  async clickAt({ x, y }: { x: number; y: number }): Promise<void> {
    await this.mouse("mouseMoved", x, y);
    await this.mouse("mousePressed", x, y);
    await this.mouse("mouseReleased", x, y);
  }
}

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

async function launch(): Promise<string> {
  const profile = mkdtempSync(join(tmpdir(), "mcp-app-browser-"));
  cleanups.push(() => rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const proc = Bun.spawn([chrome!, "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "about:blank"], { stdout: "ignore", stderr: "pipe" });
  cleanups.push(async () => {
    proc.kill();
    await proc.exited;
  });
  let output = "";
  const decoder = new TextDecoder();
  for await (const chunk of proc.stderr) {
    output += decoder.decode(chunk, { stream: true });
    const endpoint = /DevTools listening on (ws:\/\/\S+)\s/.exec(output)?.[1];
    if (endpoint) return endpoint;
  }
  throw new Error(`Chromium exited before it was ready: ${output}`);
}

/** Opens the panel in the fake host and waits until it lists the initial revisions. */
async function openPanel() {
  const html = hostPage(await panelHtml());
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } }) });
  cleanups.push(() => server.stop(true));
  const page = await Page.open(await launch(), server.url.href);
  cleanups.push(() => page.close());
  const app = await page.document("the panel's revisions", `[...document.querySelectorAll('#revision option')].some((o) => o.value === 'screen/alpha/v2')`);
  return { page, app };
}

/** A real click, refused when the control is disabled or covered. */
async function click(page: Page, app: Context, selector: string): Promise<void> {
  const point = await page.until(`a clickable ${selector}`, () =>
    page.evaluate(app, `(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!element || element.disabled) return null;
      element.scrollIntoView({ block: 'nearest' });
      const box = element.getBoundingClientRect();
      const x = box.left + box.width / 2, y = box.top + box.height / 2;
      return element.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    })()`));
  await page.clickAt(point);
}

async function choose(page: Page, app: Context, value: string): Promise<void> {
  await page.evaluate(app, `(() => { const s = document.querySelector('#revision'); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('input', { bubbles: true })); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
}

const VISIBLE_FRAMES = `[...document.querySelectorAll('#previews iframe')].filter((f) => f.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && f.getBoundingClientRect().width > 0)`;

/** Waits until exactly these draft versions are on show, and returns their documents. */
async function shown(page: Page, app: Context, versions: number[]): Promise<Context[]> {
  return page.until(`previews of ${versions.map((v) => `v${v}`).join(" and ")}`, async () => {
    if ((await page.evaluate(app, `${VISIBLE_FRAMES}.length`)) !== versions.length) return null;
    const drafts = await page.documents(`!!document.querySelector('[data-draft-version]')`);
    const loaded = await Promise.all(drafts.map((draft) => page.evaluate(draft, `Number(document.querySelector('[data-draft-version]').dataset.draftVersion)`).catch(() => 0)));
    return loaded.sort().join() === [...versions].sort().join() ? drafts : null;
  });
}

/** Where the draft's #pick button is in the host page, allowing for a scaled preview. */
async function pickPoint(page: Page, app: Context, draft: Context): Promise<{ x: number; y: number }> {
  const frame = await page.evaluate(app, `(() => {
    const f = ${VISIBLE_FRAMES}[0];
    f.scrollIntoView({ block: 'start' });
    const box = f.getBoundingClientRect(), scale = box.width / f.offsetWidth;
    return { x: box.left + f.clientLeft * scale, y: box.top + f.clientTop * scale, scale };
  })()`);
  const button = await page.evaluate(draft, `(() => { const b = document.querySelector('#pick').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
  return { x: frame.x + button.x * frame.scale, y: frame.y + button.y * frame.scale };
}

test("the panel is one HTML file within OpenClaw's 2 MiB resource limit", async () => {
  expect(Buffer.byteLength(await panelHtml())).toBeLessThanOrEqual(2 * 1024 * 1024);
});

test.skipIf(!chrome)("a hash link scrolls within the draft without replacing it or losing handlers", async () => {
  const { page, app } = await openPanel();
  const [draft] = await shown(page, app, [2]);
  const result = await page.evaluate(draft!, `(() => {
    const link = document.querySelector('a');
    link.click();
    return [link.dataset.clicked, scrollY > 0];
  })()`);
  expect(result).toEqual(["yes", true]);
  await shown(page, app, [2]);
  expect(page.errors).toEqual([]);
}, TIMEOUT);

test.skipIf(!chrome)("keyboard selection follows focus until Attach", async () => {
  const { page, app } = await openPanel();
  const [draft] = await shown(page, app, [2]);
  await page.evaluate(draft!, `window.addEventListener('message', e => { if (e.data.enabled) window.modeReady = true })`);
  await click(page, app, "#select-element");
  await page.until("draft selection mode", () => page.evaluate(draft!, "window.modeReady"));
  const focus = (selector: string) => page.evaluate(draft!, `(() => {
    const element = document.querySelector('${selector}');
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    element.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
  })()`);
  await focus("main button");
  const selected = (text: string) => page.evaluate(app, `document.querySelector('#reference').textContent.includes(${JSON.stringify(text)})`);
  await page.until("first focus", () => selected("Other v2"));
  expect(await page.evaluate(app, `document.querySelector('#select-element').ariaPressed`)).toBe("true");
  await focus("#pick");
  await page.until("second focus", () => selected("Pick v2"));
  await click(page, app, "#attach");
  await page.until("attached", async () => (await page.sent("ui/update-model-context")).length);
  expect(await page.evaluate(app, `document.querySelector('#select-element').ariaPressed`)).toBe("false");
}, TIMEOUT);

// v1 as well as v2: a panel that always reports the latest revision must fail.
for (const [version, other] of [[2, 1], [1, 2]] as const) {
  test.skipIf(!chrome)(`selecting an element in v${version} reaches the chat only after Attach, with that revision and selector`, async () => {
    const { page, app } = await openPanel();
    await choose(page, app, `screen/alpha/v${version}`);
    const [draft] = await shown(page, app, [version]);
    expect(await page.evaluate(draft!, "self.origin")).toBe("null");

    await click(page, app, "#select-element");
    const point = await pickPoint(page, app, draft!);
    // The bridge outlines the hovered element once select mode has reached the draft.
    await page.until("select mode in the draft", async () => {
      await page.mouse("mouseMoved", 0, 0);
      await page.mouse("mouseMoved", point.x, point.y);
      return page.evaluate(draft!, `document.querySelector('#pick').style.outline !== ''`);
    });
    await page.clickAt(point);
    await Bun.sleep(QUIET);
    expect(await page.sent("ui/update-model-context")).toEqual([]);
    expect(await page.evaluate(draft!, `document.querySelector('#pick').dataset.activated ?? 'no'`)).toBe("no");

    await click(page, app, "#attach");
    await page.until("the attached context", async () => (await page.sent("ui/update-model-context")).length > 0);
    await Bun.sleep(QUIET);
    const updates = await page.sent("ui/update-model-context");
    expect(updates).toHaveLength(1);
    // The host only advertises text, so the text alone has to carry the reference.
    const content = updates[0]!.params!.content as Array<{ type: string; text: string }>;
    expect(content.map((block) => block.type)).toEqual(content.map(() => "text"));
    const text = content.map((block) => block.text).join("\n");
    expect(text).toContain("screen");
    expect(text).toContain("alpha");
    expect(text).toMatch(new RegExp(`\\bv${version}\\b|version\\W+${version}\\b`, "i"));
    expect(text).not.toMatch(new RegExp(`\\bv${other}\\b|version\\W+${other}\\b`, "i"));
    expect(text).toContain(PICKED_SELECTOR);
    // Attaching must not also send a chat message on the user's behalf.
    expect(await page.sent("ui/message")).toEqual([]);
    expect(page.errors).toEqual([]);
  }, TIMEOUT);
}

test.skipIf(!chrome)("Compare shows both revisions in opaque sandboxed frames and attaches nothing", async () => {
  const { page, app } = await openPanel();
  await choose(page, app, "screen/alpha/v2");
  await shown(page, app, [2]);
  await click(page, app, "#compare");
  const drafts = await shown(page, app, [1, 2]);

  expect(await page.evaluate(app, "self.origin")).toBe("null");
  expect(await Promise.all(drafts.map((draft) => page.evaluate(draft, "self.origin")))).toEqual(["null", "null"]);
  const sandboxes: Array<string | null> = await page.evaluate(app, `${VISIBLE_FRAMES}.map((f) => f.getAttribute('sandbox'))`);
  expect(sandboxes).toEqual(["allow-scripts", "allow-scripts"]);

  const requested = (await page.sent("tools/call")).filter(({ params }) => params!.name === "design_studio_preview").map(({ params }) => params!.arguments);
  for (const version of [1, 2]) expect(requested).toContainEqual({ target: "screen", draft: "alpha", version });
  await Bun.sleep(QUIET);
  expect(await page.sent("ui/update-model-context")).toEqual([]);
  expect(page.errors).toEqual([]);
}, TIMEOUT);

test.skipIf(!chrome)("Refresh lists a revision written after the panel opened and attaches nothing", async () => {
  const { page, app } = await openPanel();
  const options = `[...document.querySelectorAll('#revision option')].map((o) => o.value).filter(Boolean)`;
  expect(await page.evaluate(app, options)).not.toContain("screen/alpha/v3");
  const [original] = await shown(page, app, [2]);
  await click(page, app, "#refresh");
  await page.until("a recoverable refresh error", () => page.evaluate(app, `document.querySelector('#status').textContent.includes('Could not load')`));
  expect(await shown(page, app, [2])).toEqual([original!]);
  await click(page, app, "#refresh");
  await page.until("v3 in the list", async () => (await page.evaluate(app, options)).includes("screen/alpha/v3"));
  await shown(page, app, [3]);
  await Bun.sleep(QUIET);
  expect(await page.sent("ui/update-model-context")).toEqual([]);
  expect(page.errors).toEqual([]);
}, TIMEOUT);
