# Design Studio

Choose a UI direction before you spend time building it. Design Studio is a Claude Code plugin that turns a screen in your repository into live HTML previews you can compare and revise in your browser. Your application code stays untouched until you ask Claude to implement a design.

![Design Studio editing a deployments timeline in dark mode. The preview groups failed and running deployments under Needs attention; revisions v2 and v1 are available on the right.](docs/images/variant-editor.png)

## Try it on one screen

You need Claude Code, [Bun](https://bun.sh) and a Chromium-based browser (Chrome, Chromium, Edge or Brave). Install the plugin:

```bash
claude plugin marketplace add kolezka/design-studio
claude plugin install design-studio@design-studio-local
```

Start a **new Claude Code session** in your project. Pick a screen where the current layout makes a real task harder. For example:

> Our deployments table makes failures hard to spot. Show me the current screen, a timeline with failures first, and a board grouped by service. Keep the same deployment data in all three. Don't change the app yet.

Claude reads the screen, builds drafts with sample data, checks the previews and gives you a local canvas link. Open **Variants** to see how each layout answers the same question: *which deployment needs my attention?*

![The Quayside variants board in light mode: the original table, a service board, a timeline and a timeline with a detail pane. The timeline has two revisions but occupies one card.](docs/images/variants-board.png)

## Refine one idea without losing the others

- **Adjust what you're looking at.** Open the timeline and click **Chat**, or use **Select element** to point at a row. Try: *“Keep this layout. Put the failure reason next to the service name.”* The next revision appears in the same editor. Use **Compare** to see it beside the previous one.
- **Try a different direction.** Click **Fork** and ask: *“What if selecting a failed deployment opened its logs on the right?”* You get a separate variant to compare without changing the timeline. Switch between desktop and phone previews to see whether that extra pane earns its space.
- **Decide when to build.** **Mark done** finishes design work on a variant; it doesn't change your app. Next time, Studio opens unfinished work, or the board if everything is done. When you're ready, tell Claude which design to implement: *“Build Timeline v2 in our existing deployments screen.”*

Drafts are HTML files in `.design/` in your project. Commit them to share the design history with a teammate. Completion marks stay on the machine running the canvas. The plugin uses your existing Claude Code session; there is no separate design account. Drafts can run JavaScript and may load styles from a CDN, so open only drafts you trust.

## Explore further

- [Quayside demo drafts](docs/demo/quayside): the fictional deployments screen shown above. To explore it from a clone of this repository, run `bin/design-studio canvas --dir docs/demo/quayside` and open the printed URL.
- [User guide](docs/guide.md): canvas chat, design files, screenshots, updates and troubleshooting.
- [DeepSeek Harness](docs/deepseek-harness.md): use Design Studio outside Claude Code.
- [Development](docs/development.md) and [testing notes](docs/testing.md): how the plugin works and how to contribute.

[MIT License](LICENSE). The draft design guidance is adapted from [taste-skill](https://github.com/leonxlnx/taste-skill); see [third-party notices](THIRD_PARTY_NOTICES.md). Not affiliated with Superdesign.
