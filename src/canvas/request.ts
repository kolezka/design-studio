// The change request the user copies into the chat, and the draft messages it is built from.
import { isRecord } from "../shared/guards";
import { MESSAGE, type Rect, type SelectedItem } from "../shared/protocol";
import type { VersionNode } from "./graph/types";

/** What the user picked in a preview. `items` lists the elements of a multi-selection. */
export interface Selection extends SelectedItem {
  items: SelectedItem[];
  /** Where it is in the draft's viewport, when the draft said; display only. */
  rect?: Rect;
}

export type DraftMessage =
  | { kind: "ready" }
  | { kind: "selection"; fromContextMenu: boolean; selection: Selection }
  | { kind: "rect"; rect: Rect | null }
  | { kind: "escape" };

// A draft can post anything. These bounds keep a hostile one from flooding the request.
const MAX_SELECTOR = 1000;
const MAX_TEXT = 2000;
const MAX_ITEMS = 20;
const MAX_ITEM_TEXT = 500;
/** How much selected text the request quotes: enough to recognise the element, not its whole content. */
export const MAX_SELECTED_TEXT = 200;
const MAX_SELECTED_ITEM_TEXT = 80;

export const NO_SELECTION = "No element selected yet. Click an element, drag a box around several, or focus the preview and use arrow keys.";

/** Checks a message from a draft frame. `nonce` is the one the frame was loaded with. */
export function readDraftMessage(data: unknown, nonce: string | undefined): DraftMessage | null {
  if (!nonce || !isRecord(data) || data.nonce !== nonce) return null;
  if (data.type === MESSAGE.ready) return { kind: "ready" };
  if (data.type === MESSAGE.selectionRect) return { kind: "rect", rect: readRect(data.rect) };
  if (data.type === MESSAGE.escape) return { kind: "escape" };
  if (data.type !== MESSAGE.selection || !isItem(data, MAX_TEXT)) return null;
  const items = Array.isArray(data.items) && data.items.length <= MAX_ITEMS ? data.items : [];
  const selection: Selection = {
    selector: data.selector,
    text: data.text,
    items: items.filter((item) => isItem(item, MAX_ITEM_TEXT)).map(({ selector, text }) => ({ selector, text })),
  };
  const rect = readRect(data.rect);
  if (rect) selection.rect = rect;
  return { kind: "selection", fromContextMenu: data.context === true, selection };
}

/** Finite numbers within a generous page size, or null: the canvas only draws it. */
function readRect(value: unknown): Rect | null {
  if (!isRecord(value)) return null;
  const { x, y, width, height } = value;
  const ok = [x, y, width, height].every((n) => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= 100_000);
  return ok && (width as number) >= 0 && (height as number) >= 0 ? { x: x as number, y: y as number, width: width as number, height: height as number } : null;
}

function isItem(value: unknown, maxText: number): value is SelectedItem {
  if (!isRecord(value) || typeof value.selector !== "string" || typeof value.text !== "string") return false;
  return value.selector !== "" && value.selector.length <= MAX_SELECTOR && value.text.length <= maxText;
}

export function describeSelection(selection: Selection | null): string {
  if (!selection) return NO_SELECTION;
  return selection.selector + (selection.text ? ` · ${selection.text}` : "");
}

export function requestText(node: VersionNode | undefined, selection: Selection | null, change: string): string {
  if (!node) return "";
  const lines = [`Please update design draft ${node.target}/${node.id} (v${node.version}).`];
  // The change goes first: a transport that cuts long text then drops selection context, not the request.
  lines.push(`Requested change: ${change}`);
  if (selection && selection.items.length > 1) {
    lines.push("Selected elements:");
    for (const item of selection.items) {
      const text = quote(item.text, MAX_SELECTED_ITEM_TEXT);
      lines.push(`- ${item.selector}${text ? ` (${text})` : ""}`);
    }
  } else if (selection) {
    lines.push(`Selected element: ${selection.selector}`, `Selected text: ${quote(selection.text, MAX_SELECTED_TEXT)}`);
  }
  return lines.join("\n");
}

function quote(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}
