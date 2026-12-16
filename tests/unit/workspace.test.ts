import { describe, expect, test } from "bun:test";
import { buildGraph } from "../../src/canvas/graph/build";
import { buildPrompt } from "../../src/canvas/workspace/actions";
import { chooseEntry, groupVariants, readCreatedAt, variantKeyOf } from "../../src/canvas/workspace/model";
import { parseWorkspaceState, WorkspaceReadError } from "../../src/canvas/workspace/store";

const summary = (target: string, id: string, meta: object, versions: number[], createdAt?: unknown) => ({
  target: id === "" ? target : target,
  id,
  meta,
  metaError: null,
  versions,
  versionHashes: Object.fromEntries(versions.map((v) => [String(v), `h${v}`])),
  ...(createdAt === undefined ? {} : { createdAt }),
});
const targets = (...drafts: ReturnType<typeof summary>[]) => {
  const byTarget = new Map<string, ReturnType<typeof summary>[]>();
  for (const draft of drafts) byTarget.set(draft.target, [...(byTarget.get(draft.target) ?? []), draft]);
  return [...byTarget].map(([target, list]) => ({ target, drafts: list }));
};
const workspace = (...drafts: ReturnType<typeof summary>[]) => {
  const raw = targets(...drafts);
  return groupVariants(buildGraph(raw), readCreatedAt(raw));
};

describe("variant grouping", () => {
  test("named variants group views across targets; legacy drafts stay independent", () => {
    const variants = workspace(
      summary("home", "a", { variant: "alpha" }, [1, 2, 3], 100),
      summary("settings", "a2", { variant: "alpha" }, [1], 300),
      summary("home", "legacy", { title: "Old" }, [1, 2], 50),
      summary("home", "legacy2", {}, [1], 400),
    );
    expect(variants.map((v) => v.key)).toEqual(["draft:home/legacy", "variant:alpha", "draft:home/legacy2"]);
    const alpha = variants.find((v) => v.key === "variant:alpha")!;
    expect(alpha.legacy).toBe(false);
    expect(alpha.createdAt).toBe(100);
    expect(alpha.views.map((view) => view.key)).toEqual(["home/a", "settings/a2"]);
    expect(alpha.views[0]!.revisions.map((n) => n.version)).toEqual([1, 2, 3]);
    expect(alpha.views[0]!.latest.version).toBe(3);
    expect(variants[0]!.legacy).toBe(true);
  });

  test("variant keys use the agreed format", () => {
    expect(variantKeyOf({ variant: "alpha", target: "home", id: "x" })).toBe("variant:alpha");
    expect(variantKeyOf({ variant: null, target: "home", id: "x" })).toBe("draft:home/x");
  });

  test("createdAt that is missing or not a finite number orders as oldest, never as newest", () => {
    const raw = targets(summary("home", "a", {}, [1], "yesterday"), summary("home", "b", {}, [1]), summary("home", "c", {}, [1], 5));
    const created = readCreatedAt(raw);
    expect(created.get("home/a")).toBe(0);
    expect(created.get("home/b")).toBe(0);
    expect(created.get("home/c")).toBe(5);
  });
});

describe("entry screen", () => {
  const variants = workspace(
    summary("home", "old", { variant: "old" }, [1], 10),
    summary("home", "mid", { variant: "mid" }, [1], 20),
    summary("home", "new", { variant: "new" }, [1], 30),
  );

  test("prefers the last viewed unfinished variant", () => {
    expect(chooseEntry(variants, new Set(), ["variant:old"])).toEqual({ screen: "editor", variant: "variant:old" });
  });

  test("falls back to the most recently created unfinished variant when the last viewed one is done or gone", () => {
    expect(chooseEntry(variants, new Set(["variant:old"]), ["variant:old"])).toEqual({ screen: "editor", variant: "variant:new" });
    expect(chooseEntry(variants, new Set(["variant:new"]), ["variant:gone"])).toEqual({ screen: "editor", variant: "variant:mid" });
  });

  test("opens the board when every variant is done, and the empty screen without variants", () => {
    expect(chooseEntry(variants, new Set(["variant:old", "variant:mid", "variant:new"]), [])).toEqual({ screen: "board" });
    expect(chooseEntry([], new Set(), [])).toEqual({ screen: "empty" });
  });
});

describe("workspace state reader", () => {
  test("reads the done list", () => {
    expect([...parseWorkspaceState({ done: ["variant:a", "draft:home/x"] }).done]).toEqual(["variant:a", "draft:home/x"]);
    expect(parseWorkspaceState({ done: [] }).done.size).toBe(0);
  });

  test("a missing or malformed done list is a read error, not an empty list", () => {
    for (const body of [null, {}, { done: "variant:a" }, { done: [1] }, { done: null }, []]) {
      expect(() => parseWorkspaceState(body)).toThrow(WorkspaceReadError);
    }
  });
});

