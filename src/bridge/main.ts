// Runs inside every draft the canvas shows. While select mode is on, it turns clicks,
// dragged boxes and key presses into selection messages for the canvas page, and
// keeps them from reaching the draft's own handlers.
//
// The server bundles this file and inserts it at the top of the draft.
import { isRecord } from "../shared/guards";
import { type EscapeMessage, MESSAGE, NONCE_PARAM, type ReadyMessage, type Rect, type SelectedItem, type SelectionMessage, type SelectionRectMessage } from "../shared/protocol";
import { BoxDrag, elementsInside } from "./box-drag";
import { Highlighter } from "./highlighter";
import { selectorFor } from "./selector";

const MAX_TEXT = 200;
const MAX_ITEM_TEXT = 120;
const MAX_ITEMS = 20;

// MCP previews use srcdoc, which has no query string. Each new frame has its own name.
const embedded = location.href === "about:srcdoc";
const nonce = embedded ? window.name : new URLSearchParams(location.search).get(NONCE_PARAM);
const highlighter = new Highlighter();
const boxDrag = new BoxDrag();
let selecting = false;
/** The elements last reported, kept to report where they are after a scroll. */
let picked: Element[] = [];
let rectFrame = 0;
/** False after a pointer press, so the focus it causes is not reported a second time. */
let focusCameFromKeyboard = true;

// A sandboxed draft cannot name its parent's origin, and the canvas checks the nonce.
function post(message: ReadyMessage | SelectionMessage | SelectionRectMessage | EscapeMessage, transfer: Transferable[] = []): void {
  window.parent.postMessage(message, "*", transfer);
}

function textOf(element: Element): string {
  return (element.textContent ?? "").trim();
}

function describe(element: Element, maxText: number): SelectedItem {
  return { selector: selectorFor(element), text: textOf(element).slice(0, maxText) };
}

function elementOf(target: EventTarget | null | undefined): Element | null {
  if (target instanceof Element) return target;
  return target instanceof Node ? target.parentElement : null;
}

/** The innermost element an event hit, looking into open shadow roots. */
function elementUnder(event: Event): Element | undefined {
  return event.composedPath().find((node): node is Element => node instanceof Element);
}

/** The box around `elements` in this viewport, or undefined when none has a size. */
function rectOf(elements: Element[]): Rect | undefined {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const element of elements) {
    const box = element.getBoundingClientRect();
    if (!box.width && !box.height) continue;
    left = Math.min(left, box.left);
    top = Math.min(top, box.top);
    right = Math.max(right, box.right);
    bottom = Math.max(bottom, box.bottom);
  }
  return left === Infinity ? undefined : { x: left, y: top, width: right - left, height: bottom - top };
}

function report(target: EventTarget | null | undefined, fromContextMenu = false): void {
  const element = elementOf(target);
  if (!element) return;
  picked = [element];
  const rect = rectOf(picked);
  post({ type: MESSAGE.selection, context: fromContextMenu, nonce, ...describe(element, MAX_TEXT), ...(rect ? { rect } : {}) });
}

/** After a scroll or resize, says once per frame where the picked elements are now. */
function reportRect(): void {
  if (!picked.length || rectFrame) return;
  rectFrame = requestAnimationFrame(() => {
    rectFrame = 0;
    post({ type: MESSAGE.selectionRect, nonce, rect: rectOf(picked.filter((element) => element.isConnected)) ?? null });
  });
}
document.addEventListener("scroll", reportRect, { capture: true, passive: true });
window.addEventListener("resize", reportRect, { passive: true });

function reportBox(elements: Element[]): void {
  const [first] = elements;
  if (!first) return;
  if (elements.length === 1) {
    highlighter.show(first, false);
    report(first);
    return;
  }
  picked = elements;
  const rect = rectOf(elements);
  post({
    type: MESSAGE.selection,
    context: false,
    nonce,
    selector: `${elements.length} elements`,
    text: elements.map(textOf).filter(Boolean).join(" · ").slice(0, MAX_TEXT),
    items: elements.map((element) => describe(element, MAX_ITEM_TEXT)),
    ...(rect ? { rect } : {}),
  });
}

// ---- instructions from the canvas

window.addEventListener("message", (event) => {
  if (event.source !== window.parent || !isRecord(event.data)) return;
  const { type, enabled, x, y, theme } = event.data;
  if (type === MESSAGE.theme && (theme === "light" || theme === "dark")) {
    applyTheme(theme);
  } else if (type === MESSAGE.selectMode && typeof enabled === "boolean") {
    selecting = enabled;
    if (!selecting) highlighter.clear();
  } else if (type === MESSAGE.selectAt && selecting && typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)) {
    // The canvas caught a press that the browser did not route into this frame.
    const element = document.elementFromPoint(x, y);
    if (element) {
      highlighter.show(element, false);
      report(element);
    }
  }
});

/**
 * The draft contract themes a draft with a `dark` class on the root element, set from
 * `?theme=`. Toggling that class restyles the page in place, without a reload.
 */
