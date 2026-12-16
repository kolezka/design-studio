// The workspace: an editor for one variant (its views and revisions) and a board of all
// variants. Navigation is the user's: live updates re-render in place and never move focus.
import type { PreviewSize } from "../card";
import { titleOf } from "../card";
import { byId, create, onClick } from "../dom";
import type { WritingDraft } from "../../shared/activity";
import { isRecord } from "../../shared/guards";
import { MESSAGE } from "../../shared/protocol";
import type { VersionNode } from "../graph/types";
import { versionKey } from "../graph/types";
import type { Intent } from "./actions";
import type { Entry, VariantEntry, ViewEntry } from "./model";

export type Screen = "loading" | "editor" | "board" | "empty";

interface Card {
  item: HTMLLIElement;
  open: HTMLButtonElement;
  meta: HTMLElement;
  writing: HTMLElement;
  done: HTMLElement;
  toggle: HTMLButtonElement;
  box: HTMLElement;
}

export interface WorkspaceHandlers {
  createFrame(): HTMLIFrameElement;
  load(frame: HTMLIFrameElement, node: VersionNode): void;
  /** A staged preview replaced the one on show. */
  onSwap(from: HTMLIFrameElement, to: HTMLIFrameElement): void;
  /**
   * The revision on show, or the screen, changed. `advance` is true only when a live update
   * committed a newer revision of the same view while the user followed the latest.
   */
  onShownChange(advance?: boolean): void;
  onIntent(intent: Intent, prefill: string): void;
  onToggleChat(): void;
  onSelectElement(node: VersionNode, frame: HTMLIFrameElement): void;
  onDone(key: string, done: boolean): void;
  onViewed(key: string): void;
  onPreviewFailed(message: string): void;
}

/** A staged draft that has not reported ready this long while visible is retried once, then failed. */
const SWAP_TIMEOUT_MS = 5000;

export class WorkspaceView {
  private variants: VariantEntry[] = [];
  private pending: ReadonlySet<string> = new Set();
  /** Versions the agent is writing now, new or rewritten: the raw activity list. */
  private writing: ReadonlySet<string> = new Set();
  /** A preview that never reported ready; it is not retried until its file changes. */
  private failed = "";
  private screen: Screen = "loading";
  private variantKey: string | null = null;
  private viewKey: string | null = null;
  /** The revision being inspected, or null to follow the latest. */
  private inspected: number | null = null;
  private comparing = false;
  private compareVersion: number | null = null;
  private done: ReadonlySet<string> = new Set();
  /** Finished revisions seen so far, to notice new ones outside the editor's view. */
  private known: ReadonlySet<string> | null = null;
  /** The newest result the user is not looking at, offered instead of jumping to it. */
  private change: { variant: string; view: string; version: number; label: string } | null = null;
  /** The staged preview came from a live update, not from the user's navigation. */
  private stagedAdvance = false;
  /** The staged frame reported ready while the page was hidden; it is shown on return. */
  private stagedReady: HTMLIFrameElement | null = null;
  /** The channel that came with that ready: only the document that reported it holds the other end. */
  private stagedPort: MessagePort | null = null;
  private stageTimer: ReturnType<typeof setTimeout> | undefined;
  /** Bumped on every deadline and cancellation, so a late timer callback cannot act. */
  private stageGeneration = 0;
  private stageListener: (() => void) | null = null;
  private live = false;
  private doneAvailable = false;

  private primary: HTMLIFrameElement | null = null;
  private staged: HTMLIFrameElement | null = null;
  private compareFrame: HTMLIFrameElement | null = null;
  private readonly thumbs = new Map<string, HTMLIFrameElement>();
  /** Board cards are kept, not rebuilt: moving an iframe in the DOM reloads it. */
  private readonly cards = new Map<string, Card>();
  /** The version each live frame shows, for routing messages from drafts. */
  private readonly frameNodes = new Map<HTMLIFrameElement, VersionNode>();
  private readonly resize = new ResizeObserver((entries) => {
    for (const entry of entries) this.scale(entry.target as HTMLElement);
  });

  readonly root = byId("workspace");
  private readonly editor = byId("editor");
  private readonly board = byId("board");
  private readonly empty = byId("workspaceEmpty");
  private readonly error = byId("workspaceError");
  private readonly primaryBox = byId("primaryBox");
  private readonly compareBox = byId("compareBox");
  private readonly compareSelect = byId<HTMLSelectElement>("compareWith");

