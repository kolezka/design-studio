import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CompletionStateError, CompletionStore, isCompletionKey } from "../../src/server/completion-store";

const scratch = mkdtempSync(join(tmpdir(), "design-completion-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let counter = 0;
/** A fresh design root and state folder, side by side, never one inside the other. */
function fixture() {
  const base = join(scratch, `case-${counter++}`);
  const root = join(base, "project", ".design");
  const state = join(base, "state");
  mkdirSync(join(root, "drafts"), { recursive: true });
  return { base, root, state };
}

describe("completion keys", () => {
  test("variant:<name> and draft:<target>/<id> with safe names only", () => {
    for (const key of ["variant:calm", "variant:v2.dark", "draft:home/bold", "draft:a_b/c-d"]) expect(isCompletionKey(key)).toBe(true);
    for (const key of ["variant:", "variant:../x", "variant:a/b", "draft:home", "draft:home/", "draft:/bold", "draft:a/b/c", "draft:../x", "other:calm", "calm", "", 7, null]) expect(isCompletionKey(key)).toBe(false);
  });
});

describe("the completion store", () => {
  test("a missing record reads as nothing done", () => {
    const { root, state } = fixture();
    expect(new CompletionStore(root, state).read()).toEqual([]);
  });

  test("marks persist across instances, sorted and without duplicates, and can be undone", async () => {
    const { root, state } = fixture();
    const store = new CompletionStore(root, state);
    expect(await store.set("variant:calm", true)).toEqual(["variant:calm"]);
    expect(await store.set("draft:home/bold", true)).toEqual(["draft:home/bold", "variant:calm"]);
    expect(await store.set("variant:calm", true)).toEqual(["draft:home/bold", "variant:calm"]);
    expect(new CompletionStore(root, state).read()).toEqual(["draft:home/bold", "variant:calm"]);
    expect(await store.set("variant:calm", false)).toEqual(["draft:home/bold"]);
    expect(new CompletionStore(root, state).read()).toEqual(["draft:home/bold"]);
  });

  test("an invalid key is refused and nothing is written", async () => {
    const { root, state } = fixture();
    const store = new CompletionStore(root, state);
    await expect(store.set("variant:../escape", true)).rejects.toThrow();
    expect(existsSync(store.file)).toBe(false);
  });

  test("nothing is written under the design root, and the record is private", async () => {
    const { root, state } = fixture();
    const store = new CompletionStore(root, state);
    await store.set("variant:calm", true);
    expect(readdirSync(join(root, "drafts"))).toEqual([]);
    expect(readdirSync(root)).toEqual(["drafts"]);
    expect(store.file.startsWith(realpathSync(state))).toBe(true);
    expect(statSync(store.file).mode & 0o077).toBe(0);
    // No temporary or lock file is left behind.
    expect(readdirSync(join(realpathSync(state), "completion"))).toEqual([store.file.split("/").pop()!]);
  });

  test("each canonical root has its own record; a linked path to the same root shares it", async () => {
    const one = fixture();
    const two = fixture();
    await new CompletionStore(one.root, one.state).set("variant:calm", true);
    expect(new CompletionStore(two.root, one.state).read()).toEqual([]);
    const alias = join(one.base, "alias");
    symlinkSync(one.root, alias);
    expect(new CompletionStore(alias, one.state).read()).toEqual(["variant:calm"]);
  });

  test("a state folder inside the consumer checkout is refused", () => {
    const { root, base } = fixture();
    expect(() => new CompletionStore(root, join(base, "project", "state"))).toThrow(CompletionStateError);
    expect(() => new CompletionStore(root, join(root, "state"))).toThrow(CompletionStateError);
  });

  test("a two-dot prefix in a directory name is not a parent segment", async () => {
    const { root, base } = fixture();
    const inside = join(base, "project", "..cache");
    expect(() => new CompletionStore(root, inside)).toThrow("inside the design checkout");
    expect(existsSync(inside)).toBe(false);
    const outside = new CompletionStore(root, join(base, "..cache"));
    expect(await outside.set("variant:calm", true)).toEqual(["variant:calm"]);
  });

  test("a refused state folder that does not exist yet is not created", () => {
    const { root, base } = fixture();
    const project = join(base, "project");
    const before = readdirSync(project, { recursive: true }).sort();
    expect(() => new CompletionStore(root, join(project, "new", "state"))).toThrow(CompletionStateError);
    expect(existsSync(join(project, "new"))).toBe(false);
    // Reached through a link from outside, it is refused the same way.
    symlinkSync(project, join(base, "into-project"));
    expect(() => new CompletionStore(root, join(base, "into-project", "other"))).toThrow(CompletionStateError);
    expect(readdirSync(project, { recursive: true }).sort()).toEqual(before);
  });

  test("a completion subfolder linked into the checkout is refused before anything is written", () => {
    const { root, base, state } = fixture();
    mkdirSync(state);
    const inside = join(base, "project", "inside");
    mkdirSync(inside);
    symlinkSync(inside, join(state, "completion"));
    expect(() => new CompletionStore(root, state)).toThrow(CompletionStateError);
    expect(readdirSync(inside)).toEqual([]);
  });

  test("a completion subfolder linked elsewhere is written where it leads", async () => {
    const { root, base, state } = fixture();
    mkdirSync(state);
    const elsewhere = join(base, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(state, "completion"));
    const store = new CompletionStore(root, state);
    expect(store.file.startsWith(realpathSync(elsewhere))).toBe(true);
    await store.set("variant:calm", true);
    expect(new CompletionStore(root, state).read()).toEqual(["variant:calm"]);
  });

  test("a held lock, however old, does not let a write through or get taken over", async () => {
    const { root, state } = fixture();
    const store = new CompletionStore(root, state, { lockWaitMs: 150 });
    await store.set("variant:calm", true);
    const lock = `${store.file}.lock`;
    writeFileSync(lock, "12345\n");
    const hourAgo = new Date(Date.now() - 3_600_000);
    utimesSync(lock, hourAgo, hourAgo);
    const record = readFileSync(store.file, "utf8");
    const refused = store.set("variant:other", true);
    await expect(refused).rejects.toThrow(CompletionStateError);
    await expect(refused).rejects.toThrow(lock);
    expect(readFileSync(store.file, "utf8")).toBe(record);
    expect(readFileSync(lock, "utf8")).toBe("12345\n");
    // Recovery is explicit: once the lock is removed, writes work again.
    rmSync(lock);
    expect(await store.set("variant:other", true)).toEqual(["variant:calm", "variant:other"]);
  });

  describe("a corrupt record fails closed", () => {
    const corruptions: Record<string, (file: string, root: string) => void> = {
      "not JSON": (file) => writeFileSync(file, "{ not json"),
      "truncated JSON": (file, root) => writeFileSync(file, JSON.stringify({ format: 1, root, done: ["variant:calm"] }).slice(0, -3)),
      "not an object": (file) => writeFileSync(file, "[]"),
      "unknown format": (file, root) => writeFileSync(file, JSON.stringify({ format: 99, root, done: [] })),
      "another root": (file) => writeFileSync(file, JSON.stringify({ format: 1, root: "/somewhere/else", done: [] })),
      "done not a list": (file, root) => writeFileSync(file, JSON.stringify({ format: 1, root, done: "variant:calm" })),
      "invalid key": (file, root) => writeFileSync(file, JSON.stringify({ format: 1, root, done: ["variant:calm", "variant:../x"] })),
      "a directory": (file) => mkdirSync(file),
    };
    for (const [name, corrupt] of Object.entries(corruptions)) {
      test(name, async () => {
        const { root, state } = fixture();
        const store = new CompletionStore(root, state);
        // Positive control: the same store reads and writes a valid record first.
        await store.set("variant:calm", true);
        expect(store.read()).toEqual(["variant:calm"]);
        rmSync(store.file);
        corrupt(store.file, store.root);
        const before = existsSync(store.file) && statSync(store.file).isFile() ? readFileSync(store.file, "utf8") : null;
        expect(() => store.read()).toThrow(CompletionStateError);
        // A write must not replace what it could not read.
        await expect(store.set("variant:other", true)).rejects.toThrow(CompletionStateError);
        if (before !== null) expect(readFileSync(store.file, "utf8")).toBe(before);
      });
    }
  });

  test("concurrent writers in one process lose no mark", async () => {
    const { root, state } = fixture();
    const keys = Array.from({ length: 40 }, (_, index) => `variant:v${index}`);
    await Promise.all(keys.map((key) => new CompletionStore(root, state).set(key, true)));
    expect(new CompletionStore(root, state).read()).toEqual([...keys].sort());
  });

  test("concurrent writers in separate processes lose no mark", async () => {
    const { root, state } = fixture();
    const module = new URL("../../src/server/completion-store.ts", import.meta.url).pathname;
    const script = `const { CompletionStore } = await import(${JSON.stringify(module)}); const [root, state, prefix] = process.argv.slice(-3); const store = new CompletionStore(root, state); for (let i = 0; i < 10; i++) await store.set("variant:" + prefix + i, true);`;
    const children = ["a", "b", "c", "d"].map((prefix) => Bun.spawn(["bun", "-e", script, root, state, prefix], { stderr: "pipe" }));
    const codes = await Promise.all(children.map((child) => child.exited));
    expect(codes).toEqual([0, 0, 0, 0]);
    const expected = ["a", "b", "c", "d"].flatMap((prefix) => Array.from({ length: 10 }, (_, i) => `variant:${prefix}${i}`)).sort();
    expect(new CompletionStore(root, state).read()).toEqual(expected);
  }, 30_000);
});
