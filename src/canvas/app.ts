// Ties the canvas together: which version the request is about, which preview is in
// select mode, what the agent is writing, and what a live update does to all of them.
import type { WritingDraft } from "../shared/activity";
import type { CanvasBootstrap, Theme } from "../shared/bootstrap";
import type { ChatMessage } from "../shared/chat";
import { type PreviewSize, titleOf } from "./card";
import { byId, onClick } from "./dom";
import { FullPreview } from "./full-preview";
import { GraphView } from "./graph-view";
import { buildGraph } from "./graph/build";
import { compareGraphs } from "./graph/changes";
import { withPending } from "./graph/pending";
import type { VersionNode } from "./graph/types";
import { versionKey } from "./graph/types";
import { Header } from "./header";
import { Inspector } from "./inspector";
import { followDrafts } from "./live-updates";
import { Previews, selectAtPagePoint, setSelectMode } from "./previews";
import { readDraftMessage, requestText, type Selection } from "./request";
import { Session } from "./session";
import { Viewport } from "./viewport";

/** Origin of a document in a sandboxed frame without `allow-same-origin`. */
const SANDBOXED_ORIGIN = "null";
/** A rewritten draft that never reports ready is shown anyway after this long. */
const SWAP_TIMEOUT_MS = 5000;
/**
 * After the agent's write ends, a new version keeps its placeholder until the file shows up
 * in the draft list, so the card does not vanish and reappear between the two events.
 */
const LINGER_MS = 3000;

export class CanvasApp {
  private nodes: VersionNode[] = [];
  /** The server's draft list as last received. */
  private targets: unknown[];
  private writing: WritingDraft[] = [];
  /** Writes that just ended, by version key, with the time they ended. */
  private readonly lingering = new Map<string, { item: WritingDraft; ended: number }>();
  private pendingKeys: ReadonlySet<string> = new Set();
  private drawn = false;
  /** Key of the version the request is about. */
  private editedKey: string | null = null;
  private selection: Selection | null = null;
  /** The preview in which clicks select elements instead of reaching the draft. */
  private selectingIn: HTMLIFrameElement | null = null;

  private readonly header: Header;
  private readonly previews: Previews;
  private readonly viewport = new Viewport();
  private readonly graph: GraphView;
  private readonly fullPreview: FullPreview;
  private readonly session: Session;
  private readonly inspector = new Inspector({
    onDescribe: () => this.showRequest(),
    onClose: () => this.closeInspector(),
    onSend: (description, id) => this.sendPrompt(description, id),
  });

  constructor(private readonly bootstrap: CanvasBootstrap) {
    this.targets = bootstrap.targets;
    this.session = new Session(bootstrap.promptToken);
    this.header = new Header(bootstrap, {
      onTheme: (theme) => this.setTheme(theme),
      onSize: (size) => this.setSize(size),
    });
    const preview = { width: bootstrap.width, height: bootstrap.height };
    this.previews = new Previews(this.header.currentTheme);
    this.graph = new GraphView({
      preview,
      openPreview: (node, pending) => {
        const frame = this.previews.create();
        this.keepSelectingAcrossLoads(frame);
        // A version still being written has no file yet; it loads once the file is there.
        if (!pending) this.previews.load(frame, node);
        return frame;
      },
      actionsFor: (key) => ({
        selectElement: () =>
          this.withNode(key, (node) => {
            const frame = this.graph.frameOf(key);
            if (frame) this.startSelecting(node, frame);
          }),
        openFullPreview: () => this.withNode(key, (node) => this.openFullPreview(node)),
      }),
    });
    this.fullPreview = new FullPreview(preview, {
      onToggleSelecting: () => this.toggleSelectingInFullPreview(),
      onClosed: () => this.leaveFullPreview(),
    });
    this.keepSelectingAcrossLoads(this.fullPreview.frame);
  }

  start(): void {
    this.refresh();
    onClick("fit", () => this.fit());
    onClick("fitTop", () => this.fit());
    window.addEventListener("message", (event) => this.receive(event));
    document.addEventListener("pointerdown", (event) => this.forwardPress(event), true);
    // `?static` gives tests a page that never changes under them.
    if (new URLSearchParams(location.search).has("static")) return;
    followDrafts(this.bootstrap.root, {
      onDrafts: (targets) => {
        this.targets = targets;
        this.refresh();
      },
      onActivity: (writing) => this.setWriting(writing),
      onChat: (message) => this.receiveChat(message),
    }, this.bootstrap.promptToken);
    void this.session.state().then(({ transport, messages }) => {
      this.inspector.setTransport(transport);
      for (const message of messages) this.inspector.receive(message);
    });
  }

  // ---- the graph

