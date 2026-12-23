import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { catalog, preview } from "../../openclaw/src/catalog";

const ref = { target: "settings", draft: "compact", version: 1 };
const entry = join(import.meta.dir, "../../openclaw/src/stdio.ts");

test("stdio advertises a thread panel, separates previews from model results and follows new revisions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-app-"));
  const root = join(dir, ".design");
  const draft = join(root, "drafts/settings/compact");
  const client = new Client({ name: "test-host", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry, "--dir", root], cwd: dir }));
    const { tools } = await client.listTools();
    const skill = await Bun.file(join(import.meta.dir, "../../openclaw/skills/design-studio/SKILL.md")).text();
    const description = skill.match(/^description: (.+)$/m)?.[1];
    for (const prompt of [description, tools.find(tool => tool.name === "design_studio")?.description]) {
      expect(prompt).toContain('explicitly asks to use "Design Studio"');
      expect(prompt).toContain("follow-ups on the same task");
    }
    const uri = "ui://design-studio/panel.html";
    expect(tools.find(tool => tool.name === "design_studio")?._meta).toMatchObject({
      ui: { resourceUri: uri }, "openai/ui": { entrypoints: [{ type: "thread" }] },
    });
    for (const name of ["design_studio_refresh", "design_studio_preview"]) {
      expect(tools.find(tool => tool.name === name)?._meta?.ui).toEqual({ visibility: ["app"] });
    }
    const [resource] = (await client.readResource({ uri })).contents;
    expect(resource?.mimeType).toBe("text/html;profile=mcp-app");
    expect(resource && "text" in resource && resource.text).toContain("design_studio_preview");
    const call = (name: string, args = {}) => client.callTool({ name, arguments: args });
    expect((await call("design_studio")).structuredContent).toEqual({ revisions: [] });
    mkdirSync(draft, { recursive: true });
    writeFileSync(join(draft, "v1.html"), "<button>First</button>");
    writeFileSync(join(draft, "v2.html"), "<button>Second</button>");
    writeFileSync(join(draft, "meta.json"), JSON.stringify({ title: "Compact", versions: { v2: { parent: { draft: "compact", version: 1 }, change: "New button" } } }));
    const refreshed = await call("design_studio_refresh");
    expect(refreshed.structuredContent).toEqual({ revisions: [
      { ...ref, title: "Compact", version: 2, parent: "settings/compact/v1", change: "New button" },
      { ...ref, title: "Compact", change: "" },
    ] });
    expect(JSON.stringify(await call("design_studio"))).not.toContain("<button>");
    const opened = await call("design_studio", { revision: ref });
    expect(opened.structuredContent).toMatchObject({ focus: "settings/compact/v1" });
    expect((await call("design_studio", { revision: { ...ref, version: 7 } })).isError).toBe(true);
    const result = await call("design_studio_preview", ref);
    const html = (result.structuredContent as { html: string }).html;
    expect(html).toContain("<button>First</button>");
    expect(html).toContain("design-studio:selection");
    for (const args of [{ ...ref, target: ".." }, { ...ref, draft: "../compact" }, { ...ref, version: 0 }, { ...ref, version: 3 }, { ...ref, root: dir }]) {
      expect((await call("design_studio_preview", args)).isError).toBe(true);
    }
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preview refuses links at each draft boundary including the configured root", () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-links-"));
  try {
    const parts = [".design", "drafts", "settings", "compact", "v1.html"];
    for (const [index, part] of parts.entries()) {
      const base = join(dir, String(index));
      const root = join(base, ".design");
      const parent = join(base, ...parts.slice(0, index));
      const outside = join(base, "outside");
      const file = join(outside, ...parts.slice(index + 1));
      mkdirSync(parent, { recursive: true });
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, "<p>Outside</p>");
      symlinkSync(outside, join(parent, part));
      expect(() => preview(root, ref)).toThrow();
      if (index < 2) expect(() => catalog(root)).toThrow();
      else expect(catalog(root)).toEqual([]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
