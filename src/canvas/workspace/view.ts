// The workspace: an editor for one variant (its views and revisions) and a board of all
// variants. Navigation is the user's: live updates re-render in place and never move focus.
import type { PreviewSize } from "../card";
import { titleOf } from "../card";
import { byId, create, onClick } from "../dom";
import type { WritingDraft } from "../../shared/activity";
import type { VersionNode } from "../graph/types";
import { versionKey } from "../graph/types";
import type { Intent } from "./actions";
import type { Entry, VariantEntry, ViewEntry } from "./model";

export type Screen = "loading" | "editor" | "board" | "empty";

export interface WorkspaceHandlers {
  createFrame(): HTMLIFrameElement;
  load(frame: HTMLIFrameElement, node: VersionNode): void;
  /** A staged preview replaced the one on show. */
  onSwap(from: HTMLIFrameElement, to: HTMLIFrameElement): void;
  /** The revision on show, or the screen, changed. */
  onShownChange(): void;
  onIntent(intent: Intent, prefill: string): void;
  onToggleChat(): void;
  onSelectElement(node: VersionNode, frame: HTMLIFrameElement): void;
  onDone(key: string, done: boolean): void;
  onViewed(key: string): void;
  onPreviewFailed(message: string): void;
}

/** A rewritten draft that never reports ready is shown anyway after this long. */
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
  private change: { variant: string; view: string; label: string } | null = null;
  private doneAvailable = false;

  private primary: HTMLIFrameElement | null = null;
  private staged: HTMLIFrameElement | null = null;
  private compareFrame: HTMLIFrameElement | null = null;
  private readonly thumbs = new Map<string, HTMLIFrameElement>();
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
      this.openVariant(change.variant);
      this.viewKey = change.view;
      this.inspect(null);
    });
    onClick("forkVariant", () => handlers.onIntent({ kind: "fork" }, ""));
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
    return this.screen === "editor" && this.primary ? this.frameNodes.get(this.primary) : undefined;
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

  get primaryFrame(): HTMLIFrameElement | null {
    return this.primary;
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

  commit(frame: HTMLIFrameElement): void {
    if (this.staged !== frame) return;
    const old = this.primary;
    this.staged = null;
    frame.classList.remove("staged");
    this.primary = frame;
    if (old) this.drop(old);
    this.scale(this.primaryBox);
    if (old) this.handlers.onSwap(old, frame);
    this.render();
    // Only now does the new revision become the one requests are about.
    this.handlers.onShownChange();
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
    if (this.screen === "empty" && ready.length) this.openVariant(ready[ready.length - 1]!.key);
    else if (this.screen === "editor" && !this.activeVariant()) this.followView();
    else this.render();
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

  openVariant(key: string): void {
    const variant = this.variants.find((entry) => entry.key === key);
    if (!variant) return this.go(this.variants.length ? "board" : "empty");
    if (this.change?.variant === key) this.change = null;
    if (this.variantKey !== key) {
      this.variantKey = key;
      this.viewKey = variant.views[0]?.key ?? null;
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
          if (!onShow) this.change = { variant: variant.key, view: view.key, label: `${this.titleOf(variant)} · ${view.target} v${node.version}` };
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
    const viewChange = byId("viewChange");
    viewChange.hidden = !this.change;
    viewChange.textContent = this.change ? `View change: ${this.change.label}` : "";
    if (editor) this.renderEditor();
    else this.clearEditor();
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
        const tab = create("a", "", entry.target);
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
    const shown = this.shownNode();
    let label = shown ? `${titleOf(shown)} · v${shown.version}${shown.key === latest?.key ? " · latest" : ""}` : "Waiting for the first revision";
    if (target && this.staged && signature(this.frameNodes.get(this.staged)) === signature(target)) label += ` · Loading v${target.version}`;
    else if (target && this.failed === signature(target)) label += ` · v${target.version} failed to load`;
    byId("primaryLabel").textContent = label;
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
      byId<HTMLButtonElement>("compareToggle").disabled = !others.length;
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
    if (this.primary && signature(this.frameNodes.get(this.primary)) === signature(node)) {
      if (this.staged) this.drop(this.staged);
      this.staged = null;
      return;
    }
    if (!this.primary) {
      this.primary = this.place(this.primaryBox, node);
      return;
    }
    if (this.staged && signature(this.frameNodes.get(this.staged)) === signature(node)) return;
    if (this.failed === signature(node)) return;
    if (this.staged) this.drop(this.staged);
    const frame = this.place(this.primaryBox, node);
    frame.classList.add("staged");
    frame.loading = "eager";
    this.staged = frame;
    // No handshake means no usable page: keep the last good one and say so.
    setTimeout(() => {
      if (this.staged !== frame) return;
      this.failed = signature(node);
      this.staged = null;
      this.drop(frame);
      this.handlers.onPreviewFailed(`v${node.version} did not finish loading; showing the previous preview.`);
      this.render();
    }, SWAP_TIMEOUT_MS);
  }

  private clearEditor(): void {
    for (const frame of [this.primary, this.staged, this.compareFrame]) if (frame) this.drop(frame);
    this.primary = this.staged = this.compareFrame = null;
  }

  private renderBoard(): void {
    const list = byId("boardList");
    const seen = new Set<string>();
    const items = this.variants.map((variant) => {
      seen.add(variant.key);
      const done = this.done.has(variant.key);
      const item = create("li", "ws-card");
      item.dataset.variant = variant.key;
      item.dataset.done = String(done);
      const head = create("div", "ws-card-head");
      const open = create("button", "ws-card-title", this.titleOf(variant));
      open.type = "button";
      open.addEventListener("click", () => this.openVariant(variant.key));
      const revisions = variant.views.reduce((sum, view) => sum + view.revisions.length, 0);
      const meta = `${variant.views.length} ${variant.views.length === 1 ? "view" : "views"} · ${revisions} ${revisions === 1 ? "revision" : "revisions"}`;
      head.append(open, create("span", "ws-card-meta", meta));
      if (variant.views.some((view) => view.revisions.some((node) => this.writing.has(node.key)))) head.append(create("span", "ws-badge", "Agent writing"));
      if (done) head.append(create("span", "ws-badge ws-done", "Done"));
      const toggle = create("button", "ws-card-done", done ? "Resume" : "Mark done");
      toggle.type = "button";
      toggle.disabled = !this.doneAvailable;
      toggle.setAttribute("aria-pressed", String(done));
      toggle.addEventListener("click", () => this.handlers.onDone(variant.key, !done));
      head.append(toggle);
      item.append(head, this.thumbnail(variant));
      return item;
    });
    for (const [key, frame] of this.thumbs) {
      if (seen.has(key)) continue;
      this.drop(frame);
      this.thumbs.delete(key);
    }
    list.replaceChildren(...items);
  }

  private thumbnail(variant: VariantEntry): HTMLElement {
    const node = variant.views[0] && latestUsable(variant.views[0], this.pending);
    let frame = this.thumbs.get(variant.key);
    const box = frame?.parentElement ?? create("div", "ws-frame-box");
    if (node && (!frame || signature(this.frameNodes.get(frame)) !== signature(node))) {
      if (frame) this.drop(frame);
      frame = this.place(box, node);
      this.thumbs.set(variant.key, frame);
    }
    return box;
  }

  private clearBoard(): void {
    for (const frame of this.thumbs.values()) this.drop(frame);
    this.thumbs.clear();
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

function latestUsable(view: ViewEntry, pending: ReadonlySet<string>): VersionNode | undefined {
  return [...view.revisions].reverse().find((node) => !pending.has(node.key));
}

/** Changes when the version shown or its file changes. */
function signature(node: VersionNode | undefined): string {
  return node ? `${node.key}#${String(node.versionHashes[String(node.version)] ?? "")}` : "";
}
