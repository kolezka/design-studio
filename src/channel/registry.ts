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
 * The channel for a caller in `projectDir`, or null. First choice is a channel started by one
 * of `ancestors`: the caller's own session, wherever it started. Then the newest in the same
 * project, then the newest in another worktree of the same git repository, since a session
 * started in the main checkout often works in a worktree.
 */
export function findChannel(projectDir: string, dir = registryDir(), ancestors: readonly number[] = []): ChannelEntry | null {
  const project = canonical(projectDir);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  const newest = (a: ChannelEntry | null, b: ChannelEntry) => (!a || b.startedAt > a.startedAt ? b : a);
  let own: ChannelEntry | null = null;
  let sameProject: ChannelEntry | null = null;
  let sameRepo: ChannelEntry | null = null;
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const entry = readEntry(join(dir, name));
    if (!entry || !isAlive(entry.pid)) continue;
    if (entry.ppid !== undefined && ancestors.includes(entry.ppid)) own = newest(own, entry);
    else if (canonical(entry.cwd) === project) sameProject = newest(sameProject, entry);
    else if (!own && !sameProject) {
      const repo = gitRepoOf(project);
      if (repo && gitRepoOf(entry.cwd) === repo) sameRepo = newest(sameRepo, entry);
    }
  }
  return own ?? sameProject ?? sameRepo;
}

/** This process and its parent, grandparent and so on, as far as `ps` can see. */
export function ancestorPids(start = process.pid): number[] {
  const pids: number[] = [];
  let pid = start;
  while (pid > 1 && pids.length < 32 && !pids.includes(pid)) {
    pids.push(pid);
    const result = Bun.spawnSync(["ps", "-o", "ppid=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
    const parent = Number.parseInt(result.stdout.toString().trim(), 10);
    if (!result.success || !Number.isSafeInteger(parent)) break;
    pid = parent;
  }
  return pids;
}

const repos = new Map<string, string | null>();

/** The git common dir shared by all worktrees of the repository holding `path`, or null. */
function gitRepoOf(path: string): string | null {
  const key = canonical(path);
  if (repos.has(key)) return repos.get(key)!;
  const result = Bun.spawnSync(["git", "-C", key, "rev-parse", "--path-format=absolute", "--git-common-dir"], { stdout: "pipe", stderr: "ignore" });
  const repo = result.success ? canonical(result.stdout.toString().trim()) : null;
  repos.set(key, repo);
  return repo;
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
