// What the agent is writing right now. A tool hook drops one marker file per draft
// version while a Write or Edit on it runs; the canvas server reports the markers.
import { isDraftName } from "./drafts";
import { isRecord } from "./guards";

/** Folder inside the design directory for live state. Never part of the design history. */
export const LIVE_DIR = ".live";
export const WRITING_DIR = "writing";
/** A marker older than this is left over from a crash or a missed hook and is ignored. */
export const STALE_MARKER_MS = 120_000;

export interface DraftVersionRef {
  target: string;
  draft: string;
  version: number;
}

export interface WritingDraft extends DraftVersionRef {
  /** When the write started, in milliseconds since the epoch. */
  since: number;
}

// `~` cannot appear in a target or draft name, so it separates them safely.
const MARKER = /^([^~]+)~([^~]+)~v(\d+)$/;

export function markerName({ target, draft, version }: DraftVersionRef): string {
  return `${target}~${draft}~v${version}`;
}

export function readMarkerName(name: string): DraftVersionRef | null {
  const [, target, draft, version] = MARKER.exec(name) ?? [];
  if (!isDraftName(target) || !isDraftName(draft) || version === undefined) return null;
  return { target, draft, version: Number(version) };
}

/**
 * The design directory and draft version of a file path, or null when the path is not a
 * draft version. Only `.design` and `.design/briefs/<slug>` count, so a hook never writes
 * into a folder that merely happens to contain `drafts/`.
 */
export function draftVersionOfPath(path: string): (DraftVersionRef & { root: string }) | null {
  const match = /^(.*\/\.design(?:\/briefs\/[a-z0-9][a-z0-9-]{0,79})?)\/drafts\/([^/]+)\/([^/]+)\/v(\d+)\.html$/.exec(path.replaceAll("\\", "/"));
  if (!match) return null;
  const [, root, target, draft, version] = match;
  if (!root || !isDraftName(target) || !isDraftName(draft)) return null;
  return { root, target, draft, version: Number(version) };
}

/** Checks the `activity` event the canvas receives. Anything malformed is dropped. */
export function readWritingList(value: unknown): WritingDraft[] {
  if (!isRecord(value) || !Array.isArray(value.writing)) return [];
  return value.writing.filter(
    (item): item is WritingDraft =>
      isRecord(item) &&
      isDraftName(item.target) &&
      isDraftName(item.draft) &&
      Number.isSafeInteger(item.version) &&
      (item.version as number) >= 0 &&
      typeof item.since === "number",
  );
}
