import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repository = join(import.meta.dir, "..");
const claude = Bun.which("claude");
const browser = Bun.which("agent-browser");
const chrome = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium", Bun.which("google-chrome"), Bun.which("chromium")].find((path): path is string => !!path && existsSync(path));
const processes: ReturnType<typeof Bun.spawn>[] = [];
const roots: string[] = [];
const session = `canvas-installed-${process.pid}`;

afterEach(async () => {
  if (browser) Bun.spawnSync([browser, "--session", session, "close"], { stdout: "ignore", stderr: "ignore" });
  for (const process of processes.splice(0)) { process.kill(); await process.exited; }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "canvas-installed-"));
  roots.push(root);
  const config = join(root, "claude-config");
  const project = join(root, "unrelated-project");
  for (const args of [["marketplace", "add", repository], ["install", "design-studio@design-studio-local", "--scope", "user"]]) {
    const result = Bun.spawnSync([claude!, "plugin", ...args, "--json"], { cwd: root, env: { ...globalThis.process.env, CLAUDE_CONFIG_DIR: config }, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(`Claude plugin ${args[0]} failed: ${result.stderr.toString()} ${result.stdout.toString()}`);
  }
  const registry = JSON.parse(readFileSync(join(config, "plugins", "installed_plugins.json"), "utf8"));
  const installed = registry.plugins["design-studio@design-studio-local"][0].installPath;
  for (const source of ["bin/design-studio", "src/canvas/page.html", "src/canvas/page.css", "src/canvas/main.ts", "src/bridge/main.ts"]) {
    expect(readFileSync(join(installed, source), "utf8").length).toBeGreaterThan(0);
  }
  expect(existsSync(join(installed, "skills", "design-studio", "SKILL.md"))).toBe(true);
  expect(existsSync(join(installed, "skills", "design-studio", "scripts"))).toBe(false);
  const draft = join(project, ".design", "drafts", "home", "sample");
  mkdirSync(draft, { recursive: true });
  writeFileSync(join(draft, "meta.json"), JSON.stringify({ title: "Installed skill draft" }));
  writeFileSync(join(draft, "v1.html"), "<!doctype html><h1>Installed preview content</h1>");
  const process = Bun.spawn([processExecPath(), join(installed, "bin", "design-studio"), "canvas", "--port", "0"], { cwd: project, stdout: "pipe", stderr: "pipe", env: { ...globalThis.process.env, NODE_PATH: "" } });
  processes.push(process);
  const reader = process.stdout.getReader();
  let output = "";
  while (!/http:\/\/127\.0\.0\.1:\d+\//.test(output)) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`canvas exited: ${await new Response(process.stderr).text()}`);
    output += new TextDecoder().decode(value);
  }
  return { installed, project, url: /http:\/\/127\.0\.0\.1:\d+\//.exec(output)![0] };
}

function processExecPath() { return process.execPath; }

async function runBrowser(...args: string[]) {
  const process = Bun.spawn([browser!, "--session", session, ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited]);
  if (code !== 0) throw new Error(`agent-browser ${args[0]}: ${err} ${out}`);
  return out.trim();
}

test.skipIf(!claude)("marketplace-installed skill serves its bootstrap from an unrelated project", async () => {
  const { url, installed, project } = await fixture();
  const response = await fetch(url);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/html");
  const html = await response.text();
  expect(html).toContain('id="chatToggle"');
  expect(html).toContain("Installed skill draft");
  const preview = await fetch(new URL("d/home/sample/v1.html", url));
  expect(preview.status).toBe(200);
  expect(await preview.text()).toContain("Installed preview content");
  const script = `const { renderCanvasPage } = await import(${JSON.stringify(join(installed, "src", "server", "page.ts"))}); const html = renderCanvasPage({ projectName: 'Standalone project', root: '/tmp/design', theme: 'light', width: 1440, height: 900, targets: [] }); if (!html.includes('id="chatToggle"') || !html.includes('Standalone project')) process.exit(1);`;
  const direct = Bun.spawn([processExecPath(), "-e", script], { cwd: project, stdout: "pipe", stderr: "pipe", env: { ...process.env, NODE_PATH: "" } });
  const [code, error] = await Promise.all([direct.exited, new Response(direct.stderr).text()]);
  expect({ code, error }).toEqual({ code: 0, error: "" });
}, 20_000);

test.skipIf(!claude)("marketplace-installed skill makes Sketch the canvas default and keeps --all for the whole set", async () => {
  const { installed } = await fixture();
  const read = (root: string, path: string) => readFileSync(join(root, "skills", "design-studio", path), "utf8");
  // The installed copy must be the source under test, or the assertions below prove nothing.
  for (const path of ["SKILL.md", "references/review.md", "references/draft-contract.md"]) expect(read(installed, path)).toBe(read(repository, path));
  const skill = read(installed, "SKILL.md");
  const review = read(installed, "references/review.md");
  const contract = read(installed, "references/draft-contract.md");
  expect(skill).toMatch(/Sketch[\s\S]*Refine[\s\S]*Validate/);
  expect(skill).not.toContain("After fixes, run `--all` again");
  expect(review).not.toContain("Ending each round with `--all` guarantees that");
  expect(skill).toContain("checks pending");
  expect(skill).toContain("Canvas preview:");
  expect(skill).toContain("1440 x 900 light");
  expect(review).toContain("--out");
  expect(contract).not.toContain("Inspect the actual nodes and edges in the browser canvas after creating or changing drafts");
  expect(skill).toContain("An unqualified canvas edit is a **Sketch**");
  // Branch before any write: a review-only request checks the existing revision.
  const steps = ["2. **Resolve**", "3. **Branch**", "4. **Write**", "5. **Publish notice**", "6. **Check in the background.**"].map((step) => skill.indexOf(step));
  expect(steps.every((index) => index > 0)).toBe(true);
  expect(steps).toEqual([...steps].sort((a, b) => a - b));
  expect(skill).toContain("A review-only request, such as `Validate: check v4`, checks that existing revision: no Write, no publication notice and no fix");
  expect(skill).toContain("Sizes or themes the user states in the request override it.");
  // Without background execution the blocking warning goes where each branch replies: never a publish notice for review-only.
  expect(skill).toContain("Without background execution, the acknowledgement of a review-only request says the check runs next and blocks new messages; nothing is published.");
  expect(skill).toContain("Without background execution, an edit's publish notice says the check runs next and blocks new messages, then the check runs.");
  expect(skill).not.toContain("Without a background facility, say in the publish notice that the review runs next and is blocking, then run it.");
  // Finding 1: an explicit in-place edit targets only the named file and keeps history otherwise.
  expect(skill).toContain("Only when the user explicitly asks to edit a named version in place, overwrite that one file and keep its existing `meta.versions` entry, with its `check` set back to `{\"status\": \"pending\"}`; never make a version its own parent, and never extend that permission to other versions.");
  expect(skill).toContain("A restore always adds a new version, even when the request says in place.");
  expect(skill).toContain("unless the user explicitly asks to edit that version in place");
  const check = skill.slice(steps[4], skill.indexOf("7. **Read the result.**"));
  expect(check).toContain("For each file in scope, use the existing revision selected for review-only requests or the exact file written for edits.");
  expect(check).toContain("one run per file and setting");
  expect(skill).toContain("write it as in step 4 and check the exact file written again at the same scope");
  // Finding 3: the publish notice uses the same transport split as steps 1 and 8.
  expect(skill).toContain("5. **Publish notice** after the Write completes, on the message's own transport: in Claude Code `canvas_reply` with the same `message_id`; for DSH or a pasted request, the host conversation.");
}, 20_000);

test.skipIf(!claude || !browser || !chrome)("marketplace-installed skill bootstraps a rendered graph in a browser", async () => {
  const { url } = await fixture();
  await runBrowser("open", `${url}?view=history&static=1`);
  await runBrowser("wait", "--text", "Installed skill draft");
  const result = JSON.parse(await runBrowser("eval", "--json", `(() => { const card = document.querySelector('article[data-node="home/sample/v1"]'); const frame = card?.querySelector('iframe'); return { title: card?.textContent, src: frame?.getAttribute('src'), project: document.querySelector('#project')?.textContent, style: card && getComputedStyle(card).position }; })()`)).data.result;
  expect(result.title).toContain("Installed skill draft");
  expect(result.src).toContain("/d/home/sample/v1.html");
  expect(result.project).toBe("unrelated-project");
  expect(result.style).toBe("absolute");
}, 60_000);