  constructor(
    private size: PreviewSize,
    private readonly handlers: WorkspaceHandlers,
  ) {
    onClick("boardButton", () => this.go("board"));
    onClick("chatToggle", () => handlers.onToggleChat());
    onClick("newVariant", () => handlers.onIntent({ kind: "new-variant", first: !this.variants.length }, ""));
    onClick("firstVariant", () => handlers.onIntent({ kind: "new-variant", first: !this.variants.length }, ""));
    onClick("viewChange", () => {
      const change = this.change;
      if (!change) return;
      this.inspected = null;
      this.openVariant(change.variant, change.view);
    });
    onClick("forkVariant", () => {
      if (this.shownNode()) handlers.onIntent({ kind: "fork" }, "");
    });
    onClick("doneToggle", () => {
      if (this.variantKey) handlers.onDone(this.variantKey, !this.done.has(this.variantKey));
    });
    onClick("selectElement", () => {
      const node = this.shownNode();
      if (node && this.primary) handlers.onSelectElement(node, this.primary);
    });
    onClick("compareToggle", () => {
      this.comparing = !this.comparing;
      this.compareVersion = null;
      this.render();
    });
    onClick("backToLatest", () => this.inspect(null));
    onClick("restoreRevision", () => {
      const node = this.shownNode();
      const latest = this.activeView() && latestUsable(this.activeView()!, this.pending);
      if (node && latest && node.version !== latest.version) {
        handlers.onIntent({ kind: "restore", version: node.version }, `Restore v${node.version} as the next revision.`);
      }
    });
    this.compareSelect.addEventListener("change", () => {
      this.compareVersion = Number(this.compareSelect.value);
      this.render();
    });
    this.resize.observe(this.primaryBox);
    this.resize.observe(this.compareBox);
  }

  get currentScreen(): Screen {
    return this.screen;
  }

  /**
   * The revision actually on show in the editor. Selection, chat and actions bind to it,
   * not to a revision still loading behind it. Undefined elsewhere.
   */
  shownNode(): VersionNode | undefined {
    const node = this.screen === "editor" && this.primary ? this.frameNodes.get(this.primary) : undefined;
    return node && this.activeView()?.revisions.some((entry) => entry.key === node.key) ? node : undefined;
  }

  /** Variants with at least one finished revision: an activity placeholder alone is not one. */
  usableVariants(): VariantEntry[] {
    return this.variants.filter((variant) => variant.views.some((view) => latestUsable(view, this.pending)));
  }

  /** The revision the user picked, never one the agent is still writing. */
  private targetNode(): VersionNode | undefined {
    const view = this.screen === "editor" ? this.activeView() : undefined;
    if (!view) return undefined;
    const inspected = view.revisions.find((node) => node.version === this.inspected && !this.pending.has(node.key));
    return inspected ?? latestUsable(view, this.pending);
  }

  get hasVariants(): boolean {
    return this.variants.length > 0;
  }

  /** The editor's preview, only while it shows the open view: a leftover picture takes no requests. */
  get primaryFrame(): HTMLIFrameElement | null {
    return this.shownNode() ? this.primary : null;
  }

  frames(): HTMLIFrameElement[] {
    return [...this.frameNodes.keys()];
  }

  /** The frame and version behind a message source, staged frames excluded. */
  previewBehind(source: MessageEventSource): { frame: HTMLIFrameElement; node: VersionNode } | null {
    for (const [frame, node] of this.frameNodes) if (frame !== this.staged && frame.contentWindow === source) return { frame, node };
    return null;
  }

  stagedFrom(source: MessageEventSource): HTMLIFrameElement | null {
    return this.staged && this.staged.contentWindow === source ? this.staged : null;
  }

  /**
   * The staged frame has not had a ready accepted yet in this attempt. Once one is, a later one,
   * possibly from a different document in the same frame, is ignored: only the first channel confirms.
   */
  acceptsReady(frame: HTMLIFrameElement): boolean {
    return this.staged === frame && this.stagedReady !== frame;
  }

