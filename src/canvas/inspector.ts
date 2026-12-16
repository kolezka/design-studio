import type { WritingDraft } from "../shared/activity";
import { isProjectContext, type ChatMessage, type Transport } from "../shared/chat";
import { announce, button, byId, create, onClick } from "./dom";
import type { VersionNode } from "./graph/types";
import type { PreviewSettings } from "./header";
import type { Selection } from "./request";

export interface CapturedContext {
  node: VersionNode | undefined;
  selection: Selection | null;
  intent: unknown;
  preview?: PreviewSettings;
}

/** A send that another attempt cannot fix, such as an over-limit request: shown without Retry. */
export interface Refusal {
  refused: string;
}

export interface InspectorHandlers {
  onDescribe(): void;
  onClose(): void;
  compose(description: string, context: CapturedContext): string;
  /** Resolves with a delivery error, a refusal, or null once the session has the message. */
  onSend(description: string, id: string, context: CapturedContext): Promise<string | Refusal | null>;
  onDelivered?(context: CapturedContext): void;
}

type Delivery = "sending" | "sent" | "seen" | "failed";
type Draft = { text: string; revision: number; sending: boolean };

const NO_ANSWER_MS = 60_000;

export class Inspector {
  private readonly panel = byId("inspector");
  private readonly summary = byId("selection");
  private readonly scopeChip = byId("chatDraft");
  private readonly description = byId<HTMLTextAreaElement>("description");
  private readonly request = byId<HTMLTextAreaElement>("request");
  private readonly sendButton = byId<HTMLButtonElement>("send");
  private readonly log = byId<HTMLOListElement>("chatLog");
  private readonly status = byId("chatStatus");
  private readonly copyBox = byId<HTMLDetailsElement>("copyBox");
  private readonly selectors = create("details", "chat-selectors");
  private readonly selectorList = create("ul");
  private readonly activity = create("p", "chat-activity");
  private readonly shown = new Map<string, HTMLLIElement>();
  private readonly drafts = new Map<unknown, Map<string, Draft>>();
  private transport: Transport = null;
  private writing: WritingDraft[] = [];
  private context: CapturedContext = { node: undefined, selection: null, intent: null };
  private draft: Draft | undefined;

