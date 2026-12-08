// The card of one draft version: heading, live preview, notes and two actions.
import { animate, button, create, part } from "./dom";
import type { VersionNode } from "./graph/types";

export interface Card {
  element: HTMLElement;
  /** The preview on show. A rewritten draft loads into a new frame that replaces this one. */
  frame: HTMLIFrameElement;
}

export interface CardActions {
  selectElement(): void;
  openFullPreview(): void;
}

export interface PreviewSize {
  width: number;
  height: number;
}

/** Width a preview is scaled to: the inside of a card as styled in page.css. */
const PREVIEW_WIDTH = 394;
const SWAP_MS = 220;

export function titleOf(node: VersionNode): string {
  return textOr(node.meta.title, node.id);
}

export function createCard(key: string, frame: HTMLIFrameElement, preview: PreviewSize, actions: CardActions): Card {
  const element = create("article", "node");
  element.dataset.node = key;

  const head = create("div", "node-head");
  const heading = create("div");
  heading.append(create("div", "node-title"), create("div", "node-sub"));
  head.append(create("div", "index"), heading, create("span", "badge"));

  const viewport = create("div", "frame");
  const writing = create("div", "writing");
  writing.setAttribute("aria-hidden", "true");
  writing.append(create("span", "writing-dot"), create("span", "writing-label", "Agent is writing…"));
  viewport.append(frame, writing);

  const footer = create("div", "node-footer");
  footer.append(button("Select element", actions.selectElement), create("span", "spacer"), button("Full preview", actions.openFullPreview));

  element.append(head, viewport, create("div", "node-info"), footer);
  const card = { element, frame };
  sizeCard(card, preview);
  return card;
}

/** Fits the preview to a size without reloading it: the draft reflows at the new width. */
export function sizeCard(card: Card, preview: PreviewSize): void {
  part(card.element, ".frame").style.aspectRatio = `${preview.width} / ${preview.height}`;
  for (const frame of card.element.querySelectorAll<HTMLIFrameElement>(".frame iframe")) sizeFrame(frame, preview);
}

function sizeFrame(frame: HTMLIFrameElement, preview: PreviewSize): void {
  frame.style.width = `${preview.width}px`;
  frame.style.height = `${preview.height}px`;
  frame.style.transform = `scale(${PREVIEW_WIDTH / preview.width})`;
}

/**
 * Shows whether the agent is working on this version. `pending` means the file does not
 * exist yet: the card is a placeholder. `writing` means a write to it is in progress.
 */
export function showWork(card: Card, { pending, writing }: { pending: boolean; writing: boolean }): void {
  card.element.classList.toggle("pending", pending);
  card.element.classList.toggle("working", writing);
  part(card.element, ".writing-label").textContent = pending ? "Agent is writing this version…" : "Agent is updating…";
}

/** Puts a frame that is still loading under the current one, out of sight. */
export function stageFrame(card: Card, frame: HTMLIFrameElement, preview: PreviewSize): void {
  sizeFrame(frame, preview);
  frame.classList.add("staged");
  card.frame.after(frame);
}

/** Shows a staged frame in place of the current one, with a short cross-fade instead of a blank flash. */
export function commitFrame(card: Card, frame: HTMLIFrameElement): HTMLIFrameElement {
  const old = card.frame;
  card.frame = frame;
  frame.classList.remove("staged");
  frame.title = old.title;
  animate(frame, [{ opacity: 0 }, { opacity: 1 }], { duration: SWAP_MS, easing: "ease-out" });
  // Removed after the fade, so the old picture stays underneath until the new one covers it.
  setTimeout(() => old.remove(), matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : SWAP_MS);
  return old;
}

/** Writes everything on a card that comes from the draft's metadata. */
export function describeCard(card: Card, node: VersionNode, position: number): void {
  const title = titleOf(node);
  setText(card, ".index", String(position).padStart(2, "0"));
  setText(card, ".node-title", title);
  setText(card, ".node-sub", `View: ${node.target} / ${node.id} / v${node.version}`);
  setText(card, ".badge", textOr(node.meta.status, "candidate"));
  card.frame.title = `Preview: ${title} v${node.version}`;

  const parent = node.parentKey === null ? "" : node.parentKey + (node.inferred ? " (inferred)" : "");
  const notes: [label: string, value: unknown][] = [
    ...node.variantWarnings.map((warning): [string, unknown] => ["Warning: ", warning]),
    ["", node.meta.direction],
    ["Style: ", node.meta.tokens],
    ["", node.meta.notes],
    ["Metadata error: ", node.metaError],
    ["Warning: ", node.warning],
    ["Parent: ", parent],
  ];
  part(card.element, ".node-info").replaceChildren(
    ...notes.filter(([, value]) => typeof value === "string" && value).map(([label, value]) => create("p", "", label + value)),
  );
}

function setText(card: Card, selector: string, text: string): void {
  part(card.element, selector).textContent = text;
}

function textOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value ? value : fallback;
}
