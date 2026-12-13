// The workspace sees the drafts as directions (variants), each with views and their revisions.
// A draft that declares a variant joins it; any other draft is a direction of its own.
import { isRecord } from "../../shared/guards";
import type { VersionNode } from "../graph/types";

/** One draft inside a variant: a view of the design, with its revisions oldest first. */
export interface ViewEntry {
  /** `<target>/<draft>`. */
  key: string;
  target: string;
  draftId: string;
  revisions: VersionNode[];
  latest: VersionNode;
}

export interface VariantEntry {
  /** `variant:<name>` or `draft:<target>/<id>`, the key the server stores done state under. */
  key: string;
  /** The variant name, or `<target>/<id>` for a draft without one. */
  name: string;
  legacy: boolean;
  views: ViewEntry[];
  /** Creation time of its oldest draft, in milliseconds; 0 when unknown. */
  createdAt: number;
}

export type Entry = { screen: "editor"; variant: string } | { screen: "board" } | { screen: "empty" };

export function variantKeyOf(node: Pick<VersionNode, "variant" | "target" | "id">): string {
  return node.variant ? `variant:${node.variant}` : `draft:${node.target}/${node.id}`;
}

/** `createdAt` of every draft, by `<target>/<draft>`. Anything unusable counts as oldest. */
export function readCreatedAt(targets: unknown): Map<string, number> {
  const created = new Map<string, number>();
  if (!Array.isArray(targets)) return created;
  for (const target of targets) {
    if (!isRecord(target) || !Array.isArray(target.drafts)) continue;
    for (const draft of target.drafts) {
      if (!isRecord(draft) || typeof draft.target !== "string" || typeof draft.id !== "string") continue;
      const at = draft.createdAt;
      created.set(`${draft.target}/${draft.id}`, typeof at === "number" && Number.isFinite(at) && at > 0 ? at : 0);
    }
  }
  return created;
}

/** Variants oldest first, views in name order, revisions oldest first. */
export function groupVariants(nodes: readonly VersionNode[], createdAt: ReadonlyMap<string, number>): VariantEntry[] {
  const variants = new Map<string, VariantEntry>();
  const views = new Map<string, ViewEntry>();
  for (const node of nodes) {
    const key = variantKeyOf(node);
    let variant = variants.get(key);
    if (!variant) {
      variant = { key, name: node.variant ?? `${node.target}/${node.id}`, legacy: !node.variant, views: [], createdAt: Number.POSITIVE_INFINITY };
      variants.set(key, variant);
    }
    const viewKey = `${node.target}/${node.id}`;
    let view = views.get(viewKey);
    if (!view) {
      view = { key: viewKey, target: node.target, draftId: node.id, revisions: [], latest: node };
      views.set(viewKey, view);
      variant.views.push(view);
      variant.createdAt = Math.min(variant.createdAt, createdAt.get(viewKey) ?? 0);
    }
    view.revisions.push(node);
  }
  for (const view of views.values()) {
    view.revisions.sort((a, b) => a.version - b.version);
    view.latest = view.revisions[view.revisions.length - 1]!;
  }
  for (const variant of variants.values()) variant.views.sort((a, b) => compare(a.key, b.key));
  return [...variants.values()].sort((a, b) => a.createdAt - b.createdAt || compare(a.key, b.key));
}

/** The screen the canvas opens on. Used only on entry; navigation after that is the user's. */
export function chooseEntry(variants: readonly VariantEntry[], done: ReadonlySet<string>, lastViewed: readonly string[]): Entry {
  if (!variants.length) return { screen: "empty" };
  const open = variants.filter((variant) => !done.has(variant.key));
  if (!open.length) return { screen: "board" };
  const unfinished = new Set(open.map((variant) => variant.key));
  const last = lastViewed.find((key) => unfinished.has(key));
  // `variants` is sorted oldest first, so the newest unfinished one is the last.
  return { screen: "editor", variant: last ?? open[open.length - 1]!.key };
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
