import { lstatSync } from "node:fs";
import { join } from "node:path";
import { titleOf } from "../../src/canvas/card";
import { buildGraph } from "../../src/canvas/graph/build";
import { versionInfo } from "../../src/canvas/workspace/version-info";
import { isDirectory, isMissingFile, readRegularFile } from "../../src/drafts/files";
import { scanDrafts } from "../../src/drafts/scan";
import { isDraftName, versionFile } from "../../src/shared/drafts";
import { instrumentDraft } from "../../src/server/instrument-draft";

export interface Revision {
  target: string;
  draft: string;
  version: number;
  title: string;
  change: string;
  parent?: string;
}

// The operator selects the root at launch. Neither the model nor the panel can change it.
function draftsDirectory(root: string): string {
  const dir = join(root, "drafts");
  if (!isDirectory(root) || !isDirectory(dir)) throw new Error("Expected real design and drafts directories.");
  return dir;
}

export function catalog(root: string): Revision[] {
  let dir: string;
  try {
    dir = draftsDirectory(root);
  } catch (error) {
    if (isMissingFile(error)) return [];
    throw error;
  }
  const nodes = buildGraph(scanDrafts(dir));
  return nodes.filter(node => node.version > 0).map(node => ({
    target: node.target,
    draft: node.id,
    version: node.version,
    title: [node.variant, titleOf(node)].filter(Boolean).join(" / ").slice(0, 150),
    change: versionInfo(node).change,
    parent: node.parentKey ?? undefined,
  })).sort((a, b) => a.target.localeCompare(b.target) || a.draft.localeCompare(b.draft) || b.version - a.version);
}

export function preview(root: string, { target, draft, version }: Pick<Revision, "target" | "draft" | "version">): string {
  if (!isDraftName(target) || !isDraftName(draft) || !Number.isSafeInteger(version) || version < 1) {
    throw new Error("Invalid revision.");
  }
  const targetDir = join(draftsDirectory(root), target);
  const draftDir = join(targetDir, draft);
  if (!isDirectory(targetDir) || !isDirectory(draftDir)) throw new Error("Expected real draft folders.");
  const file = join(draftDir, versionFile(version));
  if (lstatSync(file).size > 1024 * 1024) throw new Error("Draft exceeds 1 MiB.");
  return instrumentDraft(readRegularFile(file));
}