  /** A validated window ready from the staged frame. */
  commit(frame: HTMLIFrameElement, port?: MessagePort): void {
    if (!this.acceptsReady(frame) || !document.hidden) port?.close();
    if (!this.acceptsReady(frame)) return;
    // A hidden page cannot show the swap, so it cannot change what requests are about yet.
    if (document.hidden) {
      this.stagedReady = frame;
      this.stagedPort = port ?? null;
      return;
    }
    this.promote(frame);
  }

  /** Shows the staged frame in place of the current one. Callers have validated its readiness. */
  private promote(frame: HTMLIFrameElement): void {
    const old = this.primary;
    const from = old && this.frameNodes.get(old);
    const to = this.frameNodes.get(frame);
    const advance = this.stagedAdvance && !!from && !!to && viewOf(from) === viewOf(to) && to.version > from.version;
    this.detachStage();
    this.stagedAdvance = false;
    this.staged = null;
    frame.classList.remove("staged");
    this.primary = frame;
    if (old) this.drop(old);
    this.scale(this.primaryBox);
    if (old) this.handlers.onSwap(old, frame);
    this.render();
    // Only now does the new revision become the one requests are about.
    this.handlers.onShownChange(advance);
  }

  enter(entry: Entry): void {
    if (entry.screen === "editor") this.openVariant(entry.variant);
    else this.go(entry.screen);
  }

  setDone(done: ReadonlySet<string>, available: boolean, error = ""): void {
    this.done = done;
    this.doneAvailable = available;
    this.error.textContent = error;
    this.error.hidden = !error;
    this.render();
  }

  setSelecting(on: boolean): void {
    byId("selectElement").setAttribute("aria-pressed", String(on));
  }

  setPreviewSize(size: PreviewSize): void {
    this.size = size;
    for (const box of [this.primaryBox, this.compareBox, ...this.board.querySelectorAll<HTMLElement>(".ws-frame-box")]) this.scale(box);
  }

  update(variants: VariantEntry[], pending: ReadonlySet<string>, writing: readonly WritingDraft[]): void {
    this.variants = variants;
    this.pending = pending;
    this.writing = new Set(writing.map((item) => versionKey(item.target, item.draft, item.version)));
    this.noticeChanges();
    // The first finished variant on the empty screen is the answer to the user's request.
    const ready = this.usableVariants();
    if (this.screen === "empty" && ready.length) return this.openVariant(ready[ready.length - 1]!.key);
    this.live = true;
    try {
      if (this.screen === "editor" && !this.activeVariant()) this.followView();
      else this.render();
    } finally {
      this.live = false;
    }
  }

  /** A draft that gained or changed its variant keeps its view open under the new key. */
  private followView(): void {
    const moved = this.variants.find((variant) => variant.views.some((view) => view.key === this.viewKey));
    if (!moved) return this.go(this.variants.length ? "board" : "empty");
    this.variantKey = moved.key;
    this.handlers.onViewed(moved.key);
    this.render();
    this.handlers.onShownChange();
  }

  openVariant(key: string, view?: string): void {
    const variant = this.variants.find((entry) => entry.key === key);
    if (!variant) return this.go(this.variants.length ? "board" : "empty");
    this.stagedAdvance = false;
    this.failed = "";
    if (this.variantKey !== key) {
      this.variantKey = key;
      this.viewKey = variant.views[0]?.key ?? null;
      this.inspected = null;
      this.comparing = false;
    }
    if (view && view !== this.viewKey && variant.views.some((entry) => entry.key === view)) {
      this.viewKey = view;
      this.inspected = null;
      this.comparing = false;
    }
    this.handlers.onViewed(key);
    this.go("editor");
  }

  private go(screen: Screen): void {
    this.screen = screen;
    this.render();
    this.handlers.onShownChange();
  }

  private inspect(version: number | null): void {
    // The user's own pick: committing it is never an automatic advance, and a revisit tries a failed preview again.
    this.stagedAdvance = false;
    this.failed = "";
    this.inspected = version;
    this.compareVersion = null;
    this.render();
    this.handlers.onShownChange();
  }

  private noticeChanges(): void {
    const usable = new Set<string>();
    for (const variant of this.variants) {
      for (const view of variant.views) {
        for (const node of view.revisions) {
          if (this.pending.has(node.key)) continue;
          usable.add(node.key);
          if (!this.known || this.known.has(node.key)) continue;
          const onShow = this.screen === "editor" && variant.key === this.variantKey && view.key === this.activeView()?.key;
          if (!onShow) this.change = { variant: variant.key, view: view.key, version: node.version, label: `${this.titleOf(variant)} · ${viewName(variant, view)} v${node.version}` };
        }
      }
    }
    if (this.change && !this.variants.some((variant) => variant.key === this.change!.variant)) this.change = null;
    this.known = usable;
  }