  /** Rebuilds the graph from the draft list and the agent's writes, and brings the canvas in line. */
  private refresh(): void {
    const now = Date.now();
    for (const [key, { ended }] of this.lingering) if (now - ended > LINGER_MS) this.lingering.delete(key);
    const active = [...this.writing, ...[...this.lingering.values()].map(({ item }) => item)];
    const merged = withPending(this.targets, active);
    const previouslyPending = this.pendingKeys;
    this.pendingKeys = merged.pending;
    const nodes = buildGraph(merged.targets);
    const changes = compareGraphs(this.nodes, nodes);
    // A selector picked in the old content may not match the new one.
    if (this.editedKey !== null && changes.stalePreviews.has(this.editedKey) && !previouslyPending.has(this.editedKey)) this.selection = null;
    this.previews.expire();
    this.graph.setWork(merged.pending, merged.writing);

    const remaining = new Set(nodes.map((node) => node.key));
    for (const key of this.graph.keys()) {
      if (!remaining.has(key)) this.forget(key);
    }
    // The first drawing is the canvas opening, not an update: nothing in it is "new".
    const firstDrawing = !this.drawn;
    this.drawn = true;
    this.nodes = nodes;
    if (firstDrawing) this.graph.show(nodes);
    else this.graph.show(nodes, changes.addedNodes, changes.addedEdges);
    this.withNode(this.fullPreview.key, (node) => this.fullPreview.setTitle(fullTitle(node)));
    this.graph.markSelected(this.editedKey);
    this.showRequest();

    for (const node of nodes) {
      if (!changes.stalePreviews.has(node.key) || merged.pending.has(node.key)) continue;
      // Only cards that were on screen before need a new frame; new cards loaded theirs in `show`.
      if (!changes.addedNodes.has(node.key)) this.swapPreview(node);
      if (this.fullPreview.isOpen && this.fullPreview.key === node.key) this.previews.reload(this.fullPreview.frame, node, changes.rewritten.has(node.key));
    }
    // A new placeholder off screen is brought into view, so the user sees the agent start.
    for (const key of merged.pending) {
      const box = firstDrawing || previouslyPending.has(key) ? undefined : this.graph.boxOf(key);
      if (box) this.viewport.reveal(box);
    }
  }

  private setWriting(writing: WritingDraft[]): void {
    const now = Date.now();
    const still = new Set(writing.map(keyOf));
    for (const item of this.writing) if (!still.has(keyOf(item))) this.lingering.set(keyOf(item), { item, ended: now });
    for (const key of still) this.lingering.delete(key);
    this.writing = writing;
    this.refresh();
    if (this.lingering.size) setTimeout(() => this.refresh(), LINGER_MS + 50);
  }

  /** Drops whatever still points at a version that is about to leave the canvas. */
  private forget(key: string): void {
    if (this.selectingIn === this.graph.frameOf(key) || this.selectingIn === this.graph.stagedFrame(key)) this.stopSelecting();
    if (this.editedKey === key) {
      this.editedKey = null;
      this.selection = null;
    }
    if (this.fullPreview.isOpen && this.fullPreview.key === key) this.fullPreview.close();
  }

  /**
   * Loads a rewritten version into a second frame behind the one on show, and swaps them
   * once the new one has painted. The old picture stays until then: no blank flash.
   */
  private swapPreview(node: VersionNode): void {
    const frame = this.previews.create();
    frame.loading = "eager";
    this.keepSelectingAcrossLoads(frame);
    this.graph.stage(node.key, frame);
    this.previews.load(frame, node);
    setTimeout(() => {
      if (this.graph.stagedFrame(node.key) === frame) this.commitPreview(node.key);
    }, SWAP_TIMEOUT_MS);
  }

  private commitPreview(key: string): void {
    const swap = this.graph.commit(key);
    if (!swap) return;
    if (this.selectingIn === swap.from) {
      this.selectingIn = swap.to;
      setSelectMode(swap.to, true);
    }
  }

  private fit(): void {
    const bounds = this.graph.bounds();
    if (bounds) this.viewport.fit(bounds);
  }

  // ---- theme and size, changed in place

  private setTheme(theme: Theme): void {
    this.previews.setTheme(theme, [...this.graph.frames(), this.fullPreview.frame]);
  }

  private setSize(size: PreviewSize): void {
    this.graph.setPreviewSize(size);
    this.fullPreview.setSize(size);
  }

  // ---- the request and the chat

  private edit(node: VersionNode): void {
    if (this.editedKey !== node.key) this.inspector.forgetDescription();
    this.editedKey = node.key;
  }

  private showRequest(): void {
    this.inspector.show(this.nodeAt(this.editedKey), this.selection);
  }

  private closeInspector(): void {
    this.stopSelecting();
    this.inspector.close();
    if (this.fullPreview.isOpen) this.fullPreview.showSelecting(false);
  }

  private async sendPrompt(description: string, id: string): Promise<string | null> {
    const node = this.nodeAt(this.editedKey);
    if (!node) return "Pick a draft first.";
    const result = await this.session.send({
      id,
      text: requestText(node, this.selection, description),
      context: { target: node.target, draft: node.id, version: node.version },
    });
    if (!result.ok) return result.error;
    this.inspector.setTransport(result.transport);
    return null;
  }

  private receiveChat(message: ChatMessage): void {
    // Anything arriving over the event stream came through the channel.
    this.inspector.setTransport("channel");
    this.inspector.receive(message);
  }

  // ---- select mode

