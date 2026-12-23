# Design Studio

See a few UI directions before you build one. Design Studio is a Claude Code plugin that turns a screen in your repository into live HTML drafts. You compare them, talk to Claude about them in your browser, and keep the one that works. Your application code stays untouched until you ask Claude to implement a design.

![Design Studio in dark mode. On the left, a chat with Claude: the request for denser rows with failures on top, and a v2 card marked Checked. On the right, the Timeline v2 preview of a deployments screen, with v2 and v1 in the revision strip below.](docs/images/variant-editor.png)

## How it works

1. **Ask for directions.** Tell Claude what is wrong with a screen. It reads the screen and drafts the current version plus a few alternatives, using the same sample data in each.
2. **Talk to the design.** Each draft opens next to a chat with Claude. Type what to change, or click **Select element** and point at the part you mean. Each answer becomes a new revision with a one-line note on what changed.
3. **Trust what you see.** Claude renders every revision in a real browser and puts the result on its card. The **Checked** badge belongs to that exact file, so a rewritten draft never shows an old result.
4. **Build the winner.** When a variant is right, mark it done and tell Claude which one to implement.

## Install

You need Claude Code, [Bun](https://bun.sh) and a Chromium-based browser (Chrome, Chromium, Edge or Brave).

```bash
claude plugin marketplace add kolezka/design-studio
claude plugin install design-studio@design-studio-local
```

Start a new Claude Code session in your project and describe a screen that makes a real task harder:

> Our deployments table makes failures hard to spot. Show me the current screen, a timeline with failures first, and a board grouped by service. Don't change the app yet.

Claude builds the drafts and gives you a local canvas link.

## OpenClaw

Ask for [Design Studio as an MCP App](openclaw/README.md) by name to start a task, for example “Design a settings screen in Design Studio.” Compare drafts in the conversation panel. Follow-up edits to that task do not need the name again. Select an element, attach it to the next message and describe the change in OpenClaw's own chat. This variant has its own stdio command and workspace skill. It does not require the Claude Code channel or a running canvas.

## Every direction side by side

**All** shows every variant as a card: its latest revision, what it is trying, and what changed last. Open one to keep refining it, fork it to try another idea without losing the first, or start a new variant from the chat.

![The Variants overview in light mode: the current deployments page, a service board, a timeline and a timeline with a detail pane, each with its latest change note. The chat with Claude stays on the left.](docs/images/variants-board.png)

## Compare before you decide

**Compare** puts two revisions next to each other, from the same variant or from two different ones. Switch between desktop, tablet and phone widths, and light and dark, without asking Claude for another draft.

![Compare mode: Timeline v2 next to its parent v1, each labelled with its change note.](docs/images/compare.png)

## Give the preview the whole screen

Collapse the chat into a floating console when you want room to look. It keeps the draft you are talking about, its check result and the Send button, so you can still ask for changes.

![The Timeline preview in light mode across the full width, with a floating console at the bottom showing Timeline v2 and a v2 Checked badge.](docs/images/floating-console.png)

## Your files, your session

Drafts are plain HTML in `.design/` in your project. Commit them to share the design history with your team. Design Studio runs in your existing Claude Code session: no separate account and no design service. Drafts can run JavaScript, so open only drafts you trust.

## Learn more

- [Quayside demo](docs/demo/quayside): the fictional deployments screen in these screenshots. From a clone, run `bin/design-studio canvas --dir docs/demo/quayside` and open the printed URL.
- [User guide](docs/guide.md): the canvas, chat, design files, checks and troubleshooting.
- [DeepSeek Harness](docs/deepseek-harness.md): use Design Studio outside Claude Code.
- [Development](docs/development.md) and [testing notes](docs/testing.md): how the plugin works and how to contribute.

Created by [Mariusz Rakus](https://raqz.pl). [MIT License](LICENSE).