  private activeVariant(): VariantEntry | undefined {
    return this.variants.find((variant) => variant.key === this.variantKey);
  }

  private activeView(): ViewEntry | undefined {
    const variant = this.activeVariant();
    return variant?.views.find((view) => view.key === this.viewKey) ?? variant?.views[0];
  }

  private render(): void {
    const editor = this.screen === "editor";
    this.root.dataset.screen = this.screen;
    this.editor.hidden = !editor;
    this.board.hidden = this.screen !== "board";
    this.empty.hidden = this.screen !== "empty";
    for (const id of ["selectElement", "compareToggle", "forkVariant", "doneToggle", "boardButton"]) byId(id).hidden = !editor;
    byId("newVariant").hidden = this.screen === "empty" || this.screen === "loading";
    if (editor) this.renderEditor();
    else this.clearEditor();
    // An offer is settled once its result is on show, however the user got there.
    const shown = this.shownNode();
    if (shown && this.change?.view === viewOf(shown) && shown.version >= this.change.version) this.change = null;
    const viewChange = byId("viewChange");
    viewChange.hidden = !this.change;
    viewChange.textContent = this.change ? `View change: ${this.change.label}` : "";
    if (this.screen === "board") this.renderBoard();
    else this.clearBoard();
    byId("variantTitle").textContent = editor ? this.titleOf(this.activeVariant()) : this.screen === "board" ? "Variants" : "";
  }

  private renderEditor(): void {
    const variant = this.activeVariant();
    const view = this.activeView();
    if (!variant || !view) return;
    this.viewKey = view.key;
    const done = this.done.has(variant.key);
    const doneButton = byId<HTMLButtonElement>("doneToggle");
    doneButton.textContent = done ? "Resume" : "Mark done";
    doneButton.setAttribute("aria-pressed", String(done));
    doneButton.disabled = !this.doneAvailable;

    const tabs = byId("viewTabs");
    tabs.replaceChildren(
      ...variant.views.map((entry) => {
        const tab = create("a", "", viewName(variant, entry));
        tab.href = "#";
        tab.dataset.view = entry.key;
        if (entry.key === view.key) tab.setAttribute("aria-current", "true");
        tab.addEventListener("click", (event) => {
          event.preventDefault();
          this.viewKey = entry.key;
          this.inspect(null);
        });
        return tab;
      }),
    );
    tabs.hidden = variant.views.length < 2;
    byId("workspaceActivity").textContent = this.activityText(variant, view);

    const target = this.targetNode();
    const latest = latestUsable(view, this.pending);
    if (target) this.showInPrimary(target);
    else this.cancelStage();
    // A picture from another view (or a revision gone from this one) is never what actions are about.
    const leftover = this.primary && !this.shownNode() ? this.frameNodes.get(this.primary) : undefined;
    if (leftover && (!target || this.failed === signature(target))) {
      this.drop(this.primary!);
      this.primary = null;
    }
    const shown = this.shownNode();
    const name = `${viewName(variant, view)} v${target?.version ?? ""}`;
    const loading = !!target && !!this.staged && signature(this.frameNodes.get(this.staged)) === signature(target);
    const failed = !!target && this.failed === signature(target);
    let label = shown ? `${titleOf(shown)} · v${shown.version}${shown.key === latest?.key ? " · latest" : ""}` : "";
    if (!shown && leftover && loading) label = `Loading ${name} · still showing ${titleOf(leftover)} v${leftover.version}`;
    else if (!shown && failed) label = `${name} failed to load`;
    else if (!shown) label = "Waiting for the first revision";
    else if (loading) label += ` · Loading v${target!.version}`;
    else if (failed) label += ` · v${target!.version} failed to load`;
    byId("primaryLabel").textContent = label;
    this.primaryBox.classList.toggle("ws-leftover", !shown && !!this.primary);
    byId<HTMLButtonElement>("selectElement").disabled = !shown;
    byId<HTMLButtonElement>("forkVariant").disabled = !shown;
    // Motion marks the surface the agent is changing; page.css drops it for reduced motion.
    this.primaryBox.classList.toggle("ws-writing", !!shown && view.revisions.some((node) => this.writing.has(node.key)));
    byId("backToLatest").hidden = this.inspected === null || target?.key === latest?.key;
    byId("restoreRevision").hidden = !shown || shown.key === latest?.key;
    byId("compareToggle").setAttribute("aria-pressed", String(this.comparing));
    this.renderRevisions(view, shown);
    this.renderCompare(view, shown);
  }

