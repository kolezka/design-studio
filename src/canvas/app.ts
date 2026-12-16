// Ties the canvas together: which version the request is about, which preview is in
// select mode, what the agent is writing, and what a live update does to all of them.
import type { WritingDraft } from "../shared/activity";
import type { CanvasBootstrap, Theme } from "../shared/bootstrap";
import { MAX_PROMPT, type ChatMessage } from "../shared/chat";
import { type PreviewSize, titleOf } from "./card";
import { announce, byId, onClick } from "./dom";
import { FullPreview } from "./full-preview";
import { GraphView } from "./graph-view";
import { buildGraph } from "./graph/build";
import { compareGraphs } from "./graph/changes";
import { withPending } from "./graph/pending";
import type { VersionNode } from "./graph/types";
import { versionKey } from "./graph/types";
import { Header } from "./header";
import { Inspector, type Refusal } from "./inspector";
import { followDrafts } from "./live-updates";
import { Previews, selectAtPagePoint, setSelectMode } from "./previews";
import { readDraftMessage, type Selection } from "./request";
import { Session } from "./session";
import { Viewport } from "./viewport";
import { buildPrompt, type Captured, type Intent } from "./workspace/actions";
import { chooseEntry, groupVariants, readCreatedAt, type VariantEntry } from "./workspace/model";
import { WorkspaceStore } from "./workspace/store";
import { WorkspaceView } from "./workspace/view";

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
  /** `?view=history` keeps the lineage graph; otherwise the variant workspace. */
  private readonly history = new URLSearchParams(location.search).get("view") === "history";
  private variants: VariantEntry[] = [];
  /** The action the next chat message asks for, until it is sent or cancelled. */
  private intent: Intent = null;
  /** Version and file the current selection was made in. */
  private selectionSource = "";

  private readonly header: Header;
  private readonly previews: Previews;
  private readonly viewport = new Viewport();
  private readonly graph: GraphView;
  private readonly fullPreview: FullPreview;
  private readonly session: Session;
  private readonly inspector = new Inspector({
    onDescribe: () => this.showRequest(),
    onClose: () => this.closeInspector(),
    onSend: (description, id, captured) => this.sendPrompt(description, id, captured as Captured),
    onDelivered: ({ intent }) => {
      if (intent !== null && this.intent === intent) this.setIntent(null);
    },
    // The same builder as Send, so the copied text is exactly what would be sent.
    compose: (description, captured) => buildPrompt(captured as Captured, description)?.text ?? "",
  });
  private readonly store: WorkspaceStore;
  private readonly workspace: WorkspaceView;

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
    this.store = new WorkspaceStore(bootstrap.promptToken, bootstrap.root);
    this.workspace = new WorkspaceView(preview, {
      createFrame: () => {
        const frame = this.previews.create();
        frame.loading = "eager";
        this.keepSelectingAcrossLoads(frame);
        return frame;
      },
      load: (frame, node) => this.previews.load(frame, node),
      onSwap: (from, to) => {
        if (this.selectingIn !== from) return;
        this.selectingIn = to;
        setSelectMode(to, true);
      },
      onShownChange: (advance) => this.shownChanged(advance),
      onIntent: (intent, prefill) => this.startIntent(intent, prefill),
      onToggleChat: () => (byId("inspector").hidden ? this.openChat() : this.closeInspector()),
      onSelectElement: (node, frame) => this.toggleWorkspaceSelecting(node, frame),
      onDone: (key, done) => void this.setDone(key, done),
      onViewed: (key) => this.store.rememberViewed(key),
      onPreviewFailed: (message) => announce(message),
    });
  }

  start(): void {
    if (this.history) {
      const params = new URLSearchParams(location.search);
      params.delete("view");
      byId<HTMLAnchorElement>("workspaceLink").href = `?${params}`;
    } else {
      document.querySelector<HTMLElement>(".layout")!.hidden = true;
      this.workspace.root.hidden = false;
      this.inspector.moveInto(this.workspace.root);
      this.workspace.root.append(byId("status"));
      const params = new URLSearchParams(location.search);
      params.set("view", "history");
      byId<HTMLAnchorElement>("historyLink").href = `?${params}`;
      onClick("cancelIntent", () => {
        this.setIntent(null);
        announce("Action cancelled and draft discarded");
      });
      void this.enterWorkspace();
    }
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
    if (!this.history) {
      this.nodes = nodes;
      this.variants = groupVariants(nodes, readCreatedAt(merged.targets));
      this.workspace.update(this.variants, merged.pending, this.writing);
      this.shownChanged();
      return;
    }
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
    this.inspector.setActivity(writing);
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
    this.previews.setTheme(theme, [...this.graph.frames(), ...this.workspace.frames(), this.fullPreview.frame]);
    this.showRequest();
  }

  private setSize(size: PreviewSize): void {
    this.workspace.setPreviewSize(size);
    this.graph.setPreviewSize(size);
    this.fullPreview.setSize(size);
    this.showRequest();
  }

  // ---- the request and the chat

  private edit(node: VersionNode): void {
    // History keeps a single composer; the workspace retains drafts per revision.
    if (this.history && this.editedKey !== node.key) this.inspector.forgetDescription();
    this.editedKey = node.key;
  }

  private showRequest(advance = false): void {
    if (this.history) {
      this.inspector.show(this.nodeAt(this.editedKey), this.selection, null, false, this.header.currentPreview);
      return;
    }
    // A new variant is about the project, whatever is open in the editor.
    const node = this.intent?.kind === "new-variant" ? undefined : this.workspace.shownNode();
    this.inspector.show(node, node ? this.selection : null, this.intent, advance, this.header.currentPreview);
    const chip = byId("chatIntent");
    chip.hidden = this.intent === null;
    byId("chatIntentText").textContent = intentLabel(this.intent, node);
  }

  private closeInspector(): void {
    this.stopSelecting();
    this.inspector.close();
    byId("chatToggle").setAttribute("aria-expanded", "false");
    this.workspace.setSelecting(false);
    if (this.fullPreview.isOpen) this.fullPreview.showSelecting(false);
  }

  private openChat(): void {
    this.inspector.open();
    byId("chatToggle").setAttribute("aria-expanded", "true");
  }

  /** Builds the prompt from what was captured at Send, so a retry repeats the same action. */
  private async sendPrompt(description: string, id: string, captured: Captured): Promise<string | Refusal | null> {
    const prompt = buildPrompt(captured, description);
    // Neither can succeed on another attempt with the same captured request, so neither offers Retry.
    if (!prompt) return { refused: "Open a view of the variant first." };
    // Copy keeps the whole text; only sending is refused, as the server would refuse it.
    if (prompt.text.length > MAX_PROMPT) return { refused: `The request is ${prompt.text.length} characters; the limit is ${MAX_PROMPT}. Shorten the message.` };
    const result = await this.session.send({ id, ...prompt });
    if (!result.ok) return result.error;
    this.inspector.setTransport(result.transport);
    return null;
  }

  // ---- the workspace

  private async enterWorkspace(): Promise<void> {
    let done = new Set<string>();
    try {
      done = (await this.store.load()).done;
      this.workspace.setDone(done, true);
    } catch (error) {
      // Unknown done state: open as if nothing were done, and say so instead of guessing.
      this.workspace.setDone(done, false, `${(error as Error).message}. Done and Resume are unavailable.`);
    }
    // A variant that is only an activity placeholder is not work to open yet.
    this.workspace.enter(chooseEntry(this.workspace.usableVariants(), done, this.store.lastViewed()));
  }

  private async setDone(key: string, done: boolean): Promise<void> {
    try {
      this.workspace.setDone((await this.store.setDone(key, done)).done, true);
      announce(done ? "Marked done" : "Resumed");
    } catch (error) {
      announce((error as Error).message);
    }
  }

  private startIntent(intent: Intent, prefill: string): void {
    this.setIntent(intent);
    this.openChat();
    const description = byId<HTMLTextAreaElement>("description");
    description.value = prefill;
    description.dispatchEvent(new Event("input"));
    this.inspector.focusDescription();
  }

  private setIntent(intent: Intent): void {
    this.replaceIntent(intent);
    this.showRequest();
  }

  private replaceIntent(intent: Intent): void {
    if (this.intent && this.intent !== intent) this.inspector.discardIntent(this.intent);
    this.intent = intent;
  }

  /** The revision or screen changed: a selection made in other content no longer applies. */
  private shownChanged(advance = false): void {
    const node = this.workspace.shownNode();
    const source = node ? `${node.key}#${String(node.versionHashes[String(node.version)] ?? "")}` : "";
    if (source !== this.selectionSource) {
      this.selection = null;
      this.selectionSource = source;
      if (this.intent?.kind === "restore") this.replaceIntent(null);
    }
    if (this.selectingIn && this.selectingIn !== this.workspace.primaryFrame && this.selectingIn !== this.fullPreview.frame) {
      this.stopSelecting();
      this.workspace.setSelecting(false);
    }
    this.showRequest(advance);
  }

  private toggleWorkspaceSelecting(node: VersionNode, frame: HTMLIFrameElement): void {
    if (this.selectingIn === frame) {
      this.stopSelecting();
      this.workspace.setSelecting(false);
      return;
    }
    this.stopSelecting();
    this.selectingIn = frame;
    this.selectionSource = `${node.key}#${String(node.versionHashes[String(node.version)] ?? "")}`;
    setSelectMode(frame, true);
    this.workspace.setSelecting(true);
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
    // Only a staged workspace frame's ready keeps its port; every other one is closed unused.
    const port = event.ports[0];
    if (event.origin !== SANDBOXED_ORIGIN || !event.source || this.history) port?.close();
    if (event.origin !== SANDBOXED_ORIGIN || !event.source) return;
    if (!this.history) {
      this.receiveInWorkspace(event.source, event.data, port);
      return;
    }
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

  private receiveInWorkspace(source: MessageEventSource, data: unknown, port?: MessagePort): void {
    const staged = this.workspace.stagedFrom(source);
    if (staged) {
      // A second ready in the same attempt is dropped before anything is sent to the frame.
      if (readDraftMessage(data, staged.dataset.nonce)?.kind !== "ready" || !this.workspace.acceptsReady(staged)) return port?.close();
      staged.dataset.ready = staged.dataset.nonce;
      this.previews.applyTheme(staged);
      this.workspace.commit(staged, port);
      return;
    }
    port?.close();
    const sender = this.workspace.previewBehind(source);
    if (!sender) return;
    const { frame } = sender;
    const message = readDraftMessage(data, frame.dataset.nonce);
    if (!message) return;
    if (message.kind === "ready") {
      frame.dataset.ready = frame.dataset.nonce;
      this.previews.applyTheme(frame);
      if (frame === this.selectingIn) setSelectMode(frame, true);
      return;
    }
    // Only the editor's preview takes part in the request; selecting does not open the chat.
    if (frame !== this.workspace.primaryFrame || (frame !== this.selectingIn && !message.fromContextMenu)) return;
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

function intentLabel(intent: Intent, node: VersionNode | undefined): string {
  if (intent?.kind === "new-variant") return intent.first ? "First variant" : "New variant";
  if (intent?.kind === "fork") return node ? `Fork v${node.version} into a new variant` : "Fork";
  if (intent?.kind === "restore") return `Restore v${intent.version} as the next revision`;
  return "";
}

function fullTitle(node: VersionNode): string {
  return `${titleOf(node)} · v${node.version}`;
}
