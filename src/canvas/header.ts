import type { CanvasBootstrap, Theme } from "../shared/bootstrap";
import { byId } from "./dom";

export interface PreviewSize {
  width: number;
  height: number;
}

/** What the preview shows: the size and the resolved theme, never "auto". */
export type PreviewSettings = PreviewSize & { theme: Theme };

const DEVICES: Record<string, PreviewSize> = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 768, height: 1024 },
  phone: { width: 390, height: 844 },
};

export interface HeaderHandlers {
  onTheme(theme: Theme): void;
  onSize(size: PreviewSize): void;
}

/**
 * The project name and the theme and size switches. The switches stay links, so the
 * address still names the view, but a plain click changes the open canvas in place.
 */
export class Header {
  private theme: Theme;
  private size: PreviewSize;
  /** Until the user picks a theme, an embedded canvas follows its host's colour scheme. */
  private followingSystem: boolean;

  constructor(bootstrap: CanvasBootstrap, private readonly handlers: HeaderHandlers) {
    this.theme = bootstrap.theme;
    this.size = { width: bootstrap.width, height: bootstrap.height };
    this.followingSystem = bootstrap.followSystem;
    const project = byId("project");
    project.textContent = bootstrap.projectName;
    project.title = bootstrap.root;

    for (const theme of ["light", "dark"] as const) {
      this.onPlainClick(theme, () => {
        this.followingSystem = false;
        this.setTheme(theme);
      });
    }
    for (const [device, size] of Object.entries(DEVICES)) this.onPlainClick(device, () => this.setSize(size));
    if (this.followingSystem) this.followSystemScheme();
    this.render();
  }

  get currentTheme(): Theme {
    return this.theme;
  }

  /** A fresh copy each time, so a captured request never changes with the header. */
  get currentPreview(): PreviewSettings {
    return { width: this.size.width, height: this.size.height, theme: this.theme };
  }

  private setTheme(theme: Theme): void {
    if (theme === this.theme) return;
    this.theme = theme;
    this.render();
    this.handlers.onTheme(theme);
  }

  private setSize(size: PreviewSize): void {
    if (size.width === this.size.width && size.height === this.size.height) return;
    this.size = size;
    this.render();
    this.handlers.onSize(size);
  }

  private followSystemScheme(): void {
    const dark = matchMedia("(prefers-color-scheme: dark)");
    this.theme = dark.matches ? "dark" : "light";
    dark.addEventListener("change", () => {
      if (this.followingSystem) this.setTheme(dark.matches ? "dark" : "light");
    });
  }

  /** Marks the current choices, points every link at its view and keeps the address in step. */
  private render(): void {
    document.documentElement.dataset.theme = this.theme;
    for (const choice of ["light", "dark"] as const) link(choice, address(choice, this.size), choice === this.theme);
    for (const [device, size] of Object.entries(DEVICES)) link(device, address(this.theme, size), sameSize(size, this.size));
    const query = new URLSearchParams(location.search);
    query.set("theme", this.followingSystem ? "auto" : this.theme);
    query.set("w", String(this.size.width));
    query.set("h", String(this.size.height));
    history.replaceState(history.state, "", `?${query}${location.hash}`);
  }

  /** A modified click (new tab, new window) keeps its normal link behaviour. */
  private onPlainClick(id: string, action: () => void): void {
    byId<HTMLAnchorElement>(id).addEventListener("click", (event) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      action();
    });
  }
}

function address(theme: Theme, size: PreviewSize): string {
  return `?theme=${theme}&w=${size.width}&h=${size.height}`;
}

function sameSize(a: PreviewSize, b: PreviewSize): boolean {
  return a.width === b.width && a.height === b.height;
}

function link(id: string, href: string, isCurrent: boolean): void {
  const anchor = byId<HTMLAnchorElement>(id);
  anchor.href = href;
  if (isCurrent) anchor.setAttribute("aria-current", "page");
  else anchor.removeAttribute("aria-current");
}
