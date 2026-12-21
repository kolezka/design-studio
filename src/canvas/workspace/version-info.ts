// What meta.json says about one version beyond its parent: a one-line change note and the
// result of the agent's last check. Both are optional, so older meta files stay valid.
import { isRecord } from "../../shared/guards";
import type { VersionNode } from "../graph/types";

export type CheckStatus = "pending" | "passed" | "failed";

export interface CheckResult {
  status: CheckStatus;
  /** When the check finished or started, as written (an ISO date); empty when not given. */
  at: string;
  /** One line, such as "1440x900 dark: no page errors"; empty when not given. */
  summary: string;
}

export interface VersionInfo {
  /** `meta.versions.vN.change`, trimmed to one line; empty when absent or not a string. */
  change: string;
  check: CheckResult | null;
}

const MAX_LINE = 240;
const STATUSES: readonly string[] = ["pending", "passed", "failed"];

export function versionInfo(node: Pick<VersionNode, "meta" | "metaError" | "version" | "versionDigests">): VersionInfo {
  const none: VersionInfo = { change: "", check: null };
  if (node.metaError || !isRecord(node.meta.versions)) return none;
  const entry = node.meta.versions[`v${node.version}`];
  if (!isRecord(entry)) return none;
  // A result for other content (the file was rewritten in place since) is no result for this file.
  // A check without `sha256`, as older meta files have, cannot be tied to the file and stands as written.
  const sha256 = isRecord(entry.check) && typeof entry.check.sha256 === "string" ? entry.check.sha256.trim().toLowerCase() : "";
  const current = !sha256 || node.versionDigests?.[String(node.version)] === sha256;
  return { change: oneLine(entry.change), check: current ? readCheck(entry.check) : null };
}

function readCheck(value: unknown): CheckResult | null {
  if (!isRecord(value) || typeof value.status !== "string" || !STATUSES.includes(value.status)) return null;
  return { status: value.status as CheckStatus, at: oneLine(value.at), summary: oneLine(value.summary) };
}

function oneLine(value: unknown): string {
  if (typeof value !== "string") return "";
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > MAX_LINE ? `${flat.slice(0, MAX_LINE - 1)}…` : flat;
}

/** Short label for a check, as the strip and cards show it. */
export function checkLabel(check: CheckResult | null): string {
  if (!check) return "";
  return check.status === "passed" ? "Checked" : check.status === "failed" ? "Check failed" : "Checks pending";
}
