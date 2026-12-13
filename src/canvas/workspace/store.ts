// Done state lives on the server (`api/workspace`); the last viewed variant in this browser.
import { isRecord } from "../../shared/guards";

export class WorkspaceReadError extends Error {}

export interface WorkspaceState {
  done: Set<string>;
}

/** Throws on anything but `{ done: string[] }`: an unreadable list must not look like "nothing done". */
export function parseWorkspaceState(value: unknown): WorkspaceState {
  if (!isRecord(value) || !Array.isArray(value.done) || !value.done.every((key) => typeof key === "string")) {
    throw new WorkspaceReadError("The workspace state is malformed");
  }
  return { done: new Set(value.done as string[]) };
}

export class WorkspaceStore {
  constructor(
    private readonly token: string,
    private readonly root: string,
  ) {}

  async load(): Promise<WorkspaceState> {
    let response: Response;
    try {
      // Relative, so it works under the DSH prefix.
      response = await fetch("api/workspace", { cache: "no-store", headers: { "x-design-studio-token": this.token } });
    } catch {
      throw new WorkspaceReadError("The canvas server is not answering");
    }
    if (!response.ok) throw new WorkspaceReadError(`Cannot read the workspace state (HTTP ${response.status})`);
    return parseWorkspaceState(await response.json().catch(() => null));
  }

  /** Resolves with the server's new state, or throws with a message to show. */
  async setDone(key: string, done: boolean): Promise<WorkspaceState> {
    let response: Response;
    try {
      response = await fetch("api/workspace", {
        method: "POST",
        headers: { "content-type": "application/json", "x-design-studio-token": this.token },
        body: JSON.stringify({ key, done }),
      });
    } catch {
      throw new WorkspaceReadError("The canvas server is not answering");
    }
    if (!response.ok) throw new WorkspaceReadError(`Could not save (HTTP ${response.status})`);
    return parseWorkspaceState(await response.json().catch(() => null));
  }

  lastViewed(): string[] {
    try {
      const visits: unknown = JSON.parse(localStorage.getItem(this.storageKey()) ?? "[]");
      return Array.isArray(visits) ? visits.filter((key): key is string => typeof key === "string") : [];
    } catch {
      // This is a per-browser preference; the project's completion record is unaffected.
      return [];
    }
  }

  rememberViewed(key: string): void {
    try {
      localStorage.setItem(this.storageKey(), JSON.stringify([key, ...this.lastViewed().filter((visit) => visit !== key)]));
    } catch {
      // Private windows may refuse storage; entry then falls back to the newest variant.
    }
  }

  private storageKey(): string {
    return `design-studio:last-viewed:${this.root}`;
  }
}
