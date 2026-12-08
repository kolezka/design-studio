import type { TargetDrafts } from "./drafts";

export type Theme = "light" | "dark";

/** Data the server inlines into the canvas page, read there as the global `initial`. */
export interface CanvasBootstrap {
  projectName: string;
  root: string;
  theme: Theme;
  /** True for `?theme=auto`: follow the colour scheme of the browser or host page until the user picks one. */
  followSystem: boolean;
  /** Size of the draft previews in CSS pixels. */
  width: number;
  height: number;
  targets: TargetDrafts[];
  /** Proves to the server that a prompt comes from this page. Behind DSH the host checks the origin instead. */
  promptToken: string;
}

export function themeFrom(value: unknown): Theme {
  return value === "dark" ? "dark" : "light";
}