  private renderRevisions(view: ViewEntry, shown: VersionNode | undefined): void {
    const latest = latestUsable(view, this.pending);
    byId("revisionList").replaceChildren(
      ...[...view.revisions].reverse().map((node) => {
        const item = create("li");
        const writing = this.writing.has(node.key);
        const pick = create("button", "ws-revision", `v${node.version}`);
        pick.type = "button";
        pick.dataset.version = String(node.version);
        pick.disabled = this.pending.has(node.key);
        if (node.key === shown?.key) pick.setAttribute("aria-current", "true");
        pick.addEventListener("click", () => this.inspect(node.key === latest?.key ? null : node.version));
        item.append(pick);
        const note = writing ? "writing…" : node.key === latest?.key ? "latest" : node.version === this.compareVersion && this.comparing ? "compared" : "";
        if (note) item.append(create("span", "ws-note", note));
        return item;
      }),
    );
  }

  private renderCompare(view: ViewEntry, shown: VersionNode | undefined): void {
    const pane = byId("comparePane");
    const others = view.revisions.filter((node) => node.key !== shown?.key && !this.pending.has(node.key));
    if (!this.comparing || !shown || !others.length) {
      pane.hidden = true;
      byId<HTMLButtonElement>("compareToggle").disabled = !shown || !others.length;
      if (this.compareFrame) this.drop(this.compareFrame);
      this.compareFrame = null;
      return;
    }
    byId<HTMLButtonElement>("compareToggle").disabled = false;
    pane.hidden = false;
    // An older revision is compared with the latest; the latest with the one before it.
    const latest = latestUsable(view, this.pending);
    const fallback = latest && shown.key !== latest.key ? latest : ([...others].reverse().find((node) => node.version < shown.version) ?? others[0]!);
    const against = others.find((node) => node.version === this.compareVersion) ?? fallback;
    this.compareVersion = against.version;
    this.compareSelect.replaceChildren(
      ...others.map((node) => {
        const option = create("option", "", `v${node.version}`);
        option.value = String(node.version);
        option.selected = node === against;
        return option;
      }),
    );
    if (!this.compareFrame || signature(this.frameNodes.get(this.compareFrame)) !== signature(against)) {
      if (this.compareFrame) this.drop(this.compareFrame);
      this.compareFrame = this.place(this.compareBox, against);
    }
  }

  /** Keeps the current picture until its successor has painted: no blank flash. */
  private showInPrimary(node: VersionNode): void {
    if (this.primary && signature(this.frameNodes.get(this.primary)) === signature(node)) return this.cancelStage();
    if (this.failed === signature(node)) return this.cancelStage();
    if (!this.primary) {
      this.cancelStage();
      this.primary = this.place(this.primaryBox, node);
      return;
    }
    if (this.staged && signature(this.frameNodes.get(this.staged)) === signature(node)) return;
    this.stage(node, false);
  }

  /** Loads a replacement behind the current picture; a retry keeps the first attempt's live-advance intent. */
  private stage(node: VersionNode, retry: boolean): void {
    const advance = retry ? this.stagedAdvance : this.live;
    this.cancelStage();
    const frame = this.place(this.primaryBox, node);
    frame.classList.add("staged");
    frame.loading = "eager";
    this.staged = frame;
    this.stagedAdvance = advance;
    this.watchStage(frame, node, retry);
  }