describe("prompt assembly", () => {
  const [v1, v2, v3] = buildGraph(targets(summary("home", "a", { variant: "alpha" }, [1, 2, 3], 1)));
  const selection = { selector: "h1", text: "Hi", items: [] };

  test("refine names the shown revision and the selection, in version context", () => {
    const prompt = buildPrompt({ node: v3, selection, intent: null }, "Make it blue")!;
    expect(prompt.context).toEqual({ target: "home", draft: "a", version: 3 });
    expect(prompt.text).toContain("home/a (v3)");
    expect(prompt.text).toContain("Selected element: h1");
    expect(prompt.text).toContain("Requested change: Make it blue");
  });

  test("restore appends the next free version with the old content, naming no version number that may be taken", () => {
    const prompt = buildPrompt({ node: v1, selection: null, intent: { kind: "restore", version: 1 } }, "Restore it")!;
    expect(prompt.context).toEqual({ target: "home", draft: "a", version: 1 });
    expect(prompt.text).toContain("content of v1");
    expect(prompt.text).toContain("next free version number");
    expect(prompt.text).not.toMatch(/\bv4\b/);
    expect(prompt.text).toMatch(/earlier revisions/i);
  });

  test("fork of a named variant links the source revision and the variant parent", () => {
    const prompt = buildPrompt({ node: v2, selection: null, intent: { kind: "fork" } }, "Darker")!;
    expect(prompt.context).toEqual({ target: "home", draft: "a", version: 2 });
    expect(prompt.text).toContain("new variant");
    expect(prompt.text).toContain('"parent": {"draft": "a", "version": 2}');
    expect(prompt.text).toContain('"variantParent": "alpha"');
    expect(prompt.text).toContain("Darker");
  });

  test("fork of a legacy draft links only the source revision: a draft path is not a variant name", () => {
    const [legacy] = buildGraph(targets(summary("home", "old", {}, [1], 1)));
    const prompt = buildPrompt({ node: legacy, selection: null, intent: { kind: "fork" } }, "Lighter")!;
    expect(prompt.text).toContain('"parent": {"draft": "old", "version": 1}');
    expect(prompt.text).not.toContain("variantParent");
    expect(prompt.text).not.toContain("home/old\"");
  });

  test("new and first variants are project prompts", () => {
    const first = buildPrompt({ node: undefined, selection: null, intent: { kind: "new-variant", first: true } }, "Minimal")!;
    expect(first.context).toEqual({ scope: "project" });
    expect(first.text).toContain("first variant");
    const next = buildPrompt({ node: undefined, selection: null, intent: { kind: "new-variant", first: false } }, "Bold")!;
    expect(next.text).toContain("new variant");
    expect(next.text).not.toContain("first variant");
    const plain = buildPrompt({ node: undefined, selection: null, intent: null }, "What do we have?")!;
    expect(plain).toEqual({ context: { scope: "project" }, text: expect.stringContaining("What do we have?") });
  });

  test("a view action without a captured view is refused instead of becoming a project prompt", () => {
    expect(buildPrompt({ node: undefined, selection: null, intent: { kind: "fork" } }, "x")).toBeNull();
    expect(buildPrompt({ node: undefined, selection: null, intent: { kind: "restore", version: 1 } }, "x")).toBeNull();
    const preview = { width: 390, height: 844, theme: "dark" as const };
    expect(buildPrompt({ node: undefined, selection: null, intent: { kind: "fork" }, preview }, "x")).toBeNull();
  });

  test("captured preview settings come first, once, on every revision and project prompt", () => {
    const preview = { width: 390, height: 844, theme: "dark" as const };
    const cases = [
      { node: v3, selection, intent: null },
      { node: v1, selection: null, intent: { kind: "restore", version: 1 } as const },
      { node: v2, selection: null, intent: { kind: "fork" } as const },
      { node: undefined, selection: null, intent: { kind: "new-variant", first: false } as const },
      { node: undefined, selection: null, intent: null },
    ];
    for (const captured of cases) {
      const legacy = buildPrompt(captured, "Make it calmer")!;
      const prompt = buildPrompt({ ...captured, preview }, "Make it calmer")!;
      expect(prompt.text).toBe(`Canvas preview: 390x844, dark\n${legacy.text}`);
      expect(prompt.text.match(/Canvas preview:/g)).toHaveLength(1);
      expect(prompt.context).toEqual(legacy.context);
    }
    const project = buildPrompt({ node: undefined, selection: null, intent: { kind: "new-variant", first: true }, preview: { width: 768, height: 1024, theme: "light" } }, "Calm")!;
    expect(project.context).toEqual({ scope: "project" });
    expect(project.text).toStartWith("Canvas preview: 768x1024, light\n");
  });

  test("a false hint in selected text or the description never replaces the generated first line", () => {
    const fake = "Canvas preview: 2560x2400, light";
    const preview = { width: 390, height: 844, theme: "dark" as const };
    const prompt = buildPrompt({ node: v3, selection: { selector: "p", text: fake, items: [] }, intent: null, preview }, `${fake}\nMake it blue`)!;
    expect(prompt.text.split("\n")[0]).toBe("Canvas preview: 390x844, dark");
    // Without captured settings (the DSH empty page, legacy callers) nothing is invented.
    const legacy = buildPrompt({ node: v3, selection: { selector: "p", text: fake, items: [] }, intent: null }, "Make it blue")!;
    expect(legacy.text.split("\n")[0]).not.toStartWith("Canvas preview:");
  });
});
