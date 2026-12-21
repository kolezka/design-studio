// The workspace: an editor for one variant (its views and revisions) and an overview of all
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
import { type CheckResult, checkLabel, versionInfo } from "./version-info";

export type Screen = "loading" | "editor" | "board" | "empty";

interface Card {
  item: HTMLLIElement;
  open: HTMLButtonElement;
  latest: HTMLElement;
  status: HTMLElement;
  now: HTMLElement;
  direction: HTMLElement;
  change: HTMLElement;
  check: HTMLElement;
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
  onSelectElement(node: VersionNode, frame: HTMLIFrameElement): void;
  onFullPreview(node: VersionNode): void;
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
  /** What B shows: a version of this view by number, or another variant's revision by key. */
  private compareVersion: number | string | null = null;
  /** A newer revision of the open view that arrived while an older one is inspected. */
  private newer: { view: string; version: number } | null = null;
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
    onClick("boardButton", () => {
      if (this.screen === "board" && this.activeVariant()) this.openVariant(this.variantKey!);
      else this.go("board");
    });
    onClick("boardBack", () => {
      if (this.variantKey) this.openVariant(this.variantKey);
    });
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
    onClick("compareExit", () => {
      this.comparing = false;
      this.render();
    });
    onClick("compareSwap", () => {
      const shown = this.shownNode();
      const against = this.compareVersion;
      // Only two revisions of the open view can trade places; A is always the open view.
      if (!shown || typeof against !== "number") return;
      this.inspect(against === this.latestVersion() ? null : against);
      this.compareVersion = shown.version;
      this.render();
    });
    byId<HTMLSelectElement>("compareA").addEventListener("change", (event) => {
      const version = Number((event.target as HTMLSelectElement).value);
      const keep = this.compareVersion;
      this.inspect(version === this.latestVersion() ? null : version);
      this.compareVersion = keep === version ? null : keep;
      this.render();
    });
    onClick("fullPreview", () => {
      const node = this.shownNode();
      if (node) handlers.onFullPreview(node);
    });
    onClick("newerView", () => {
      this.newer = null;
      this.inspect(null);
    });
    onClick("newerStay", () => {
      this.newer = null;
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
      const value = this.compareSelect.value;
      this.compareVersion = /^\d+$/.test(value) ? Number(value) : value;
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

  /** The latest finished version of the open view, while the editor is on screen. */
  latestShownVersion(): number | undefined {
    return this.screen === "editor" ? this.latestVersion() : undefined;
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
    byId("selectText").textContent = on ? "Selecting · Esc" : "Select element";
    // The text is hidden on narrow screens; the name must not go with it.
    byId("selectElement").setAttribute("aria-label", on ? "Selecting element, Escape stops" : "Select element");
    byId("selectBanner").hidden = !on;
    this.root.dataset.selecting = String(on);
  }

  /** The selection label in the select-mode banner. */
  setSelectedLabel(text: string): void {
    byId("selectedLabel").textContent = text ? `Selected: ${text}` : "";
  }

  /**
   * Opens the view a revision card names, on that version; the latest is followed, not pinned.
   * False when that version is not on the canvas (yet), and nothing was opened.
   */
  showRevision(target: string, draft: string, version: number): boolean {
    const viewKey = `${target}/${draft}`;
    const variant = this.variants.find((entry) => entry.views.some((view) => view.key === viewKey && view.revisions.some((node) => node.version === version)));
    if (!variant) return false;
    this.openVariant(variant.key, viewKey);
    const view = variant.views.find((entry) => entry.key === viewKey)!;
    const latest = latestUsable(view, this.pending);
    if (this.newer?.view === viewKey && this.newer.version <= version) this.newer = null;
    this.inspect(latest && latest.version === version ? null : version);
    return true;
  }

  /** Starts comparing the open revision with another version of the same view. */
  compareWith(version: number): void {
    this.comparing = true;
    this.compareVersion = version;
    this.render();
  }

  /**
   * Fills a chat card for the agent's message about one revision, from the draft data: what
   * changed, its check, and actions. False when that version is not on the canvas (yet).
   */
  revisionCard(ref: { target: string; draft: string; version: number }, card: HTMLElement): boolean {
    const viewKey = `${ref.target}/${ref.draft}`;
    const variant = this.variants.find((entry) => entry.views.some((view) => view.key === viewKey));
    const view = variant?.views.find((entry) => entry.key === viewKey);
    const node = view?.revisions.find((entry) => entry.version === ref.version);
    if (!variant || !view || !node) return false;
    const info = versionInfo(node);
    const writing = this.pending.has(node.key) || this.writing.has(node.key);
    const shown = this.shownNode();
    const isShown = shown?.key === node.key;
    const parent = node.parentKey ? parentLabel(node.parentKey, view) : "";
    const head = create("div", "rev-head");
    head.append(create("span", "rev-num", `${variant.views.length > 1 || variant.key !== this.variantKey ? `${this.titleOf(variant)} ` : ""}v${node.version}`));
    head.append(create("span", "rev-sub", [view.target, parent && `parent ${parent}`].filter(Boolean).join(" · ")));
    const check = writing ? { tone: "pending", text: "Writing" } : checkPill(info.check);
    if (check) {
      const pill = create("span", "pill rev-check", check.text);
      pill.dataset.tone = check.tone;
      head.append(pill);
    }
    const parts: HTMLElement[] = [];
    if (shown && viewOf(shown) === viewKey && shown.version < node.version && !isShown) parts.push(create("p", "rev-newer", `New while you look at v${shown.version}`));
    parts.push(head);
    if (info.change) parts.push(create("p", "rev-change", info.change));
    if (info.check?.summary) parts.push(create("p", "rev-detail", info.check.summary));
    const actions = create("div", "rev-actions");
    const show = create("button", "", isShown ? "Showing" : `Show v${node.version}`);
    show.type = "button";
    show.disabled = writing;
    if (isShown) show.setAttribute("aria-pressed", "true");
    show.addEventListener("click", () => this.showRevision(ref.target, ref.draft, ref.version));
    actions.append(show);
    if (!writing) {
      const fork = create("button", "link", "Fork");
      fork.type = "button";
      fork.addEventListener("click", () => {
        // Bound to this card's revision: the preview may still be loading it, or fail to.
        this.showRevision(ref.target, ref.draft, ref.version);
        this.handlers.onIntent({ kind: "fork", from: node }, "");
      });
      actions.append(fork);
    }
    const parentVersion = node.parentKey && view.revisions.find((entry) => entry.key === node.parentKey);
    if (isShown && parentVersion) {
      const compare = create("button", "link", `Compare with v${parentVersion.version}`);
      compare.type = "button";
      compare.addEventListener("click", () => this.compareWith(parentVersion.version));
      actions.append(compare);
    }
    parts.push(actions);
    card.replaceChildren(...parts);
    card.dataset.newer = String(parts[0]?.classList.contains("rev-newer") ?? false);
    card.closest("li")?.setAttribute("data-newer", card.dataset.newer);
    return true;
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
          // Looking at an older revision of this view: offered in place, never jumped to.
          if (onShow && this.inspected !== null) this.newer = { view: view.key, version: node.version };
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
    for (const id of ["selectElement", "compareToggle", "forkVariant", "doneToggle", "fullPreview", "previewBar"]) byId(id).hidden = !editor;
    byId("newVariant").hidden = this.screen === "empty" || this.screen === "loading";
    // Theme and size sit in the preview toolbar while there is a preview, else in the app bar.
    const controls = byId(editor ? "previewControls" : "headActions");
    for (const nav of [byId("light").parentElement!, byId("desktop").parentElement!]) if (nav.parentElement !== controls) controls.append(nav);
    this.placeDock(editor);
    if (editor) this.renderEditor();
    else this.clearEditor();
    // An offer is settled once its result is on show, however the user got there.
    const shown = this.shownNode();
    if (shown && this.change?.view === viewOf(shown) && shown.version >= this.change.version) this.change = null;
    if (this.newer && (!shown || viewOf(shown) !== this.newer.view || shown.version >= this.newer.version || this.inspected === null)) this.newer = null;
    this.renderOffer();
    if (this.screen === "board") this.renderBoard();
    else this.clearBoard();
    this.renderChatHead();
    this.renderNotice(shown);
    this.renderConsoleStatus();
  }

  /**
   * The collapsed chat's console floats over the preview in the editor, and over the whole
   * surface elsewhere: the overview and the empty screen need a composer and a way back too.
   */
  private placeDock(editor: boolean): void {
    const dock = byId("consoleDock");
    const home = editor ? this.editor.querySelector<HTMLElement>(".ws-stage-wrap")! : byId("workspaceSurface");
    if (dock.parentElement === home) return;
    const focused = document.activeElement;
    home.append(dock);
    if (focused instanceof HTMLElement && focused !== document.activeElement && focused.isConnected) focused.focus({ preventScroll: true });
  }

  /** "View v7 · pending": the newest result the user is not looking at. */
  private renderOffer(): void {
    const viewChange = byId("viewChange");
    viewChange.hidden = !this.change;
    if (!this.change) return void viewChange.replaceChildren();
    const node = this.nodeOf(this.change.view, this.change.version);
    const check = node && versionInfo(node).check;
    viewChange.replaceChildren(`View change: ${this.change.label}`);
    if (check?.status === "pending") viewChange.append(create("span", "ws-tone", " · pending"));
  }

  /** The variant switcher, the head of the chat column and the phone tab label. */
  private renderChatHead(): void {
    const usable = this.usableVariants();
    const tabs = byId("variantTabs");
    tabs.replaceChildren(
      ...usable.map((variant) => {
        const tab = create("button");
        tab.type = "button";
        tab.dataset.variant = variant.key;
        const latest = variant.views[0] && latestUsable(variant.views[0], this.pending);
        tab.append(this.titleOf(variant));
        if (latest && latest.version > 1) tab.append(" ", create("span", "ws-ver", `v${latest.version}`));
        if (this.screen === "editor" && variant.key === this.variantKey) tab.setAttribute("aria-current", "true");
        tab.addEventListener("click", () => this.openVariant(variant.key));
        return tab;
      }),
    );
    const all = byId("boardButton");
    setText(all, `All ${this.variants.length} ${this.screen === "board" ? "\u25b4" : "\u25be"}`);
    all.setAttribute("aria-expanded", String(this.screen === "board"));
    all.hidden = !this.variants.length;

    const editor = this.screen === "editor";
    const variant = editor ? this.activeVariant() : undefined;
    const latest = variant?.views[0] && latestUsable(variant.views[0], this.pending);
    const project = document.getElementById("project")?.textContent ?? "";
    byId("variantTitle").textContent = editor ? this.titleOf(variant) : project;
    const status = byId("variantStatus");
    const statusText = editor ? textOf(latest?.meta.status) : "project";
    status.textContent = this.screen === "empty" ? "no variants" : statusText;
    status.hidden = !status.textContent;
    byId("variantDone").hidden = !variant || !this.done.has(variant.key);
    const direction = byId("variantDirection");
    direction.textContent = editor
      ? textOf(latest?.meta.direction)
      : this.screen === "board"
        ? "Messages here name no draft. Ask for a new direction or a question about all variants."
        : this.screen === "empty"
          ? "Ask for a first direction. The agent reads the code, writes a baseline of today's screen and drafts the variant next to it."
          : "";
    direction.hidden = !direction.textContent;
    const shown = this.shownNode();
    byId("tabVersion").textContent = shown ? `v${shown.version}` : "";
  }

  /** The 8b notice: the agent wrote a newer revision of the view the user inspects an older one of. */
  private renderNotice(shown: VersionNode | undefined): void {
    const notice = byId("newerNotice");
    const node = this.newer && this.nodeOf(this.newer.view, this.newer.version);
    notice.hidden = !node || !shown;
    if (!node || !shown) return;
    const info = versionInfo(node);
    byId("newerTitle").textContent = `Claude Code wrote v${node.version}`;
    byId("newerDetail").textContent = ["", info.change, checkLabel(info.check).toLowerCase()].filter((part, index) => index === 0 || part).join(" · ");
    byId("newerView").textContent = `View v${node.version}`;
    byId("newerStay").textContent = `Stay on v${shown.version}`;
  }

  /** The last revision's state, as the collapsed console shows it: writing, checks pending, checked. */
  private renderConsoleStatus(): void {
    const pill = byId("consoleStatus");
    const view = this.screen === "editor" ? this.activeView() : undefined;
    const writing = view?.revisions.find((node) => this.writing.has(node.key) || this.pending.has(node.key));
    const latest = view && latestUsable(view, this.pending);
    const check = latest ? checkPill(versionInfo(latest).check) : null;
    const state = writing ? { tone: "pending", text: `v${writing.version} · Writing` } : latest && check ? { tone: check.tone, text: `v${latest.version} · ${check.text}` } : null;
    pill.hidden = !state;
    pill.textContent = state?.text ?? "";
    if (state) pill.dataset.tone = state.tone;
  }

  private nodeOf(view: string, version: number): VersionNode | undefined {
    for (const variant of this.variants) {
      const node = variant.views.find((entry) => entry.key === view)?.revisions.find((entry) => entry.version === version);
      if (node) return node;
    }
    return undefined;
  }

  private latestVersion(): number | undefined {
    const view = this.activeView();
    return view && latestUsable(view, this.pending)?.version;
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
    byId("variantTarget").textContent = variant.views.length < 2 ? viewName(variant, view) : "";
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
    this.renderCompare(view, shown);
    this.renderRevisions(view, shown);
  }

  private renderRevisions(view: ViewEntry, shown: VersionNode | undefined): void {
    const latest = latestUsable(view, this.pending);
    const comparedHere = this.comparing && typeof this.compareVersion === "number" ? this.compareVersion : null;
    byId("revisionList").replaceChildren(
      ...[...view.revisions].reverse().map((node) => {
        const item = create("li");
        const writing = this.writing.has(node.key) || this.pending.has(node.key);
        const info = versionInfo(node);
        const pick = create("button", "ws-revision");
        pick.type = "button";
        pick.dataset.version = String(node.version);
        pick.disabled = this.pending.has(node.key);
        if (node.key === shown?.key) pick.setAttribute("aria-current", "true");
        if (writing) pick.dataset.state = "writing";
        else if (info.check?.status === "pending") pick.dataset.state = "pending";
        if (this.comparing && node.key === shown?.key) pick.append(create("span", "ab", "A"));
        else if (node.version === comparedHere) pick.append(create("span", "ab ab-b", "B"));
        else if (this.newer?.view === viewOf(node) && this.newer.version === node.version) pick.append(create("span", "ws-new-dot"));
        pick.append(create("span", "ws-rev-num", `v${node.version}`));
        // The change note is what the contract puts on the strip; a pending check shows as data-state.
        const pendingCheck = info.check?.status === "pending";
        const text = info.change || (pendingCheck ? "pending" : node.key === latest?.key ? "latest" : "");
        const note = writing ? "writing…" : `${pendingCheck && this.newer?.version === node.version ? "new · " : ""}${text}`;
        if (note) {
          const span = create("span", "ws-note", note);
          if (info.change && !writing) span.title = info.change;
          pick.append(span);
        }
        if (!writing && pendingCheck && info.change) pick.append(create("span", "visually-hidden", ", checks pending"));
        pick.addEventListener("click", () => this.inspect(node.key === latest?.key ? null : node.version));
        item.append(pick);
        return item;
      }),
    );
  }

  private renderCompare(view: ViewEntry, shown: VersionNode | undefined): void {
    const pane = byId("comparePane");
    const bar = byId("compareBar");
    const others = view.revisions.filter((node) => node.key !== shown?.key && !this.pending.has(node.key));
    // Other variants' latest revisions can be B too: a whole direction against this one.
    const otherVariants = this.variants.filter((variant) => variant.key !== this.variantKey);
    const elsewhere = otherVariants
      .flatMap((variant) => variant.views.map((entry) => ({ variant, node: latestUsable(entry, this.pending) })))
      .filter((entry): entry is { variant: VariantEntry; node: VersionNode } => !!entry.node);
    // A B the user picked stays B after its variant publishes a newer latest.
    const picked = this.compareVersion;
    if (typeof picked === "string" && !elsewhere.some((entry) => entry.node.key === picked)) {
      for (const variant of otherVariants) {
        const node = variant.views.flatMap((entry) => entry.revisions).find((entry) => entry.key === picked && !this.pending.has(entry.key));
        if (node) elsewhere.push({ variant, node });
      }
    }
    const off = !this.comparing || !shown || (!others.length && !elsewhere.length);
    this.editor.dataset.comparing = String(!off);
    byId("primaryCap").hidden = off;
    if (off) {
      pane.hidden = true;
      bar.hidden = true;
      byId<HTMLButtonElement>("compareToggle").disabled = !shown || (!others.length && !elsewhere.length);
      if (this.compareFrame) this.drop(this.compareFrame);
      this.compareFrame = null;
      return;
    }
    byId<HTMLButtonElement>("compareToggle").disabled = false;
    pane.hidden = false;
    bar.hidden = false;
    // An older revision is compared with the latest; the latest with the one before it.
    const latest = latestUsable(view, this.pending);
    const fallback = others.length
      ? latest && shown.key !== latest.key ? latest : ([...others].reverse().find((node) => node.version < shown.version) ?? others[0]!)
      : elsewhere[0]!.node;
    const against = (typeof this.compareVersion === "string"
      ? elsewhere.find((entry) => entry.node.key === this.compareVersion)?.node
      : others.find((node) => node.version === this.compareVersion)) ?? fallback;
    const sameView = viewOf(against) === viewOf(shown);
    // After a swap A still shows the old revision until the new one loads; B keeps the pick meanwhile.
    const loading = this.targetNode();
    const waiting = this.compareVersion === shown.version && !!loading && loading.key !== shown.key;
    if (!waiting) this.compareVersion = sameView ? against.version : against.key;
    const variant = this.activeVariant();
    const name = (node: VersionNode, owner = variant) => `${owner ? this.titleOf(owner) : titleOf(node)} · v${node.version}`;
    byId<HTMLSelectElement>("compareA").replaceChildren(
      ...view.revisions.filter((node) => !this.pending.has(node.key)).reverse().map((node) => {
        const option = create("option", "", `${name(node)}${node.key === latest?.key ? " latest" : ""}`);
        option.value = String(node.version);
        option.selected = node.key === shown.key;
        return option;
      }),
    );
    this.compareSelect.replaceChildren(
      ...[...others].reverse().map((node) => {
        const option = create("option", "", name(node));
        option.value = String(node.version);
        option.selected = node === against;
        return option;
      }),
      ...elsewhere.map(({ variant: owner, node }) => {
        const option = create("option", "", `${name(node, owner)}${owner.views.length > 1 ? ` (${node.target})` : ""}`);
        option.value = node.key;
        option.selected = node === against;
        return option;
      }),
    );
    byId<HTMLButtonElement>("compareSwap").disabled = !sameView;
    const owner = sameView ? variant : this.variants.find((entry) => entry.views.some((item) => item.key === viewOf(against)));
    caption(byId("primaryCap"), "A", name(shown), shown.key === latest?.key ? "latest" : "", versionInfo(shown).change);
    const relation = sameView && shown.parentKey === against.key ? "parent of A" : sameView && against.parentKey === shown.key ? "child of A" : sameView && against.key === latest?.key ? "latest" : "";
    caption(byId("compareCap"), "B", name(against, owner), relation, versionInfo(against).change);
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
    const doneCount = this.variants.filter((variant) => this.done.has(variant.key)).length;
    const targets = [...new Set(this.variants.flatMap((variant) => variant.views.map((view) => view.target)))];
    setText(byId("boardSummary"), [targets.join(", "), `${this.variants.length} ${this.variants.length === 1 ? "variant" : "variants"}`, doneCount ? `${doneCount} done` : ""].filter(Boolean).join(" · "));
    const back = byId("boardBack");
    const current = this.activeVariant();
    back.hidden = !current;
    setText(back, current ? `Back to ${this.titleOf(current)}` : "");
    const items: HTMLLIElement[] = this.variants.map((variant) => this.card(variant).item);
    for (const [key, card] of this.cards) {
      if (this.variants.some((variant) => variant.key === key)) continue;
      const frame = this.thumbs.get(key);
      if (frame) this.drop(frame);
      this.thumbs.delete(key);
      card.item.remove();
      this.cards.delete(key);
    }
    items.push(this.newCard());
    // Moves only cards out of place; a moved card's preview reloads, an unmoved one does not.
    items.forEach((item, index) => {
      if (list.children[index] !== item) list.insertBefore(item, list.children[index] ?? null);
    });
    while (list.children.length > items.length) list.lastElementChild!.remove();
  }

  private newVariantCard: HTMLLIElement | null = null;

  /** The dashed "New variant" card at the end of the overview. */
  private newCard(): HTMLLIElement {
    if (this.newVariantCard) return this.newVariantCard;
    const item = create("li", "ws-card-new");
    const start = create("button", "", "Start in chat");
    start.type = "button";
    start.addEventListener("click", () => this.handlers.onIntent({ kind: "new-variant", first: !this.variants.length }, ""));
    item.append(create("h3", "", "New variant"), create("p", "", "Describe a direction in the chat. The agent drafts it from the baseline, or from the variant you fork."), start);
    return (this.newVariantCard = item);
  }

  /** Updates a variant's card in place, so its preview and the focused control survive. */
  private card(variant: VariantEntry): Card {
    let card = this.cards.get(variant.key);
    if (!card) {
      const item = create("li", "ws-card");
      item.dataset.variant = variant.key;
      const thumb = create("div", "ws-card-thumb");
      const box = create("div", "ws-frame-box");
      const latest = create("span", "chat-chip ws-card-latest");
      thumb.append(box, latest);
      const body = create("div", "ws-card-body");
      const head = create("div", "ws-card-head");
      const open = create("button", "ws-card-title");
      open.type = "button";
      open.addEventListener("click", () => this.openVariant(variant.key));
      const status = create("span", "pill");
      const now = create("span", "ws-card-now", "Open now");
      head.append(open, status, now);
      const direction = create("p", "ws-card-dir");
      const change = create("p", "ws-card-change");
      const check = create("p", "ws-card-check");
      const meta = create("p", "ws-card-meta");
      const actions = create("div", "ws-card-actions");
      const openButton = create("button", "", "Open");
      openButton.type = "button";
      openButton.addEventListener("click", () => this.openVariant(variant.key));
      const fork = create("button", "link", "Fork");
      fork.type = "button";
      fork.addEventListener("click", () => {
        this.openVariant(variant.key);
        if (this.shownNode()) this.handlers.onIntent({ kind: "fork" }, "");
      });
      const toggle = create("button", "link ws-card-done");
      toggle.type = "button";
      toggle.addEventListener("click", () => this.handlers.onDone(variant.key, !this.done.has(variant.key)));
      actions.append(openButton, fork, toggle);
      body.append(head, direction, change, check, meta, actions);
      item.append(thumb, body);
      card = { item, open, latest, status, now, direction, change, check, meta, writing: create("span", "ws-badge", "Agent writing"), done: create("span", "ws-badge ws-done", "\u2713 Done"), toggle, box };
      this.cards.set(variant.key, card);
    }
    const done = this.done.has(variant.key);
    card.item.dataset.done = String(done);
    card.item.dataset.current = String(variant.key === this.variantKey);
    card.now.hidden = variant.key !== this.variantKey;
    setText(card.open, this.titleOf(variant));
    const first = variant.views[0];
    const latest = first && latestUsable(first, this.pending);
    setText(card.latest, latest ? `v${latest.version}${first && latest.version > 1 ? " latest" : ""}` : "");
    card.latest.hidden = !latest;
    setText(card.status, textOf(latest?.meta.status));
    card.status.hidden = !card.status.textContent;
    setText(card.direction, textOf(latest?.meta.direction));
    card.direction.hidden = !card.direction.textContent;
    const info = latest ? versionInfo(latest) : null;
    card.change.replaceChildren(...(info?.change && latest ? [create("span", "ws-mono", `v${latest.version}`), ` ${info.change}`] : []));
    card.change.hidden = !info?.change;
    const pendingNode = first && [...first.revisions].reverse().find((node) => this.pending.has(node.key) || versionInfo(node).check?.status === "pending");
    const pill = pendingNode ? { tone: "pending", text: `v${pendingNode.version} ${this.pending.has(pendingNode.key) ? "being written" : "checks pending"}` } : info?.check?.status === "failed" ? { tone: "failed", text: `v${latest!.version} check failed` } : null;
    const tag = card.check.querySelector("span") ?? create("span", "pill");
    if (pill) {
      tag.textContent = pill.text;
      tag.dataset.tone = pill.tone;
      if (!tag.isConnected) card.check.append(tag);
    }
    card.check.hidden = !pill;
    const revisions = variant.views.reduce((sum, view) => sum + view.revisions.length, 0);
    setText(card.meta, `${variant.views.length} ${variant.views.length === 1 ? "view" : "views"} · ${revisions} ${revisions === 1 ? "revision" : "revisions"}`);
    const writing = variant.views.some((view) => view.revisions.some((node) => this.writing.has(node.key)));
    for (const [badge, on] of [[card.writing, writing], [card.done, done]] as const) {
      if (on && !badge.isConnected) card.now.before(badge);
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
    this.newVariantCard?.remove();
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
    // A contained preview is centred in its box, as the draft shows it, not pinned to a corner.
    const left = contain ? Math.max(0, (box.clientWidth - width * factor) / 2) : 0;
    const top = contain ? Math.max(0, (box.clientHeight - height * factor) / 2) : 0;
    for (const frame of box.querySelectorAll("iframe")) {
      frame.style.width = `${width}px`;
      frame.style.height = `${height}px`;
      frame.style.left = `${left}px`;
      frame.style.top = `${top}px`;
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
    // A declared title reads better than a slug; without one the variant name stands.
    return textOf(first?.meta.title) || (variant.legacy && first ? titleOf(first) : variant.name);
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

function textOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** The parent of a version as a card names it: `v5`, or `draft v2` from another draft. */
function parentLabel(parentKey: string, view: ViewEntry): string {
  const parent = view.revisions.find((node) => node.key === parentKey);
  if (parent) return `v${parent.version}`;
  const [, draft, version] = parentKey.split("/");
  return draft && version ? `${draft} ${version}` : parentKey;
}

function checkPill(check: CheckResult | null): { tone: string; text: string } | null {
  return check ? { tone: check.status, text: checkLabel(check) } : null;
}

/** A compare caption: the A or B badge, what it shows, how it relates, and what changed. */
function caption(element: HTMLElement, side: "A" | "B", name: string, relation: string, change: string): void {
  const line = create("p");
  line.append(create("span", side === "A" ? "ab" : "ab ab-b", side), create("strong", "", name));
  if (relation) line.append(create("span", "pill", relation));
  element.replaceChildren(line);
  if (change) element.append(create("span", "ws-cap-note", change));
}
