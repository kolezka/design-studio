import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGraph } from "../../src/canvas/graph/build";
import { readDrafts } from "../../src/canvas/graph/read-drafts";
import { earliestCreation, scanDrafts } from "../../src/drafts/scan";

const root = mkdtempSync(join(tmpdir(), "design-created-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("when a draft was created", () => {
  test("the scan reports the earliest version's birth time in milliseconds", async () => {
    const dir = join(root, "drafts", "home", "bold");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "v1.html"), "<p>1</p>");
    await Bun.sleep(30);
    writeFileSync(join(dir, "v2.html"), "<p>2</p>");
    const first = statSync(join(dir, "v1.html"));
    const expected = Math.floor(first.birthtimeMs > 0 ? first.birthtimeMs : first.mtimeMs);
    const [home] = scanDrafts(join(root, "drafts"));
    const createdAt = home?.drafts[0]?.createdAt;
    expect(createdAt).toBe(expected);
    expect(Number.isInteger(createdAt)).toBe(true);
    // Rewriting a later version in place does not move it.
    writeFileSync(join(dir, "v2.html"), "<p>2 again</p>");
    expect(scanDrafts(join(root, "drafts"))[0]?.drafts[0]?.createdAt).toBe(expected);
  });

  test("falls back to the modification time where the file system has no birth time", () => {
    expect(earliestCreation([{ birthtimeMs: 0, mtimeMs: 500 }, { birthtimeMs: 300, mtimeMs: 900 }])).toBe(300);
    expect(earliestCreation([{ birthtimeMs: 0, mtimeMs: 500.7 }])).toBe(500);
    expect(earliestCreation([{ birthtimeMs: Number.NaN, mtimeMs: 42 }])).toBe(42);
    expect(earliestCreation([{ birthtimeMs: 0, mtimeMs: 0 }])).toBeNull();
    expect(earliestCreation([])).toBeNull();
  });

  test("the canvas keeps a valid time and treats a missing or bad one from an older server as unknown", () => {
    const draft = (createdAt?: unknown) => ({ target: "home", drafts: [{ target: "home", id: "bold", meta: {}, metaError: null, versions: [1, 2], versionHashes: {}, ...(createdAt === undefined ? {} : { createdAt }) }] });
    expect(readDrafts([draft(1_700_000_000_000)])[0]?.createdAt).toBe(1_700_000_000_000);
    for (const bad of [undefined, null, "2024-01-01", -1, Number.NaN, 1.5, Infinity]) expect(readDrafts([draft(bad)])[0]?.createdAt).toBeNull();
    const nodes = buildGraph([draft(1_700_000_000_000)]);
    expect(nodes.map((node) => node.createdAt)).toEqual([1_700_000_000_000, 1_700_000_000_000]);
    expect(buildGraph([draft()]).map((node) => node.createdAt)).toEqual([null, null]);
  });
});
