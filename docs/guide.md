# User guide

The details behind the [README](../README.md).

## How a design request runs

The skill starts on its own for requests like "the pricing table is cluttered, three variants please". You can also name it: "use design-studio".

1. Claude reads the screen's code and writes what it found to `.design/context.md`.
2. For a screen that exists, it rebuilds today's UI with sample data as the baseline. A new screen has no baseline and starts from the shell of the closest existing screen.
3. It draws the directions as single-file HTML drafts.
4. It starts the canvas and gives you its address, usually `http://127.0.0.1:4870/`.
5. It renders every draft, looks at the images and fixes what is wrong.

Feedback on a draft adds `v2.html` next to `v1.html`. A new alternative gets its own folder with a link to its parent. When you pick a direction, its style is written to `.design/design-system.md` and every later screen follows it.

## The canvas

The editor opens unfinished work. When several variants are unfinished, the last viewed one takes priority, then the newest. If all are done, the studio opens the variants board. An empty board offers to start the first variant.

- Refine the open view to keep working in place. A revision belongs in that view's history, not on a separate board card. Start a new variant when you want a second direction.
- Mark a variant done or resume it explicitly. This changes what opens next time, not what you are looking at now. Completion is separate from a draft's baseline, candidate, selected or rejected status.
- Use history to inspect revisions. The lineage graph remains available to trace how drafts relate.
- Switch light and dark themes and desktop, tablet and phone preview sizes in the toolbar.

## Talking to the session from the canvas

Open **Chat** in the toolbar at any time. On the board, ask a project question without choosing a draft. In the editor, the context chip names the view or element attached to your message. Type your request and press Enter (Shift+Enter adds a line). Sending a request and the agent writing a revision are separate events: the activity indicator reports the latter.

How the message reaches the session:

- **DeepSeek Harness:** it steers the session's agent directly, and the answer appears in the DSH chat.
- **Claude Code:** no special start-up needed. When Claude opens the canvas it also starts a Monitor on `design-studio inbox`, which reads canvas messages from the plugin's MCP server and hands each one to the session as an event. Claude acknowledges each message in the dock, reports the revision it wrote with checks pending, and replies again with the check result. A Monitor lasts at most 30 minutes, so Claude re-arms it while the canvas runs; a message typed in that gap is kept and delivered when it is back. If you open the canvas yourself, ask Claude to start the canvas inbox. A session working in a git worktree is found too: a canvas Claude starts talks to that session, and one you start yourself finds a session in any worktree of the same repository.
- **Claude Code with a [channel](https://code.claude.com/docs/en/channels)** (optional, a research preview): start Claude Code with `claude --dangerously-load-development-channels plugin:design-studio@<marketplace>`. Messages then arrive as channel events and no Monitor is needed. It needs a claude.ai login or a Console API key, and Team and Enterprise organizations must enable channels. If both are active, messages go only to the Monitor, so none arrives twice.

Without a reachable session the dock says so, and Copy as text instead gives you the request to paste into the chat by hand.

### How much checking a canvas request gets

Every message starts with the preview size and theme you have selected, such as `Canvas preview: 390x844, dark`. Claude uses them for the check and treats them as data, not as part of your request. Sizes or themes you write in the message win.

For an edit, Claude writes the next revision before checking it. A review request such as `Validate: check v4` checks v4 without creating v5 or applying fixes.

| Start your message with | What Claude checks |
| --- | --- |
| nothing (Sketch) | One screenshot of the changed view at your preview size and theme, in the background |
| `Refine:` | The changed view, its states and keyboard access, in both themes at your size and one contrasting preset |
| `Validate:` | The agreed scope at desktop, tablet and phone in both themes, with interactions, accessibility and the version graph |

A mode applies to that one message. A plain question gets an answer and no new revision. A check result names the revision it checked, even when a newer one exists. Requests typed in the terminal keep the full review of every draft.

Selection is best effort. It may not work with nested frames or strict content policies.

The server stores completion marks separately for each design root in its private application-state folder (`DESIGN_STUDIO_STATE_DIR` overrides the default). They survive a restart but do not travel with a copy of `.design/`. The browser remembers which variants you visited.

The canvas listens on `127.0.0.1` only and never writes to `.design/`. The address it prints ends in `?key=...`: only a page opened with that key can send prompts or see the chat, because any local process can load the canvas itself. A prompt must also come from the same origin as a JSON body. Behind DSH the key is not used; the DSH login and an origin check guard the chat instead. Draft previews run in a sandbox, but it is not a full network isolation boundary, so only open drafts you trust.

## What ends up in your project

```
.design/
  context.md             what the code says: stack, tokens, screens, data, labels, states
  design-system.md       written once you pick a direction
  drafts/<screen>/<draft>/
    meta.json            direction, status, parent, style, what it proposes
    v1.html, v2.html     every version kept
  shots/                 renders and contact sheets
  .live/                 what Claude is writing right now; ignored by git, safe to delete
```

The full format is in [the draft contract](../skills/design-studio/references/draft-contract.md).

## Commands

Claude runs these for you. To run them yourself, use a clone of this repository. They need only Bun.

| Command | What it does |
| --- | --- |
| `bin/design-studio canvas [--dir .design] [--port 4870] [--open]` | Serves the canvas, prints its URL and the command that stops it |
| `bin/design-studio shot <draft.html> [--theme dark] [--width 390] [--height 1800]` | Renders one draft to a PNG |
| `bin/design-studio shot --all .design [--theme light,dark] [--width 1440] [--height 900]` | Renders the latest version of every draft and writes `shots/sheet-<theme>-<width>x<height>.png` |

Set `CHROME_PATH` if your browser is not found.

`shot` exit codes:

| Code | Meaning |
| --- | --- |
| 0 | Every render succeeded |
| 1 | At least one render failed |
| 2 | Wrong arguments, or no `drafts/` folder |
| 3 | No Chrome or Chromium found |
| 4 | Renders exist, but a page threw an error (often a Tailwind error that leaves the page unstyled) |

Headless Chrome cannot lay out narrower than 500 px, so phone widths are rendered in a frame of the exact width instead of being cropped.

## Limits

- Rendering needs Chrome or a Chromium browser, and network access for Tailwind.
- There are no comments on the canvas and no multi-user editing.
- With several Claude Code sessions in one project, canvas messages go to the most recently started one.
- The theme switch restyles a draft by toggling its `dark` class, as the draft contract prescribes. A draft that reads `?theme=` some other way needs Full preview reopened to pick up a new theme.

## Update or remove

```bash
claude plugin marketplace update design-studio-local
claude plugin update design-studio@design-studio-local
claude plugin uninstall design-studio@design-studio-local
```

`claude plugin list` shows whether `design-studio@design-studio-local` is enabled.
