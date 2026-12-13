// Which variants and drafts the user marked done, for one design root. The record lives in
// private app state outside the consumer's checkout, so the design folder stays read-only.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isMissingFile, readRegularFile } from "../drafts/files";
import { isDraftName } from "../shared/drafts";
import { isRecord } from "../shared/guards";

const FORMAT = 1;
const MAX_KEYS = 5000;
// Far longer than any write takes. A lock is never taken over by age: its owner may only be suspended.
const LOCK_WAIT_MS = 5000;

/** The record cannot be trusted, or the store cannot be used. Never read as "nothing done". */
export class CompletionStateError extends Error {}

/** `variant:<name>` or `draft:<target>/<id>`, each name one safe path segment. */
export function isCompletionKey(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.startsWith("variant:")) return isDraftName(value.slice("variant:".length));
  if (!value.startsWith("draft:")) return false;
  const parts = value.slice("draft:".length).split("/");
  return parts.length === 2 && parts.every(isDraftName);
}

/** Per-user app state: `DESIGN_STUDIO_STATE_DIR`, else the platform's usual place. */
export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DESIGN_STUDIO_STATE_DIR) return env.DESIGN_STUDIO_STATE_DIR;
  if (platform() === "darwin") return join(homedir(), "Library", "Application Support", "design-studio");
  return join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "design-studio");
}

export class CompletionStore {
  /** The design root with every link resolved, so two paths to one root share a record. */
  readonly root: string;
  readonly file: string;
  readonly #lock: string;

  readonly #lockWaitMs: number;

  constructor(root: string, stateDir: string = defaultStateDir(), { lockWaitMs = LOCK_WAIT_MS }: { lockWaitMs?: number } = {}) {
    this.root = realpathSync(root);
    this.#lockWaitMs = lockWaitMs;
    const checkout = checkoutOf(this.root);
    // Checked before anything is created, so a refused folder leaves the checkout untouched.
    const refuseInside = (path: string) => {
      if (isInside(path, checkout)) throw new CompletionStateError(`The state folder ${path} is inside the design checkout ${checkout}.`);
    };
    refuseInside(resolveExisting(stateDir));
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const state = realpathSync(stateDir);
    refuseInside(state);
    mkdirSync(join(state, "completion"), { recursive: true, mode: 0o700 });
    // The subfolder may itself be a link; write only where it really leads.
    const dir = realpathSync(join(state, "completion"));
    refuseInside(dir);
    this.file = join(dir, `${createHash("sha256").update(this.root).digest("hex").slice(0, 32)}.json`);
    this.#lock = `${this.file}.lock`;
  }

  /** Sorted keys marked done. Throws `CompletionStateError` when the record is unreadable or malformed. */
  read(): string[] {
    let text: string;
    try {
      text = readRegularFile(this.file);
    } catch (error) {
      if (isMissingFile(error)) return [];
      throw new CompletionStateError(`Cannot read the completion record ${this.file}: ${reason(error)}`);
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (error) {
      throw new CompletionStateError(`The completion record ${this.file} is not valid JSON: ${reason(error)}`);
    }
    if (!isRecord(value) || value.format !== FORMAT || value.root !== this.root || !Array.isArray(value.done) || !value.done.every(isCompletionKey)) {
      throw new CompletionStateError(`The completion record ${this.file} is malformed or belongs to another design root.`);
    }
    return [...new Set(value.done)].sort();
  }

  /** Marks or unmarks one key and returns the keys now done. A record it cannot read is left untouched. */
  async set(key: string, done: boolean): Promise<string[]> {
    if (!isCompletionKey(key)) throw new TypeError(`Invalid completion key: ${key}`);
    return this.#locked(async () => {
      const current = new Set(this.read());
      if (current.has(key) === done) return [...current].sort();
      if (done) current.add(key);
      else current.delete(key);
      if (current.size > MAX_KEYS) throw new CompletionStateError(`More than ${MAX_KEYS} completion marks.`);
      const next = [...current].sort();
      await this.#write(next);
      return next;
    });
  }

  /** Write then rename, so a reader sees the old record or the new one, never part of one. */
  async #write(done: string[]): Promise<void> {
    const temporary = `${this.file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify({ format: FORMAT, root: this.root, done })}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(temporary, this.file);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  /** One writer at a time across processes: read, change and write happen under an exclusive lock file. */
  async #locked<T>(work: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + this.#lockWaitMs;
    for (;;) {
      try {
        const handle = await open(this.#lock, "wx", 0o600);
        try {
          await handle.writeFile(`${process.pid}\n`);
        } finally {
          await handle.close();
        }
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      if (Date.now() > deadline) {
        throw new CompletionStateError(
          `Another write holds the completion lock ${this.#lock}. If no design canvas is running, a crashed one left it: remove that file and try again.`,
        );
      }
      await Bun.sleep(2 + Math.random() * 8);
    }
    try {
      return await work();
    } finally {
      await rm(this.#lock, { force: true });
    }
  }
}

/** The consumer's checkout: the folder holding `.design`, or the root itself when it has no such part. */
function checkoutOf(root: string): string {
  const parts = root.split(sep);
  const index = parts.lastIndexOf(".design");
  return index > 0 ? parts.slice(0, index).join(sep) || sep : root;
}

/** The path with links resolved as far as it exists, without creating anything. */
function resolveExisting(path: string): string {
  const absolute = resolve(path);
  if (existsSync(absolute)) return realpathSync(absolute);
  const parent = dirname(absolute);
  return parent === absolute ? absolute : join(resolveExisting(parent), basename(absolute));
}

function isInside(path: string, folder: string): boolean {
  const rel = relative(folder, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
