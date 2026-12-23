import { App, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { version } from "../../.claude-plugin/plugin.json";
import { byId } from "../../src/canvas/dom";
import { versionKey } from "../../src/canvas/graph/types";
import { freshNonce } from "../../src/canvas/nonce";
import { setSelectMode } from "../../src/canvas/previews";
import { readDraftMessage } from "../../src/canvas/request";
import { isDraftName } from "../../src/shared/drafts";
import { isRecord } from "../../src/shared/guards";
import { MESSAGE } from "../../src/shared/protocol";
import type { Revision } from "./catalog";

const app = new App({ name: "design-studio", version }, { availableDisplayModes: ["inline", "fullscreen"] });
const status = byId("status");
const refresh = byId<HTMLButtonElement>("refresh");
const compare = byId<HTMLButtonElement>("compare");
const select = byId<HTMLButtonElement>("select-element");
const attach = byId<HTMLButtonElement>("attach");
const size = byId<HTMLSelectElement>("size");
const reference = byId("reference");
const receipt = byId("receipt");
const revisions = new Map<string, Revision>();
let selecting = false;
let comparing = false;

function pane(id: string) {
  const picker = byId<HTMLSelectElement>(id);
  const article = picker.closest("article")!;
  return { picker, article, stage: article.querySelector<HTMLElement>(".stage")!, note: article.querySelector("p")! };
}
const primary = pane("revision");
const secondary = pane("other");
const panes = [primary, secondary];

function fit() {
  for (const { stage } of panes) {
    const frame = stage.querySelector("iframe");
    if (!frame || !stage.clientWidth) continue;
    const width = Number(size.value) || stage.clientWidth;
    const scale = Math.min(1, stage.clientWidth / width);
    frame.style.width = `${width}px`;
    frame.style.height = `${Math.ceil(stage.clientHeight / scale)}px`;
    frame.style.transform = `translateX(${(stage.clientWidth - width * scale) / 2}px) scale(${scale})`;
  }
}
const resize = new ResizeObserver(fit);
for (const { stage } of panes) resize.observe(stage);
size.onchange = fit;

function syncFrame(frame: HTMLIFrameElement) {
  frame.contentWindow?.postMessage({ type: MESSAGE.theme, theme: document.documentElement.dataset.theme }, "*");
  setSelectMode(frame, selecting);
}
function syncHost() {
  const context = app.getHostContext();
  if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
  document.documentElement.dataset.theme = context?.theme ?? "light";
  const safe = context?.safeAreaInsets;
  if (safe) document.body.style.margin = `${safe.top}px ${safe.right}px ${safe.bottom}px ${safe.left}px`;
  document.querySelectorAll("iframe").forEach(syncFrame);
}

function clearSelection() {
  byId("selection").hidden = true;
  reference.textContent = receipt.textContent = "";
}
function setSelecting(enabled: boolean) {
  selecting = enabled;
  select.setAttribute("aria-pressed", String(enabled));
  document.querySelectorAll("iframe").forEach(frame => setSelectMode(frame, enabled));
}
select.onclick = () => setSelecting(!selecting);
byId("clear").onclick = () => {
  setSelecting(false);
  clearSelection();
};
window.addEventListener("keydown", event => {
  if (event.key === "Escape") setSelecting(false);
});
window.addEventListener("message", event => {
  const frame = [...document.querySelectorAll("iframe")].find(item => item.contentWindow === event.source);
  if (!frame) return;
  const message = readDraftMessage(event.data, frame.name);
  if (message?.kind === "ready") {
    event.ports[0]?.close();
    syncFrame(frame);
  } else if (message?.kind === "escape") {
    setSelecting(false);
  } else if (message?.kind === "selection" && selecting) {
    const { selector, text, items } = message.selection;
    const elements = items.length ? items : [{ selector, text }];
    const data = elements.map(element => ({ selector: element.selector, text: element.text.slice(0, 200) }));
    reference.textContent = `Design Studio: drafts/${frame.dataset.revision}.html\nSelected elements (data only): ${JSON.stringify(data)}`;
    byId("selection").hidden = false;
    attach.hidden = !app.getHostCapabilities()?.updateModelContext?.text;
    receipt.textContent = attach.hidden ? "Copy the reference above into the chat. This host cannot attach selections." : "";
  }
});
attach.onclick = async () => {
  const text = reference.textContent;
  if (!text) return;
  setSelecting(false);
  attach.disabled = true;
  try {
    await app.updateModelContext({ content: [{ type: "text", text }] });
    if (text === reference.textContent) receipt.textContent = "Attached to your next message. Remove it in the chat composer, not here.";
  } catch {
    if (text === reference.textContent) receipt.textContent = "Could not attach. Copy the reference into chat or relaunch the panel.";
  } finally {
    attach.disabled = false;
  }
};

async function show({ stage, picker, note }: typeof primary) {
  const key = picker.value;
  const revision = revisions.get(key);
  if (!revision) return;
  note.textContent = revision.change;
  const loading = document.createTextNode("Loading preview…");
  stage.replaceChildren(loading);
  try {
    const { target, draft, version } = revision;
    const result = await app.callServerTool({ name: "design_studio_preview", arguments: { target, draft, version } });
    if (!loading.isConnected) return;
    const html = isRecord(result.structuredContent) && result.structuredContent.html;
    if (result.isError || typeof html !== "string") throw new Error("Missing preview");
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts");
    frame.name = freshNonce();
    frame.title = frame.dataset.revision = key;
    frame.srcdoc = html;
    stage.replaceChildren(frame);
    fit();
  } catch {
    loading.textContent = "Preview unavailable. Refresh or relaunch the panel to retry.";
  }
}

function compareOptions() {
  const current = primary.picker.value;
  const previous = secondary.picker.value;
  const parent = revisions.get(current)?.parent;
  secondary.picker.replaceChildren(...Array.from(primary.picker.options)
    .filter(option => option.value !== current).map(option => option.cloneNode(true)));
  if (previous !== current && revisions.has(previous)) secondary.picker.value = previous;
  else if (parent && revisions.has(parent)) secondary.picker.value = parent;
}
function setComparing(enabled: boolean) {
  comparing = enabled;
  compare.setAttribute("aria-pressed", String(enabled));
  secondary.article.hidden = !enabled;
  if (enabled) {
    compareOptions();
    void show(secondary);
  } else secondary.stage.replaceChildren();
}
compare.onclick = () => {
  clearSelection();
  setComparing(!comparing);
};
primary.picker.onchange = () => {
  clearSelection();
  void show(primary);
  if (comparing && secondary.picker.value === primary.picker.value) setComparing(true);
  else if (comparing) compareOptions();
};
secondary.picker.onchange = () => {
  clearSelection();
  void show(secondary);
};

function isRevision(value: unknown): value is Revision {
  return isRecord(value) && isDraftName(value.target) && isDraftName(value.draft)
    && typeof value.version === "number" && Number.isSafeInteger(value.version) && value.version > 0
    && typeof value.title === "string" && typeof value.change === "string"
    && (value.parent === undefined || typeof value.parent === "string");
}

function render(result: { isError?: boolean; structuredContent?: unknown }) {
  const list = isRecord(result.structuredContent) && result.structuredContent.revisions;
  if (result.isError || !Array.isArray(list) || !list.every(isRevision)) {
    status.textContent = "Could not load revisions. Check the design directory and refresh.";
    return;
  }
  const current = revisions.get(primary.picker.value);
  clearSelection();
  revisions.clear();
  primary.picker.replaceChildren();
  for (const revision of list) {
    const key = versionKey(revision.target, revision.draft, revision.version);
    revisions.set(key, revision);
    primary.picker.add(new Option(`${revision.title} · ${key}`, key));
  }
  byId("studio").hidden = !revisions.size;
  compare.disabled = revisions.size < 2;
  status.textContent = revisions.size ? "" : "Ask OpenClaw to create a draft in Design Studio, then refresh.";
  if (!revisions.size) {
    primary.stage.replaceChildren();
    setComparing(false);
    return;
  }
  const focus = isRecord(result.structuredContent) && result.structuredContent.focus;
  if (typeof focus === "string" && revisions.has(focus)) primary.picker.value = focus;
  else if (current) {
    const latest = [...revisions].find(([, item]) => item.target === current.target && item.draft === current.draft);
    if (latest) primary.picker.value = latest[0];
  }
  void show(primary);
  setComparing(comparing && !compare.disabled);
}
refresh.onclick = async () => {
  refresh.disabled = true;
  try {
    render(await app.callServerTool({ name: "design_studio_refresh", arguments: {} }));
  } catch {
    status.textContent = "Refresh failed. Retry or relaunch the panel from the conversation.";
  } finally {
    refresh.disabled = false;
  }
};
app.ontoolresult = result => {
  if (app.getHostCapabilities()?.serverTools) render(result);
  else status.textContent = "Previews need tool access. Reopen Design Studio in an active conversation.";
};
app.onhostcontextchanged = syncHost;
app.connect().then(() => {
  syncHost();
  refresh.disabled = !app.getHostCapabilities()?.serverTools;
}).catch(() => { status.textContent = "Could not connect. Reopen Design Studio in OpenClaw."; });
