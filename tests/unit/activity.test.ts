import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGraph } from "../../src/canvas/graph/build";
import { compareGraphs } from "../../src/canvas/graph/changes";
import { withPending } from "../../src/canvas/graph/pending";
import { record } from "../../src/cli/activity";
import { draftVersionOfPath, markerName, readMarkerName, readWritingList } from "../../src/shared/activity";
import { readPromptRequest } from "../../src/shared/chat";

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("which files count as draft versions", () => {
  test("versions under .design and under a brief are recognised with their design directory", () => {
    expect(draftVersionOfPath("/p/.design/drafts/home/hero/v3.html")).toEqual({ root: "/p/.design", target: "home", draft: "hero", version: 3 });
    expect(draftVersionOfPath("/p/.design/briefs/new-nav/drafts/nav/a/v1.html")).toEqual({ root: "/p/.design/briefs/new-nav", target: "nav", draft: "a", version: 1 });
  });

  test("anything else is ignored, so the hook never writes outside a design directory", () => {
    for (const path of [
      "/p/drafts/home/hero/v1.html",
      "/p/.design/drafts/home/hero/meta.json",
      "/p/.design/drafts/home/hero/v1.htm",
      "/p/.design/drafts/home/../hero/v1.html",
      "/p/.design/drafts/home/hero/nested/v1.html",
      "/p/.design/briefs/Bad Slug/drafts/home/hero/v1.html",
    ]) {
      expect(draftVersionOfPath(path)).toBeNull();
    }
  });

  test("marker names round-trip and reject unsafe names", () => {
    const ref = { target: "home", draft: "two-column", version: 12 };
    expect(readMarkerName(markerName(ref))).toEqual(ref);
    expect(readMarkerName("..~x~v1")).toBeNull();
    expect(readMarkerName("home~hero~v")).toBeNull();
    expect(readMarkerName(".gitignore")).toBeNull();
  });

  test("the activity list from the server is checked item by item", () => {
    const good = { target: "home", draft: "hero", version: 2, since: 5 };
    expect(readWritingList({ writing: [good, { ...good, target: "../x" }, { ...good, version: -1 }, null] })).toEqual([good]);
    expect(readWritingList("nope")).toEqual([]);
  });
});

