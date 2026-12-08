// Draft previews: sandboxed iframes that load a draft version from this server.
import type { Theme } from "../shared/bootstrap";
import { MESSAGE, NONCE_PARAM, type SelectAtMessage, type SelectModeMessage, type ThemeMessage } from "../shared/protocol";
import { animate } from "./dom";
import type { VersionNode } from "./graph/types";
import { freshNonce } from "./nonce";

export class Previews {
  /** Changes on every live update, so a rewritten draft is never served from cache. */
  private generation = 0;

  constructor(private theme: Theme) {}

  get currentTheme(): Theme {
    return this.theme;
  }

  create(): HTMLIFrameElement {
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts");
    frame.loading = "lazy";
    return frame;
  }

  /**
   * Points a frame at a version. Each load gets a new nonce, which the draft echoes in
   * its messages, so anything still in flight from the previous document is ignored.
   */
  load(frame: HTMLIFrameElement, node: VersionNode): void {
    const nonce = freshNonce();
    frame.dataset.nonce = nonce;
    delete frame.dataset.ready;
    const query = new URLSearchParams({ theme: this.theme, refresh: String(this.generation), [NONCE_PARAM]: nonce });
    // Relative to the page, so the canvas also works when served under a path prefix.
    frame.src = `./d/${encodeURIComponent(node.target)}/${encodeURIComponent(node.id)}/v${node.version}.html?${query}`;
  }

  /** Loads the version again in the same frame. `rewritten` fades the new content in once it arrives. */
  reload(frame: HTMLIFrameElement, node: VersionNode, rewritten: boolean): void {
    this.load(frame, node);
    if (!rewritten) return;
    const nonce = frame.dataset.nonce;
    frame.addEventListener(
      "load",
      () => {
        if (frame.dataset.nonce !== nonce) return;
        animate(frame.parentElement, [{ opacity: 0.6 }, { opacity: 1 }], { duration: 400, easing: "ease-out" });
      },
      { once: true },
    );
  }

  /** Restyles open drafts in place. Frames still loading pick the theme up when they report ready. */
  setTheme(theme: Theme, frames: Iterable<HTMLIFrameElement>): void {
    this.theme = theme;
    for (const frame of frames) this.applyTheme(frame);
  }

  /** Tells one draft the current theme; its address may name an older one. */
  applyTheme(frame: HTMLIFrameElement): void {
    send(frame, { type: MESSAGE.theme, theme: this.theme });
  }

  expire(): void {
    this.generation++;
  }
}

export function setSelectMode(frame: HTMLIFrameElement | null, enabled: boolean): void {
  send(frame, { type: MESSAGE.selectMode, enabled });
}

/** Asks a draft to select whatever is under a point given in the canvas page's coordinates. */
export function selectAtPagePoint(frame: HTMLIFrameElement, clientX: number, clientY: number): void {
  const rect = frame.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  // Previews are scaled down, so page pixels are converted to the draft's own.
  send(frame, {
    type: MESSAGE.selectAt,
    x: ((clientX - rect.left) * frame.offsetWidth) / rect.width,
    y: ((clientY - rect.top) * frame.offsetHeight) / rect.height,
  });
}

// A sandboxed draft has an opaque origin, so there is no origin to address it by.
function send(frame: HTMLIFrameElement | null, message: SelectModeMessage | SelectAtMessage | ThemeMessage): void {
  frame?.contentWindow?.postMessage(message, "*");
}
