# DeepSeek Harness

design-studio ships an adapter for DeepSeek Harness (DSH) in `dsh/`.

## Install

From a clone of this repository, install the adapter's published runtime before adding the plugin:

```bash
bun install --cwd dsh --frozen-lockfile
dsh plugin --profile <name> add file:/abs/path/dsh
```

After updating the clone, run the frozen install again before using the adapter.

To inspect the adapter without installing it in a DSH profile:

```bash
bun x claude-plugin-dsh@0.2.1 inspect .
```

## The canvas in the right sidebar

In the DSH web app the adapter adds a **Design Studio** tab to the right sidebar. Open it from the sidebar's start page. It starts empty until this session selects a brief. Run `design-studio brief new <slug>` in the project for a fresh topic. The command returns the design directory (`.design/briefs/<slug>`) and the DSH preview URL for `sidebar_open`. Run `design-studio brief resume <slug>` to continue a named brief, or `design-studio brief resume @legacy` to explicitly open the old `.design/drafts` collection. Switching briefs changes the open canvas without deleting earlier work.

You do not start the canvas yourself for this tab. The adapter runs `design-studio canvas` for the session when the tab asks for it, and stops it five minutes after the last tab closes. It needs `bun` on the `PATH` of the DSH host process.

The tab's address no longer carries the theme (`?theme=auto`), so a colour scheme change restyles the canvas in place instead of reloading the tab. A message sent from the canvas chat dock steers the session's root agent through `agent.steer`, which wakes it when idle; the answer shows in the DSH chat. The adapter accepts it only as a same-origin JSON `POST` behind the DSH login.

The canvas still listens on `127.0.0.1` only. DSH forwards `/design-studio/<session id>/` to it, behind the same login as the rest of the app, so the tab also works when you use DSH from another machine. Drafts keep their script sandbox on that path.

## Changing the adapter

`dsh/canvas.js` is the host side of the tab (the route and the canvas process) and `dsh/client.js` is the browser side. `client.js` is written by hand in the bundle form DSH loads, so there is still no build step. DSH reads it through `dsh.client` and `exports["./client"]` in `dsh/package.json`.

The adapter imports `claude-plugin-dsh` directly. When changing that dependency, update `dsh/package.json` and run `bun install --cwd dsh` to refresh `dsh/bun.lock`. Do not use the runtime's `sync` or `scaffold` commands here: as of 0.2.1 they generate a vendored runtime.
