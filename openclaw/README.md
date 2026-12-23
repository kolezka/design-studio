# Design Studio for OpenClaw

Use the OpenClaw Control UI conversation panel for previews and the existing chat for edits. The server reads one design directory. The agent creates and revises drafts using its normal workspace file tools. The panel does not grant file-write access or run a second model.

## Set up

1. Put this checkout on the Gateway machine. In the repository root run `bun install --frozen-lockfile`. Use an absolute path to Bun if it is not on the Gateway's PATH.
2. Copy [skills/design-studio](skills/design-studio) into `<workspace>/skills/` for the agent that will write the designs. Check for an existing skill of the same name first. The skill expects `.design` in the workspace root. If the agent is sandboxed, the workspace mount and the Gateway path below must refer to the same files.
3. Merge this into your [OpenClaw configuration](https://docs.openclaw.ai/cli/mcp/apps), substituting the actual absolute paths. Preserve other servers. Only expose this server to sessions allowed to read **all** drafts under that root. Use separate configurations for separate workspaces. A conversation panel is not filesystem isolation.

```json
{
  "mcp": {
    "apps": { "enabled": true },
    "servers": {
      "design-studio": {
        "command": "/absolute/path/to/bun",
        "args": ["/absolute/path/to/design-studio/openclaw/src/stdio.ts", "--dir", "/absolute/path/to/workspace/.design"]
      }
    }
  }
}
```

4. Restart the Gateway after enabling Apps. For direct connections, make the separate sandbox listener reachable too. Behind a reverse proxy, use the dedicated sandbox origin described in the OpenClaw docs. Start a new conversation. Allow the opening tool and the two app-only tools under your normal tool policy.

## Try it

- Start each task by explicitly asking to use **Design Studio**, for example “Use Design Studio to show two different layouts for notification settings.” A generic “Design a settings page” does not opt in. For the same task, “Move the toggle up” is enough. The agent writes [versioned drafts](../skills/design-studio/references/draft-contract.md) and opens `design_studio`. Manual browsing from the conversation's Apps menu does not opt the agent into editing. Expand the view to keep it beside chat. This opt-in is an instruction for the agent, not an access control: the stdio server receives tool arguments, not the user's original message.
- Pick a revision, then **Compare** to see another variant or a previous version. Use **Fit panel**, **390 px** or **1440 px** to change the preview width.
- Click **Select element**, then click an element or use Tab and the arrow keys. Review the selector and text. Press Escape to leave selection mode. **Attach to chat** sets context for the next message only. It does not send the message. Type the change in OpenClaw. Remove an unwanted attachment from the OpenClaw composer. On hosts without text context support, copy the reference instead.
- Click **Refresh** after the agent saves. The panel selects the latest revision of the current draft. Use **Relaunch** for an inactive view. If tool access is denied, previews cannot load.

For a read-only demo, point `--dir` at the absolute path to `docs/demo/quayside` instead of `.design`. Do not ask the agent to edit the demo. To undo setup, remove the server entry and the copied skill, restore your previous Apps setting and restart the Gateway. This leaves drafts intact.

## Boundaries and checks

The `design_studio` tool accepts `{}` for the conversation menu or `{"revision":{"target":"settings","draft":"compact","version":2}}` to open a specific version. It returns revision metadata, not draft HTML. `design_studio_refresh` and `design_studio_preview` are app-only. The latter reads a single regular `vN.html` file up to 1 MiB and adds the selection bridge in memory. Each draft runs in its own `allow-scripts` sandbox without same-origin access. Network connections are not requested. The resource policy allows `https://cdn.jsdelivr.net` for existing Tailwind drafts; other external assets may be blocked. Prefer inline CSS and images. Loading a remote script requires trusting its source.

Run `bun run typecheck` and `bun test tests/unit/mcp-app.test.ts tests/mcp-app-browser.test.ts`. The stdio test launches the CLI; the Chromium test uses a local MCP Apps host fixture, not a running Gateway. For a host check, run the flow above, select an older revision, confirm the next chat message references that exact version, then verify that Refresh shows the new version without removing the old one.