  /**
   * The deadline runs only while the page is visible: a hidden tab neither swaps nor spends
   * the attempt. Returning shows a frame that reported ready meanwhile, or starts a fresh deadline.
   */
  private watchStage(frame: HTMLIFrameElement, node: VersionNode, retry: boolean): void {
    const current = () => this.staged === frame && this.frameNodes.has(frame);
    const arm = () => {
      clearTimeout(this.stageTimer);
      const generation = ++this.stageGeneration;
      this.stageTimer = setTimeout(() => {
        if (generation !== this.stageGeneration || !current() || document.hidden) return;
        if (!retry) return this.stage(node, true);
        // No handshake twice means no usable page: keep the last good one and say so.
        this.cancelStage();
        this.failed = signature(node);
        const kept = this.primary && this.frameNodes.get(this.primary);
        const same = !!kept && viewOf(kept) === viewOf(node);
        this.handlers.onPreviewFailed(`v${node.version} did not finish loading${same ? "; showing the previous preview" : ""}.`);
        this.render();
      }, SWAP_TIMEOUT_MS);
    };
    // The frame may have navigated since it reported ready: ask over the port that came with
    // that ready, which a later document in the frame cannot answer. The id drops replies from before a re-hide.
    const confirm = () => {
      const port = this.stagedPort;
      if (!port) return;
      const generation = this.stageGeneration;
      const nonce = frame.dataset.nonce;
      port.onmessage = (event) => {
        if (generation !== this.stageGeneration || this.stagedPort !== port || !current() || document.hidden || this.stagedReady !== frame) return;
        if (!isRecord(event.data) || event.data.type !== MESSAGE.ready || event.data.id !== generation || !nonce || event.data.nonce !== nonce) return;
        this.promote(frame);
      };
      port.postMessage({ type: MESSAGE.ready, id: generation });
    };
    const onVisibility = () => {
      if (!current()) return this.cancelStage();
      clearTimeout(this.stageTimer);
      this.stageGeneration++;
      if (document.hidden) return;
      // A fresh deadline either way: an unconfirmed ready counts as no ready.
      arm();
      if (this.stagedReady === frame) confirm();
    };
    document.addEventListener("visibilitychange", onVisibility);
    this.stageListener = onVisibility;
    if (!document.hidden) arm();
  }

  /** Stops the staged attempt, if any: its frame, deadline and listener. */
  private cancelStage(): void {
    this.detachStage();
    if (this.staged) this.drop(this.staged);
    this.staged = null;
  }

  private detachStage(): void {
    clearTimeout(this.stageTimer);
    this.stageTimer = undefined;
    this.stageGeneration++;
    this.stagedReady = null;
    this.stagedPort?.close();
    this.stagedPort = null;
    if (this.stageListener) document.removeEventListener("visibilitychange", this.stageListener);
    this.stageListener = null;
  }

  private clearEditor(): void {
    this.cancelStage();
    for (const frame of [this.primary, this.compareFrame]) if (frame) this.drop(frame);
    this.primary = this.compareFrame = null;
    this.stagedAdvance = false;
  }

  private renderBoard(): void {
    const list = byId("boardList");
    const items = this.variants.map((variant) => this.card(variant).item);
    for (const [key, card] of this.cards) {
      if (this.variants.some((variant) => variant.key === key)) continue;
      const frame = this.thumbs.get(key);
      if (frame) this.drop(frame);
      this.thumbs.delete(key);
      card.item.remove();
      this.cards.delete(key);
    }
    // Moves only cards out of place; a moved card's preview reloads, an unmoved one does not.
    items.forEach((item, index) => {
      if (list.children[index] !== item) list.insertBefore(item, list.children[index] ?? null);
    });
    while (list.children.length > items.length) list.lastElementChild!.remove();
  }