function applyTheme(theme: "light" | "dark"): void {
  document.documentElement.classList.toggle("dark", theme === "dark");
}

// Ready means parsed and painted, not loaded: slow images or fonts must not leave
// the draft clickable while the canvas believes selection is on. Hiding the page can
// suspend the frame chain, so it restarts on return and posts once per load.
function announceReady(): void {
  let first = 0;
  let second = 0;
  const arm = () => {
    cancelAnimationFrame(first);
    cancelAnimationFrame(second);
    if (document.hidden) return;
    first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => {
        if (document.hidden) return;
        document.removeEventListener("visibilitychange", arm);
        // The port stays with this document: a later document in the same frame cannot answer on it.
        const channel = new MessageChannel();
        channel.port1.onmessage = (event) => {
          if (isRecord(event.data) && event.data.type === MESSAGE.ready) channel.port1.postMessage({ type: MESSAGE.ready, nonce, id: event.data.id });
        };
        post({ type: MESSAGE.ready, nonce }, [channel.port2]);
      });
    });
  };
  document.addEventListener("visibilitychange", arm);
  arm();
}
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", announceReady, { once: true });
else announceReady();

// ---- pointer

// Everything listens in the capture phase, ahead of the draft's own handlers.
const CAPTURE = true;

document.addEventListener(
  "pointerdown",
  (event) => {
    focusCameFromKeyboard = false;
    boxDrag.reset();
    if (selecting && event.button === 0 && event.isPrimary) boxDrag.press(event);
  },
  CAPTURE,
);

document.addEventListener(
  "pointermove",
  (event) => {
    if (!boxDrag.move(event)) return;
    event.preventDefault();
    highlighter.clear();
  },
  CAPTURE,
);

function finishBox(): void {
  const rect = boxDrag.release();
  if (rect && selecting) reportBox(elementsInside(rect, MAX_ITEMS));
}

document.addEventListener("pointerup", finishBox, CAPTURE);
document.addEventListener(
  "pointercancel",
  () => {
    boxDrag.reset();
    finishBox();
  },
  CAPTURE,
);

// Native text selection would paint over the box while dragging.
document.addEventListener(
  "selectstart",
  (event) => {
    if (selecting) event.preventDefault();
  },
  CAPTURE,
);

document.addEventListener(
  "pointerover",
  (event) => {
    if (selecting && !boxDrag.isPressed) highlighter.show(elementUnder(event), false);
  },
  CAPTURE,
);

document.addEventListener(
  "pointerout",
  (event) => {
    // No related target means the pointer left the draft altogether.
    if (selecting && !event.relatedTarget) highlighter.clear();
  },
  CAPTURE,
);

document.addEventListener(
  "click",
  (event) => {
    if (!selecting) {
      // In srcdoc even a hash link can navigate to the host URL and lose the preview.
      if (!embedded) return;
      const href = elementUnder(event)?.closest("a[href]")?.getAttribute("href");
      if (href == null) return;
      event.preventDefault();
      if (href.startsWith("#")) document.getElementById(href.slice(1))?.scrollIntoView();
      return;
    }
    silence(event);
    if (!boxDrag.swallowClick()) report(elementUnder(event));
  },
  CAPTURE,
);

// A right-click selects even when select mode is off: it is how a draft is picked for editing.
document.addEventListener(
  "contextmenu",
  (event) => {
    silence(event);
    report(elementUnder(event), true);
  },
  CAPTURE,
);

// ---- keyboard

document.addEventListener(
  "focusin",
  (event) => {
    if (selecting && focusCameFromKeyboard) report(event.target);
  },
  CAPTURE,
);

document.addEventListener(
  "keydown",
  (event) => {
    focusCameFromKeyboard = true;
    if (!selecting) return;
    if (event.key === "Escape") {
      highlighter.clear();
      // The canvas's own Escape handler never sees a key pressed in here.
      post({ type: MESSAGE.escape, nonce });
    } else if (event.key.startsWith("Arrow")) {
      silence(event);
      const next = neighbour(highlighter.current ?? startingPoint(event), event.key);
      if (next && next !== document.documentElement) {
        highlighter.show(next);
        report(next);
      }
    } else if (event.key === "Enter" || event.key === " ") {
      silence(event);
      const target = highlighter.current ?? event.target;
      if (target instanceof Element) highlighter.show(target);
      report(target);
    }
  },
  CAPTURE,
);

/** Arrow keys walk the document tree: up to the parent, down to the first child, sideways to siblings. */
function neighbour(element: Element, key: string): Element | null {
  if (key === "ArrowUp") return element.parentElement;
  if (key === "ArrowDown") return element.firstElementChild;
  return key === "ArrowLeft" ? element.previousElementSibling : element.nextElementSibling;
}

function startingPoint(event: KeyboardEvent): Element {
  return event.target instanceof Element ? event.target : document.body;
}

/** Keeps an event from the draft's handlers and from its default action. */
function silence(event: Event): void {
  event.preventDefault();
  event.stopImmediatePropagation();
}