describe("the activity hook", () => {
  const project = () => {
    const dir = mkdtempSync(join(tmpdir(), "activity-hook-"));
    scratch.push(dir);
    mkdirSync(join(dir, ".design", "drafts"), { recursive: true });
    return dir;
  };

  test("marks a version before the write and clears the mark after it, also when the write fails", () => {
    const dir = project();
    const writing = join(dir, ".design", ".live", "writing");
    const hook = (event: string) => record({ hook_event_name: event, tool_name: "Write", cwd: dir, tool_input: { file_path: ".design/drafts/home/hero/v2.html" } });

    hook("PreToolUse");
    expect(readdirSync(writing)).toEqual(["home~hero~v2"]);
    expect(existsSync(join(dir, ".design", ".live", ".gitignore"))).toBe(true);
    hook("PostToolUse");
    expect(readdirSync(writing)).toEqual([]);
    hook("PreToolUse");
    hook("PostToolUseFailure");
    expect(readdirSync(writing)).toEqual([]);
  });

  test("other files and malformed input leave the project untouched", () => {
    const dir = project();
    record({ hook_event_name: "PreToolUse", cwd: dir, tool_input: { file_path: join(dir, "src", "app.ts") } });
    record({ hook_event_name: "PreToolUse", cwd: dir, tool_input: {} });
    record(null);
    record({ hook_event_name: "Stop", cwd: dir, tool_input: { file_path: join(dir, ".design/drafts/home/hero/v1.html") } });
    expect(existsSync(join(dir, ".design", ".live"))).toBe(false);
  });

  test("symlinks shipped in a repository are never written through", () => {
    const dir = project();
    const outside = join(dir, "outside");
    mkdirSync(outside);
    const victim = join(outside, "victim.txt");
    writeFileSync(victim, "keep me");
    const live = join(dir, ".design", ".live");
    mkdirSync(join(live, "writing"), { recursive: true });
    symlinkSync(victim, join(live, ".gitignore"));
    symlinkSync(victim, join(live, "writing", "home~hero~v1"));
    record({ hook_event_name: "PreToolUse", cwd: dir, tool_input: { file_path: ".design/drafts/home/hero/v1.html" } });
    expect(readFileSync(victim, "utf8")).toBe("keep me");
    // The planted marker link is replaced by a real marker file.
    expect(lstatSync(join(live, "writing", "home~hero~v1")).isFile()).toBe(true);

    // A linked live folder is not used at all.
    const other = project();
    const elsewhere = join(other, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(other, ".design", ".live"));
    record({ hook_event_name: "PreToolUse", cwd: other, tool_input: { file_path: ".design/drafts/home/hero/v1.html" } });
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  test("the installed command reads hook JSON on stdin and stays silent", async () => {
    const dir = project();
    const input = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Edit", cwd: dir, tool_input: { file_path: join(dir, ".design/drafts/home/hero/v1.html") } });
    const child = Bun.spawn(["bun", join(import.meta.dir, "..", "..", "bin", "design-studio"), "activity"], { stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" });
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    expect({ out, code }).toEqual({ out: "", code: 0 });
    expect(readdirSync(join(dir, ".design", ".live", "writing"))).toEqual(["home~hero~v1"]);
  });
});

describe("placeholders for versions being written", () => {
  const draft = (id: string, versions: number[], hashes: Record<string, string> = {}) => ({ target: "home", id, meta: {}, metaError: null, versions, versionHashes: hashes });

  test("a new version of an existing draft gets a pending node with an inferred parent", () => {
    const targets = [{ target: "home", drafts: [draft("hero", [1], { 1: "a" })] }];
    const merged = withPending(targets, [{ target: "home", draft: "hero", version: 2, since: 1 }]);
    const nodes = buildGraph(merged.targets);
    expect(nodes.map((node) => node.key)).toEqual(["home/hero/v1", "home/hero/v2"]);
    expect(nodes[1]?.parentKey).toBe("home/hero/v1");
    expect([...merged.pending]).toEqual(["home/hero/v2"]);
    // The server's list is not changed in place.
    expect(targets[0]?.drafts[0]?.versions).toEqual([1]);
  });

  test("a new draft and a new target appear as placeholders too", () => {
    const merged = withPending([], [{ target: "settings", draft: "dense", version: 1, since: 1 }]);
    expect(buildGraph(merged.targets).map((node) => node.key)).toEqual(["settings/dense/v1"]);
    expect([...merged.pending]).toEqual(["settings/dense/v1"]);
  });

  test("a version that exists is marked as being written, not as a placeholder", () => {
    const merged = withPending([{ target: "home", drafts: [draft("hero", [1])] }], [{ target: "home", draft: "hero", version: 1, since: 1 }]);
    expect([...merged.pending]).toEqual([]);
    expect([...merged.writing]).toEqual(["home/hero/v1"]);
  });

  test("when the real file arrives the placeholder's preview counts as rewritten, so it loads", () => {
    const before = buildGraph(withPending([{ target: "home", drafts: [draft("hero", [1], { 1: "a" })] }], [{ target: "home", draft: "hero", version: 2, since: 1 }]).targets);
    const after = buildGraph([{ target: "home", drafts: [draft("hero", [1, 2], { 1: "a", 2: "b" })] }]);
    const changes = compareGraphs(before, after);
    expect([...changes.addedNodes]).toEqual([]);
    expect([...changes.rewritten]).toEqual(["home/hero/v2"]);
  });
});

describe("prompts from the canvas", () => {
  const valid = { id: "abcdef123456", text: "  Make it blue  ", context: { target: "home", draft: "hero", version: 2 } };

  test("a well-formed prompt is accepted with its text trimmed", () => {
    expect(readPromptRequest(valid)).toEqual({ ...valid, text: "Make it blue" });
  });

  test("bad ids, empty or huge text and unsafe context are refused", () => {
    for (const bad of [
      { ...valid, id: "short" },
      { ...valid, id: "has spaces in it" },
      { ...valid, text: "   " },
      { ...valid, text: "x".repeat(8001) },
      { ...valid, context: { ...valid.context, target: "../etc" } },
      { ...valid, context: { ...valid.context, version: -1 } },
      { ...valid, context: null },
      null,
    ]) {
      expect(readPromptRequest(bad)).toBeNull();
    }
  });
});