  constructor(private readonly handlers: InspectorHandlers) {
    this.selectors.append(create("summary", "chat-selectors-label", "Selectors"), this.selectorList);
    this.summary.after(this.selectors);
    this.activity.setAttribute("role", "status");
    this.log.before(this.activity);
    this.log.setAttribute("aria-relevant", "additions text");
    this.description.addEventListener("input", () => {
      if (this.draft) {
        this.draft.text = this.description.value;
        this.draft.revision++;
      }
      this.updateComposer();
      handlers.onDescribe();
    });
    this.description.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
      event.preventDefault();
      void this.send();
    });
    onClick("closeInspector", handlers.onClose);
    onClick("copy", () => void this.copy());
    onClick("send", () => void this.send());
    this.setTransport(null);
    this.show(undefined, null);
  }

  open(): void {
    this.panel.hidden = false;
    this.autosize();
  }

  close(): void {
    this.panel.hidden = true;
  }

  moveInto(parent: Element): void {
    if (this.panel.parentElement !== parent) parent.append(this.panel);
  }

  forgetDescription(): void {
    if (!this.draft) return;
    this.draft.text = "";
    this.draft.revision++;
    this.description.value = "";
    this.updateComposer();
  }

  focusDescription(): void {
    this.description.focus();
  }

  discardIntent(intent: object): void {
    this.drafts.delete(intent);
  }

  show(node: VersionNode | undefined, selection: Selection | null, intent: unknown = null, advance = false, preview?: PreviewSettings): void {
    if (!node) selection = null;
    const selectors = selection ? (selection.items.length > 1 ? selection.items.map((item) => item.selector) : [selection.selector]) : [];
    const key = node?.key ?? "";
    let scopedDrafts = this.drafts.get(intent);
    if (!scopedDrafts) this.drafts.set(intent, scopedDrafts = new Map());
    let draft = scopedDrafts.get(key);
    const previous = this.context.node;
    if (advance && previous && node && previous.key !== key && intent === this.context.intent &&
        this.draft?.text && !draft?.text && !draft?.sending) {
      // Move the draft itself so pending sends still guard its latest edits.
      scopedDrafts.delete(previous.key);
      scopedDrafts.set(key, draft = this.draft);
    }
    if (!draft) scopedDrafts.set(key, draft = { text: "", revision: 0, sending: false });
    if (draft !== this.draft) {
      this.draft = draft;
      this.description.value = draft.text;
    }
    // Replaced, never mutated: a pending send or Retry keeps the object it captured.
    this.context = preview ? { node, selection, intent, preview } : { node, selection, intent };
    this.scopeChip.hidden = false;
    setText(this.scopeChip, scopeLabel(node));
    this.scopeChip.title = node ? locationLabel(node.target, node.id, node.version) : "";
    const selectedText = selection?.text.trim();
    const element = selectors.length > 1
      ? `${selectors.length} elements${selectedText ? ` · ${selectedText}` : ""}`
      : selectedText || "Selected element";
    setText(this.summary, selection ? shorten(element) : "");
    this.summary.hidden = !selection;
    this.summary.title = selection ? element : "";
    this.selectors.hidden = selectors.length === 0;
    const selectorKey = JSON.stringify(selectors);
    if (this.selectors.dataset.key !== selectorKey) {
      this.selectors.open = false;
      this.selectors.dataset.key = selectorKey;
      this.selectorList.replaceChildren(...selectors.map((selector) => {
        const item = create("li");
        item.append(create("code", "", selector));
        return item;
      }));
    }
    this.updateComposer();
    this.showActivity();
  }

  setTransport(transport: Transport): void {
    this.transport = transport;
    setText(this.status, transport === "channel" ? "Connected to Claude Code" : transport === "dsh" ? "Connected to this session" : "No session connected");
    this.status.dataset.state = transport ? "on" : "off";
  }

  setActivity(writing: WritingDraft[]): void {
    this.writing = writing;
    this.showActivity();
  }

  private showActivity(): void {
    const { node } = this.context;
    const names = this.writing
      .filter(({ target, draft }) => !node || (target === node.target && draft === node.id))
      .map(({ target, draft, version }) => locationLabel(target, draft, version));
    setText(this.activity, names.length ? `Agent writing ${names.join(", ")}` : "");
  }

  receive(message: ChatMessage): void {
    if (message.from === "agent") {
      if (!this.shown.has(message.id)) this.append("agent", message.text, message.id);
      const asked = message.replyTo && this.shown.get(message.replyTo);
      if (asked) mark(asked, "seen");
      return;
    }
    const context = message.context;
    const chip = !context ? "" : isProjectContext(context) ? "Project" : locationLabel(context.target, context.draft, context.version);
    const item = this.shown.get(message.id) ?? this.append("user", message.text, message.id, chip);
    if (item.dataset.delivery !== "seen") mark(item, "sent");
  }

  private async send(): Promise<void> {
    const draft = this.draft;
    const text = this.description.value.trim();
    if (!draft || !text || this.sendButton.disabled) return;
    const context = this.context;
    const revision = draft.revision;
    const id = freshId();
    const item = this.append("user", text, id, scopeLabel(context.node));
    const retry = button("Retry", () => void deliver());
    retry.className = "chat-retry";
    retry.hidden = true;
    item.append(retry);
    const deliver = async () => {
      if (draft.sending || confirmed(item)) return;
      draft.sending = true;
      if (this.draft === draft) this.updateComposer();
      mark(item, "sending");
      let error: string | null;
      try {
        const result = await this.handlers.onSend(text, id, context);
        if (result !== null && typeof result === "object") {
          retry.remove();
          error = result.refused;
        } else error = result;
      } catch {
        error = "The message could not be sent.";
      }
      draft.sending = false;
      if (error !== null && !confirmed(item)) {
        mark(item, "failed", error);
        if (this.draft === draft && draft.revision === revision) this.copyBox.open = true;
        announce("Message not sent");
      } else {
        if (item.dataset.delivery === "sending") mark(item, "sent");
        if (draft.revision === revision) {
          draft.text = "";
          draft.revision++;
          if (this.draft === draft) {
            this.description.value = "";
            this.handlers.onDelivered?.(context);
          }
        }
        announce("Message sent to the agent");
        if (this.transport === "channel") {
          setTimeout(() => {
            if (item.dataset.delivery === "sent") mark(item, "sent", "No answer yet. Is Claude Code running with the design-studio channel?");
          }, NO_ANSWER_MS);
        }
      }
      if (this.draft === draft) this.updateComposer();
    };
    await deliver();
  }

  private append(from: "user" | "agent", text: string, id: string, context = ""): HTMLLIElement {
    const nearEnd = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 24;
    const item = create("li", `chat-message from-${from}`);
    item.dataset.id = id;
    if (context) item.append(create("span", "chat-chip", context));
    item.append(create("p", "chat-text", text));
    if (from === "user") item.append(create("span", "chat-delivery"));
    this.log.append(item);
    this.shown.set(id, item);
    this.log.hidden = false;
    if (nearEnd) this.log.scrollTop = this.log.scrollHeight;
    return item;
  }

  private updateComposer(): void {
    const text = this.description.value.trim();
    this.request.value = this.handlers.compose(text, this.context);
    this.sendButton.disabled = !text || !this.request.value || Boolean(this.draft?.sending);
    this.autosize();
  }

  private autosize(): void {
    this.description.style.height = "auto";
    this.description.style.height = `${Math.min(this.description.scrollHeight, 160)}px`;
  }

  private async copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(this.request.value);
      announce("Request copied");
    } catch {
      this.request.focus();
      this.request.select();
      announce("Select and copy the request manually");
    }
  }
}

const DELIVERY_TEXT: Record<Delivery, string> = {
  sending: "Sending…",
  sent: "Sent",
  seen: "Seen by the agent",
  failed: "Not sent",
};

function mark(item: HTMLLIElement, delivery: Delivery, detail = ""): void {
  item.dataset.delivery = delivery;
  const label = item.querySelector<HTMLElement>(".chat-delivery");
  if (label) setText(label, detail ? `${DELIVERY_TEXT[delivery]}: ${detail}` : DELIVERY_TEXT[delivery]);
  const retry = item.querySelector<HTMLButtonElement>(".chat-retry");
  if (retry) {
    if (delivery !== "failed" && label && document.activeElement === retry) {
      label.tabIndex = -1;
      label.focus({ preventScroll: true });
    }
    retry.hidden = delivery !== "failed";
  }
}

function confirmed(item: HTMLLIElement): boolean {
  return item.dataset.delivery === "sent" || item.dataset.delivery === "seen";
}

function setText(element: Node, text: string): void {
  if (element.textContent !== text) element.textContent = text;
}

function locationLabel(target: string, draft: string, version: number): string {
  return `${target}/${draft} · v${version}`;
}

function scopeLabel(node: VersionNode | undefined): string {
  if (!node) return "Project";
  const title = typeof node.meta.title === "string" ? node.meta.title.trim() : "";
  return title ? `${shorten(title)} · v${node.version}` : locationLabel(node.target, node.id, node.version);
}

function shorten(text: string): string {
  return text.length > 100 ? `${text.slice(0, 99)}…` : text;
}

function freshId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
