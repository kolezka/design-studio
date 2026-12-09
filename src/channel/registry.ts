// Where a running channel server tells canvas servers how to reach it. One file per
// process, readable only by this user, removed when the session ends.
import { chmodSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isRecord } from "../shared/guards";

export interface ChannelEntry {
  pid: number;
  /** The Claude Code process that started this server; `design-studio inbox` uses it to find its own session's server. */
  ppid?: number;
  port: number;
  /** Secret the canvas server sends with every request; nothing else on the machine has it. */
  token: string;
  /** The project the Claude Code session runs in. */
  cwd: string;
  startedAt: number;
}

export function registryDir(): string {
  return process.env.DESIGN_STUDIO_CHANNELS_DIR || join(homedir(), ".cache", "design-studio", "channels");
}

export function register(entry: ChannelEntry, dir = registryDir()): () => void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${entry.pid}.json`);
  writeFileSync(file, JSON.stringify(entry), { mode: 0o600 });
  chmodSync(file, 0o600);
  return () => rmSync(file, { force: true });
}

/**
 * The newest live channel whose session runs in `projectDir`, or null. With `ancestors`, a
 * channel started by one of those processes wins: that is the caller's own session.
 */
export function findChannel(projectDir: string, dir = registryDir(), ancestors: readonly number[] = []): ChannelEntry | null {
  const project = canonical(projectDir);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  let best: ChannelEntry | null = null;
  let own: ChannelEntry | null = null;
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const entry = readEntry(join(dir, name));
    if (!entry || canonical(entry.cwd) !== project || !isAlive(entry.pid)) continue;
    if (!best || entry.startedAt > best.startedAt) best = entry;
    if (entry.ppid !== undefined && ancestors.includes(entry.ppid) && (!own || entry.startedAt > own.startedAt)) own = entry;
  }
  return own ?? best;
}

function readEntry(file: string): ChannelEntry | null {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!isRecord(value)) return null;
    const { pid, ppid, port, token, cwd, startedAt } = value;
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(port) || typeof token !== "string" || token.length < 32) return null;
    if (typeof cwd !== "string" || typeof startedAt !== "number") return null;
    const entry: ChannelEntry = { pid: pid as number, port: port as number, token, cwd, startedAt };
    if (Number.isSafeInteger(ppid)) entry.ppid = ppid as number;
    return entry;
  } catch {
    return null;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // ESRCH: gone. EPERM: another user's process reusing the pid, so not ours either.
    return false;
  }
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
