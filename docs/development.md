# Development

## Tests

```bash
bun install          # dev tools and the separate OpenClaw workspace
bun run typecheck
bun run test:unit    # graph and layout logic, no browser, under a second
bun test             # everything, about a minute
```

The tests cover the canvas: ordering, the latest version, the style line, a malformed `meta.json` shown as an error, only draft files served, a foreign `Host` refused, and the theme and size switches. When Chrome and `agent-browser` are installed, browser tests also check that previews really render.

`tests/canvas-installed-skill.test.ts` installs the plugin from this checkout into a temporary Claude config and checks that the installed skill files match the source before asserting on the review policy. Those assertions check wording, not agent behavior.

## Measuring canvas iteration

Compare the old and new procedure on the same disposable multi-variant brief, model, machine and browser, from equivalent starting revisions. Run each case at least three times per procedure:

- a small visual edit, such as less toolbar padding on one version;
- a larger rearrangement of one view.

Record for every run: the request, preview size and theme, model, machine, browser, the exact `shot` arguments, completion and any failure. Time these intervals separately:

| Interval | Starts | Ends |
| --- | --- | --- |
| Visible content | Send is clicked | The intended editor shows the correct new content. File creation, an acknowledgement or a placeholder does not count |
| HTML production | The agent starts writing `vN.html` | The file is completely written |
| Review | Send is clicked | The check result reply arrives |

Report every run and the median per case and procedure. Measure hidden-tab recovery separately from foreground latency. Targets of 15 to 30 seconds for a small change and 1 to 2 minutes for a larger one are goals, not results.

## Bumping the version

The version lives in `.claude-plugin/plugin.json` and `dsh/package.json`, and both must match. Claude Code only offers an update when it changes.

On GitHub, run the **Bump version** workflow from `main` (Actions, Bump version, Run workflow) and pick `patch`, `minor` or `major`. It bumps both files and pushes the commit to `main`.

The same bump from a clone, without the commit:

```bash
bun scripts/bump-version.ts patch
```

## Layout

`bin/design-studio` is the only entry point. It runs `src/cli/main.ts` with Bun.

| Folder | What lives there | Runs in |
| --- | --- | --- |
| `src/cli` | Argument parsing, messages and exit codes for `canvas`, `shot`, `brief`, the `activity` hook and the `channel` server | Bun |
| `src/drafts` | Reading `.design/drafts` safely: no symlinks, no pipes, no odd names | Bun |
| `src/server` | The canvas HTTP server, the change feed (drafts, activity, chat), page and draft assembly, the link to the channel | Bun |
| `src/channel` | The MCP channel server Claude Code starts from `plugin.json`, the registry canvas servers find it through, and the `inbox` reader the Monitor tool runs when channels are off | Bun |
| `src/screenshot` | Headless Chrome captures and the contact sheet | Bun |
| `src/canvas` | The canvas page: `page.html`, `page.css` and its TypeScript | Browser |
| `src/canvas/graph` | Drafts to version nodes: variants, parents, cycles, changes. No DOM | Browser, tests |
| `src/bridge` | The selection script inserted into every draft | Browser, inside a draft |
| `src/shared` | Types and constants both sides agree on, such as the message protocol | Both |
| `skills/design-studio` | Instructions for the model. No code | |
| `scripts` | Repository upkeep, such as the version bump. Not part of the tool | Bun |

There is no build step. The server bundles `src/canvas/main.ts` and `src/bridge/main.ts` in memory with `Bun.build` when it starts, so an installed plugin needs only Bun and no `node_modules`. `src/` must stay free of runtime dependencies for that reason. The separate [OpenClaw adapter](../openclaw/README.md) keeps its MCP SDK dependencies under `openclaw/` and imports shared draft and browser code from `src/`, never the reverse.

Code under `src/canvas/graph` and `src/canvas/layout.ts` takes plain data and returns plain data. Put new graph rules there and cover them in `tests/unit`, where a test takes milliseconds instead of a browser start.

## Refreshing the README screenshots

Use the [Quayside demo](demo/quayside), not a real project or chat. From the repository root, run `bin/design-studio canvas --dir docs/demo/quayside --port 0 --no-channel`. Capture the page viewport without the browser address bar.

With `--no-channel` the chat is empty. For the screenshots, answer `api/chat` in the browser with a short fictional exchange about Timeline: a user request on v1, an agent reply, and an agent reply with `"revision": {"target": "deployments", "draft": "timeline", "version": 2}`, all with `"transport": "channel"`. With agent-browser, use `agent-browser network route "**/api/chat" --body '<json>'`.

- **`docs/images/variant-editor.png`:** 1440 × 900, `theme=dark`. Open Timeline v2 with the chat open and Compare closed. Check that the v2 card shows Checked and the failure reason in the preview is legible.
- **`docs/images/variants-board.png`:** 1440 × 940, `theme=light`. Click **All**. Wait until all four thumbnails show the deployments screen.
- **`docs/images/compare.png`:** 1440 × 900, `theme=dark`. Open Timeline v2 and click **Compare** (v2 against v1).
- **`docs/images/floating-console.png`:** 1440 × 900, `theme=light`. Open Timeline v2 and collapse the chat into the floating console.

The demo meta files record a `check` with the `sha256` of each draft. If you change a demo draft, rerun `bin/design-studio shot` for it in light and dark and update its `check`, or the canvas shows no result for it.

Inspect the saved PNGs before updating the README. Stop the demo server with the `kill` command it prints.
