// The chat dock at the bottom of the canvas: what is selected, a message box that sends the
// request straight to the agent session, and the conversation. Copying the request as
// text stays available for sessions the canvas cannot reach.
import type { ChatMessage, Transport } from "../shared/chat";
import { announce, byId, create, onClick } from "./dom";
import type { VersionNode } from "./graph/types";
import { describeSelection, requestText, type Selection } from "./request";

export interface InspectorHandlers {
  /** The user typed in the description. */
  onDescribe(): void;
  onClose(): void;
  /**
   * The user pressed Send. `id` names the message, so the server's echo and the agent's
   * answer can be matched to it. Resolves with an error to show, or null once the session has it.
   */
  onSend(description: string, id: string): Promise<string | null>;
}

type Delivery = "sending" | "sent" | "seen" | "failed";

/** Without an answer by then, the user is told what may be wrong. */
const NO_ANSWER_MS = 60_000;

export class Inspector {
  private readonly panel = byId("inspector");
  private readonly summary = byId("selection");
  private readonly draft = byId("chatDraft");
  private readonly description = byId<HTMLTextAreaElement>("description");
  private readonly request = byId<HTMLTextAreaElement>("request");
  private readonly sendButton = byId<HTMLButtonElement>("send");
  private readonly log = byId<HTMLOListElement>("chatLog");
  private readonly status = byId("chatStatus");
  private readonly copyBox = byId<HTMLDetailsElement>("copyBox");
  private readonly shown = new Map<string, HTMLLIElement>();
  private transport: Transport = null;
  private node: VersionNode | undefined;

  constructor(private readonly handlers: InspectorHandlers) {
    this.description.addEventListener("input", () => {
      this.autosize();
      handlers.onDescribe();
    });
    this.description.addEventListener("keydown", (event) => {
      // Enter sends, Shift+Enter starts a new line, as in a chat.
      if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
      event.preventDefault();
      void this.send();
    });
    onClick("closeInspector", handlers.onClose);
    onClick("copy", () => void this.copy());
    onClick("send", () => void this.send());
    this.setTransport(null);
  }

  open(): void {
    this.panel.hidden = false;
  }

  close(): void {
    this.panel.hidden = true;
  }

  /** The dock sits on the canvas, or inside the full preview while that is open. */
  moveInto(parent: Element): void {
    parent.append(this.panel);
  }

  forgetDescription(): void {
    this.description.value = "";
    this.autosize();
  }

  focusDescription(): void {
    this.description.focus();
  }

  /** Shows the selection and rebuilds the request from it and the description. */
  show(node: VersionNode | undefined, selection: Selection | null): void {
    this.node = node;
    this.draft.textContent = node ? `${node.target}/${node.id} · v${node.version}` : "";
    this.draft.hidden = !node;
    this.summary.textContent = describeSelection(selection);
    this.request.value = requestText(node, selection, this.description.value);
    this.sendButton.disabled = !node;
  }

  setTransport(transport: Transport): void {
    this.transport = transport;
    this.status.textContent = transport === "channel" ? "Connected to Claude Code" : transport === "dsh" ? "Connected to this session" : "No session connected";
    this.status.dataset.state = transport ? "on" : "off";
  }

  /** Adds a message from the server's chat, or updates one this page sent. */
  receive(message: ChatMessage): void {
    if (message.from === "agent") {
      this.append("agent", message.text, message.id);
      const asked = message.replyTo && this.shown.get(message.replyTo);
      if (asked) mark(asked, "seen");
      return;
    }
    const mine = this.shown.get(message.id);
    if (mine) {
      if (mine.dataset.delivery !== "seen") mark(mine, "sent");
      return;
    }
    this.append("user", message.text, message.id);
  }

  private async send(): Promise<void> {
    const text = this.description.value.trim();
    if (!text || !this.node || this.sendButton.disabled) return;
    this.sendButton.disabled = true;
    const id = freshId();
    const item = this.append("user", text, id, this.draft.textContent ?? "");
    mark(item, "sending");
    const error = await this.handlers.onSend(text, id).catch(() => "The message could not be sent.");
    this.sendButton.disabled = !this.node;
    if (error !== null) {
      mark(item, "failed", error);
      // The request is still good: offer it for pasting by hand.
      this.copyBox.open = true;
      announce("Message not sent");
      return;
    }
    if (item.dataset.delivery === "sending") mark(item, "sent");
    this.forgetDescription();
    announce("Message sent to the agent");
    if (this.transport === "channel") {
      setTimeout(() => {
        if (item.dataset.delivery === "sent") mark(item, "sent", "No answer yet. Is Claude Code running with the design-studio channel?");
      }, NO_ANSWER_MS);
    }
  }

  private append(from: "user" | "agent", text: string, id: string, context = ""): HTMLLIElement {
    const item = create("li", `chat-message from-${from}`);
    item.dataset.id = id;
    if (context) item.append(create("span", "chat-chip", context));
    item.append(create("p", "chat-text", text));
    if (from === "user") item.append(create("span", "chat-delivery"));
    this.log.append(item);
    this.shown.set(id, item);
    this.log.hidden = false;
    item.scrollIntoView({ block: "nearest" });
    return item;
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
      // No clipboard access, for example without focus: leave the text ready for Ctrl+C.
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
  const label = item.querySelector(".chat-delivery");
  if (label) label.textContent = detail ? `${DELIVERY_TEXT[delivery]}: ${detail}` : DELIVERY_TEXT[delivery];
}

function freshId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
