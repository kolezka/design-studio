// Where the chat sits: an open column on the left, or collapsed into a floating console over
// the preview. Below 1024px the column and the preview are Chat and Preview tabs, and the
// Preview tab carries the same console. The composer is one set of elements moved between them.
import { byId, onClick } from "../dom";

const NARROW = "(max-width: 1023px)";

export interface ShellHandlers {
  /** The chat column became visible or hidden: unread replies are read once it shows. */
  onChatVisibility(visible: boolean): void;
}

export class WorkspaceShell {
  private collapsed: boolean;
  private tab: "chat" | "preview" = "preview";
  private readonly narrow = matchMedia(NARROW);
  private readonly root = byId("workspace");
  private readonly inspector = byId("inspector");
  private readonly context = document.querySelector<HTMLElement>("#inspector .chat-context")!;
  private readonly compose = document.querySelector<HTMLElement>("#inspector .chat-compose")!;
  /** Copy and the last send failure go with the composer: a failed send needs Retry or Copy at hand. */
  private readonly extras = [byId("copyBox"), byId("sendFailure")];
  private readonly slot = byId("consoleSlot");
  private readonly dock = byId("consoleDock");

  constructor(
    private readonly storageKey: string,
    private readonly handlers: ShellHandlers,
  ) {
    this.collapsed = readFlag(storageKey);
    onClick("chatToggle", () => (this.chatVisible ? this.collapse() : this.expand()));
    onClick("consoleExpand", () => this.expand());
    onClick("tabChat", () => this.showTab("chat"));
    onClick("tabPreview", () => this.showTab("preview"));
    this.narrow.addEventListener("change", () => this.apply());
  }

  /** The column (or Chat tab) is on screen, so the log is readable. */
  get chatVisible(): boolean {
    return this.narrow.matches ? this.tab === "chat" : !this.collapsed;
  }

  get isNarrow(): boolean {
    return this.narrow.matches;
  }

  /** Shows the chat column, or the Chat tab on a narrow screen. */
  expand(): void {
    if (this.narrow.matches) return this.showTab("chat");
    this.collapsed = false;
    writeFlag(this.storageKey, false);
    this.apply();
  }

  collapse(): void {
    if (this.narrow.matches) return this.showTab("preview");
    this.collapsed = true;
    writeFlag(this.storageKey, true);
    this.apply();
  }

  showTab(tab: "chat" | "preview"): void {
    this.tab = tab;
    this.apply();
  }

  /** Brings the composer to wherever the user can type now, and keeps the focus in it. */
  apply(): void {
    const visible = this.chatVisible;
    this.root.dataset.chat = this.collapsed ? "collapsed" : "open";
    this.root.dataset.tab = this.tab;
    // `#inspector` stands for the column: hidden while collapsed, as the old dock was when closed.
    this.inspector.hidden = !visible;
    const toggle = byId("chatToggle");
    toggle.setAttribute("aria-expanded", String(visible));
    byId("tabChat").setAttribute("aria-selected", String(this.tab === "chat"));
    byId("tabPreview").setAttribute("aria-selected", String(this.tab === "preview"));
    this.dock.hidden = visible;
    this.place(visible);
    this.handlers.onChatVisibility(visible);
  }

  /** Puts the composer back in the chat panel while it is shown elsewhere, as in the full preview. */
  holdComposer(): void {
    this.place(true);
  }

  private place(inColumn: boolean): void {
    const focused = document.activeElement;
    const log = byId("chatLog");
    if (inColumn) {
      if (this.context.parentElement !== this.inspector) log.after(this.context);
      if (this.compose.parentElement !== this.inspector) this.context.after(this.compose);
      if (this.extras[0]!.parentElement !== this.inspector) this.compose.after(...this.extras);
    } else if (this.context.parentElement !== this.slot) {
      this.slot.append(this.context, this.compose, ...this.extras);
    }
    if (focused instanceof HTMLElement && focused !== document.activeElement && focused.isConnected) focused.focus({ preventScroll: true });
  }
}

function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === "collapsed";
  } catch {
    return false;
  }
}

function writeFlag(key: string, collapsed: boolean): void {
  try {
    // A per-browser preference: the column opens again when storage is refused.
    localStorage.setItem(key, collapsed ? "collapsed" : "open");
  } catch {}
}