  /** Updates a variant's card in place, so its preview and the focused control survive. */
  private card(variant: VariantEntry): Card {
    let card = this.cards.get(variant.key);
    if (!card) {
      const item = create("li", "ws-card");
      item.dataset.variant = variant.key;
      const head = create("div", "ws-card-head");
      const open = create("button", "ws-card-title");
      open.type = "button";
      open.addEventListener("click", () => this.openVariant(variant.key));
      const toggle = create("button", "ws-card-done");
      toggle.type = "button";
      toggle.addEventListener("click", () => this.handlers.onDone(variant.key, !this.done.has(variant.key)));
      head.append(open, create("span", "ws-card-meta"), toggle);
      const box = create("div", "ws-frame-box");
      item.append(head, box);
      card = { item, open, meta: head.children[1] as HTMLElement, writing: create("span", "ws-badge", "Agent writing"), done: create("span", "ws-badge ws-done", "Done"), toggle, box };
      this.cards.set(variant.key, card);
    }
    const done = this.done.has(variant.key);
    card.item.dataset.done = String(done);
    setText(card.open, this.titleOf(variant));
    const revisions = variant.views.reduce((sum, view) => sum + view.revisions.length, 0);
    setText(card.meta, `${variant.views.length} ${variant.views.length === 1 ? "view" : "views"} · ${revisions} ${revisions === 1 ? "revision" : "revisions"}`);
    const writing = variant.views.some((view) => view.revisions.some((node) => this.writing.has(node.key)));
    for (const [badge, on] of [[card.writing, writing], [card.done, done]] as const) {
      if (on && !badge.isConnected) card.toggle.before(badge);
      else if (!on) badge.remove();
    }
    if (card.done.isConnected && card.writing.isConnected) card.done.before(card.writing);
    setText(card.toggle, done ? "Resume" : "Mark done");
    card.toggle.disabled = !this.doneAvailable;
    card.toggle.setAttribute("aria-pressed", String(done));
    this.thumbnail(variant, card.box);
    return card;
  }

  private thumbnail(variant: VariantEntry, box: HTMLElement): void {
    const node = variant.views[0] && latestUsable(variant.views[0], this.pending);
    let frame = this.thumbs.get(variant.key);
    if (node && (!frame || signature(this.frameNodes.get(frame)) !== signature(node))) {
      if (frame) this.drop(frame);
      frame = this.place(box, node);
      this.thumbs.set(variant.key, frame);
    }
  }

  private clearBoard(): void {
    for (const frame of this.thumbs.values()) this.drop(frame);
    this.thumbs.clear();
    for (const card of this.cards.values()) card.item.remove();
    this.cards.clear();
  }

  private place(box: HTMLElement, node: VersionNode): HTMLIFrameElement {
    const frame = this.handlers.createFrame();
    frame.title = `${titleOf(node)} v${node.version}`;
    this.frameNodes.set(frame, node);
    this.handlers.load(frame, node);
    box.append(frame);
    if (!box.isConnected || box !== this.primaryBox) this.resize.observe(box);
    this.scale(box);
    return frame;
  }

  private drop(frame: HTMLIFrameElement): void {
    this.frameNodes.delete(frame);
    frame.remove();
  }

  /** Scales previews to their box: the whole page in the editor, the full width on the board. */
  private scale(box: HTMLElement): void {
    const { width, height } = this.size;
    const contain = box.dataset.fit === "contain";
    const factor = contain ? Math.min(box.clientWidth / width, box.clientHeight / height) : box.clientWidth / width;
    if (!Number.isFinite(factor) || factor <= 0) return;
    for (const frame of box.querySelectorAll("iframe")) {
      frame.style.width = `${width}px`;
      frame.style.height = `${height}px`;
      frame.style.transform = `scale(${factor})`;
    }
    if (!contain) box.style.height = `${height * factor}px`;
  }

  private activityText(variant: VariantEntry, view: ViewEntry): string {
    const here = view.revisions.find((node) => this.writing.has(node.key));
    if (here) return `Agent is writing v${here.version}`;
    const elsewhere = variant.views.find((entry) => entry.revisions.some((node) => this.writing.has(node.key)));
    return elsewhere ? `Agent is writing in ${elsewhere.target}` : "";
  }

  private titleOf(variant: VariantEntry | undefined): string {
    if (!variant) return "";
    const first = variant.views[0]?.latest;
    return variant.legacy && first ? titleOf(first) : variant.name;
  }
}

/** A view's tab name: its target, plus the draft when another view shares that target. */
function viewName(variant: VariantEntry, view: ViewEntry): string {
  return variant.views.some((other) => other !== view && other.target === view.target) ? `${view.target} (${view.draftId})` : view.target;
}

function viewOf(node: VersionNode): string {
  return `${node.target}/${node.id}`;
}

function setText(element: HTMLElement, text: string): void {
  if (element.textContent !== text) element.textContent = text;
}

function latestUsable(view: ViewEntry, pending: ReadonlySet<string>): VersionNode | undefined {
  return [...view.revisions].reverse().find((node) => !pending.has(node.key));
}

/** Changes when the version shown or its file changes. */
function signature(node: VersionNode | undefined): string {
  return node ? `${node.key}#${String(node.versionHashes[String(node.version)] ?? "")}` : "";
}