  private startSelecting(node: VersionNode, frame: HTMLIFrameElement): void {
    this.stopSelecting();
    if (frame !== this.fullPreview.frame) {
      const box = this.graph.boxOf(node.key);
      if (box) this.viewport.bringIntoView(box);
    }
    this.edit(node);
    this.selection = null;
    this.selectingIn = frame;
    this.inspector.open();
    setSelectMode(frame, true);
    this.showRequest();
    this.graph.markSelected(this.editedKey);
    this.inspector.focusDescription();
  }

  private stopSelecting(): void {
    setSelectMode(this.selectingIn, false);
    this.selectingIn = null;
  }

  /** A document that has just loaded starts with selection off, so it is told again. */
  private keepSelectingAcrossLoads(frame: HTMLIFrameElement): void {
    frame.addEventListener("load", () => {
      if (this.selectingIn === frame) setSelectMode(frame, true);
    });
  }

  /**
   * A press on a freshly loaded sandboxed frame can land on the iframe element in
   * this page instead of inside the draft, and no click follows. Pass it on.
   */
  private forwardPress(event: PointerEvent): void {
    const frame = this.selectingIn;
    if (frame && event.target === frame) selectAtPagePoint(frame, event.clientX, event.clientY);
  }

  // ---- the full preview

  private openFullPreview(node: VersionNode): void {
    this.stopSelecting();
    this.edit(node);
    this.selection = null;
    this.graph.markSelected(this.editedKey);
    this.showRequest();
    this.previews.load(this.fullPreview.frame, node);
    // The editor stays out of the way until the user picks something.
    this.inspector.moveInto(this.fullPreview.body);
    this.inspector.close();
    this.selectingIn = this.fullPreview.frame;
    this.fullPreview.open(node.key, fullTitle(node));
  }

  private toggleSelectingInFullPreview(): void {
    if (this.selectingIn === this.fullPreview.frame) {
      this.stopSelecting();
      this.fullPreview.showSelecting(false);
      return;
    }
    this.withNode(this.fullPreview.key, (node) => {
      this.startSelecting(node, this.fullPreview.frame);
      this.fullPreview.showSelecting(true);
    });
  }

  private leaveFullPreview(): void {
    if (this.selectingIn === this.fullPreview.frame) this.stopSelecting();
    this.inspector.moveInto(byId("canvas"));
  }

  // ---- messages from drafts

  private receive(event: MessageEvent): void {
    if (event.origin !== SANDBOXED_ORIGIN || !event.source) return;
    const stagedKey = this.graph.stagedKeyOf(event.source);
    if (stagedKey !== undefined) {
      this.receiveFromStaged(stagedKey, event.data);
      return;
    }
    const sender = this.previewBehind(event.source);
    if (!sender) return;
    const { frame, node } = sender;
    const message = readDraftMessage(event.data, frame.dataset.nonce);
    if (!message) return;

    if (message.kind === "ready") {
      frame.dataset.ready = frame.dataset.nonce;
      // The address may name a theme the user has since switched away from.
      this.previews.applyTheme(frame);
      if (frame === this.selectingIn) setSelectMode(frame, true);
      return;
    }
    if (message.fromContextMenu) {
      // A right-click picks the draft and the element in one go.
      this.edit(node);
      this.graph.markSelected(this.editedKey);
    } else if (frame !== this.selectingIn || this.editedKey !== node.key) {
      return;
    }
    this.inspector.open();
    this.selection = message.selection;
    this.showRequest();
  }

  /** A staged frame only ever reports that it is ready to be shown. */
  private receiveFromStaged(key: string, data: unknown): void {
    const frame = this.graph.stagedFrame(key);
    if (!frame || readDraftMessage(data, frame.dataset.nonce)?.kind !== "ready") return;
    frame.dataset.ready = frame.dataset.nonce;
    this.previews.applyTheme(frame);
    this.commitPreview(key);
  }

  private previewBehind(source: MessageEventSource): { frame: HTMLIFrameElement; node: VersionNode } | null {
    if (this.fullPreview.isOpen) {
      // The modal covers the cards, so only its draft can be the one the user is using.
      const frame = this.fullPreview.frame;
      const node = this.nodeAt(this.fullPreview.key);
      return node && source === frame.contentWindow ? { frame, node } : null;
    }
    for (const node of this.nodes) {
      const frame = this.graph.frameOf(node.key);
      if (frame && source === frame.contentWindow) return { frame, node };
    }
    return null;
  }

  // ---- lookups

  private nodeAt(key: string | null): VersionNode | undefined {
    return key === null ? undefined : this.nodes.find((node) => node.key === key);
  }

  /** Runs `action` with the version at `key`, unless a live update removed it meanwhile. */
  private withNode(key: string | null, action: (node: VersionNode) => void): void {
    const node = this.nodeAt(key);
    if (node) action(node);
  }
}

function keyOf(item: WritingDraft): string {
  return versionKey(item.target, item.draft, item.version);
}

function fullTitle(node: VersionNode): string {
  return `${titleOf(node)} · v${node.version}`;
}
