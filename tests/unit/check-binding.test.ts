// A version's check is about the file that was checked: rewriting that file in place must not
// keep showing the old result as if it were about the new content.
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGraph } from "../../src/canvas/graph/build";
import { versionInfo } from "../../src/canvas/workspace/version-info";
import { scanDrafts } from "../../src/drafts/scan";

let root = "";
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function checkOf(drafts: string) {
  const node = buildGraph(JSON.parse(JSON.stringify(scanDrafts(drafts)))).find((entry) => entry.key === "home/a/v1")!;
  return versionInfo(node).check;
}

test("a check recorded with the file's sha256 holds until the file is rewritten", () => {
  root = mkdtempSync(join(tmpdir(), "check-binding-"));
  const dir = join(root, "home", "a");
  mkdirSync(dir, { recursive: true });
  const first = "<!doctype html><h1>first</h1>";
  writeFileSync(join(dir, "v1.html"), first);
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ versions: { v1: { change: "Cut", check: { status: "passed", sha256: sha256(first), summary: "ok" } } } }));
  expect(checkOf(root)?.status).toBe("passed");

  // Edited in place; meta.json still carries the result for the old content.
  writeFileSync(join(dir, "v1.html"), "<!doctype html><h1>second</h1>");
  expect(checkOf(root)).toBeNull();
});

test("a check without a sha256 is shown as written, as older meta files have it", () => {
  root = mkdtempSync(join(tmpdir(), "check-binding-"));
  const dir = join(root, "home", "a");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "v1.html"), "<!doctype html><h1>x</h1>");
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ versions: { v1: { check: { status: "failed" } } } }));
  expect(checkOf(root)?.status).toBe("failed");
});
