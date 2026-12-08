import type { WritingDraft } from "../../shared/activity";
import { isRecord } from "../../shared/guards";
import { versionKey } from "./types";

export interface PendingDrafts {
  /** The server's draft list plus a version for every file that is still being written. */
  targets: unknown;
  /** Versions that exist only because the agent is writing them: placeholders on the canvas. */
  pending: Set<string>;
  /** Every version the agent is writing, new or existing. */
  writing: Set<string>;
}

/**
 * Adds the versions the agent is writing to the server's draft list, so a new version
 * gets its card, in the right place, before the file is there. The fingerprint changes
 * once the real file arrives, which makes the canvas load its preview.
 */
export function withPending(targets: unknown, writing: WritingDraft[]): PendingDrafts {
  const result: PendingDrafts = { targets, pending: new Set(), writing: new Set() };
  if (!writing.length || !Array.isArray(targets)) return result;
  const groups: unknown[] = structuredClone(targets);
  for (const item of writing) {
    const key = versionKey(item.target, item.draft, item.version);
    result.writing.add(key);
    let group = groups.find((candidate) => isRecord(candidate) && candidate.target === item.target);
    if (!group) groups.push((group = { target: item.target, drafts: [] }));
    if (!isRecord(group) || !Array.isArray(group.drafts)) continue;
    let draft = group.drafts.find((candidate) => isRecord(candidate) && candidate.id === item.draft);
    if (!draft) group.drafts.push((draft = { target: item.target, id: item.draft, meta: {}, metaError: null, versions: [], versionHashes: {} }));
    if (!isRecord(draft) || !Array.isArray(draft.versions)) continue;
    if (draft.versions.includes(item.version)) continue;
    draft.versions.push(item.version);
    draft.versionHashes = { ...(isRecord(draft.versionHashes) ? draft.versionHashes : {}), [item.version]: `pending:${item.since}` };
    result.pending.add(key);
  }
  result.targets = groups;
  return result;
}
