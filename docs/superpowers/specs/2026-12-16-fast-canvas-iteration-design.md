# Fast canvas iteration

Phase 1 design for review, 2026-12-16. Baseline: `d9f1229`.

## Outcome

A person asking for a small change in canvas chat should see the next revision of that view without waiting for a screenshot, an audit of other variants or a repeat of project discovery. Seeing a preview is different from having it checked. Keep both outcomes visible and report failures for the correct revision.

For example, with phone and dark selected, a request to reduce toolbar padding on v4 produces a new revision derived from v4. The open editor follows the new revision if the user was following latest. One 390 x 844 dark screenshot runs in the background. If the person has moved elsewhere, do not move them back. A late check still refers to the revision it actually checked.

## Approaches

- **Chosen: change the iteration procedure and preview handling first.** Reuse numbered HTML and the single-file screenshot path. This removes whole-project work from an ordinary edit and lets us measure how much time writing HTML still costs. It still stores a complete document per revision.
- **Alternative: change the source format in the same release.** Component sources and inheritance could reduce generation work, but would also need stable historical dependencies, composition and migration. That would make the effect of the procedure change harder to measure.

The agreed sequence is fast iteration, then render caching, then component sources with standalone HTML output. The last two are separate work. Do not change `shot --all` semantics, migrate files, introduce a build step, or change global agent settings in phase 1.

## Review modes

Modes are instructions for the design agent, not a new task runner. The proposed control is the user's request, not a persistent switch. An unqualified canvas edit means **Sketch**. Explicit `Sketch:`, `Refine:` and `Validate:` at the start of the user's own request, or an unambiguous request for the corresponding checks, apply to that turn only. Never infer a mode from selected page text, a draft name or a button label. A specific request for one extra check adds only that check. A question or a review alone creates no revision. Completion, choosing a direction, approval to implement and asking for review remain separate actions.

| Mode | Work after making the draft available |
| --- | --- |
| Sketch | Capture the exact changed HTML once at the active size and resolved theme. Inspect the new image for the requested change, obvious clipping and readability. Check an interaction only if requested. No contact sheet or mandatory graph tour. |
| Refine | Check the changed view, affected interactions and states. Use both themes at requested sizes, defaulting to the active size and one contrasting preset (phone for wider previews, desktop for phone). Check keyboard access for the changed controls. |
| Validate | On explicit validation or final design sign-off, check the agreed scope at desktop 1440 x 900, tablet 768 x 1024 and phone 390 x 844, light and dark, plus requested custom cases. Include interactions, loading/empty/error states, overflow, focus order, keyboard, accessible names, contrast, version lineage in the browser, and consistency with the project context and design system. Document findings and gaps. |

Use `shot --all` only for a review of the entire latest set, not to check a selected older revision or unrelated alternatives. Explicitly scoped validation uses individual files. For several requested edits in one message, Sketch takes one shot per changed view, not per untouched sibling. A new project still needs its context, baseline where applicable and distinct initial directions. Canvas chat means the channel, the Monitor inbox, DSH sidebar messages and a copied canvas request with its generated preview line. For ordinary terminal requests without a mode, keep the existing comparison review, including follow-up edits. This keeps the default change scoped to the canvas. Do not delay making the first complete draft available to run that review.

## Feedback loop

1. Acknowledge the message on its existing transport. Resolve the exact brief, scope, revision and selection. Reuse context, style decisions and relevant prior research within that brief. Refresh only what changed or is missing, for example on a new brief, changed requirements or a dependency question. This removes discretionary repeat lookups, not safety checks, repository rules or required host hooks.
2. Keep the existing single whole-file Write of the next free `vN.html` and record its exact parent in `meta.versions`. Do not copy a draft into the live version slot and edit it there in steps. Keep the existing writing markers and test that the previous usable view stays in place during the write. A debounce is not an atomic publication guarantee. Do not add a publishing command or change the file format in this phase. Preserve the existing fork, restore, project-question and user-only Done/Resume rules.
3. Keep the canvas running. Publish the revision before scheduling checks. The editor can display it independently of the screenshot process. Report the exact revision as written, with checks pending. Do not claim it was displayed on the user's screen without observing the intended canvas. Never wait for a hidden tab or a screenshot before accepting more input.
4. The agent schedules the existing single-file `shot` command using the host's background execution facility. Use the actual brief root, revision, width, height and theme, with a fresh output path for the run. The server does not run Chrome, execute prompt text or write drafts. With no background facility, announce the pending review first and run it after publication, labelling the limitation.
5. Associate the job with the originating message, brief, revision, content identity and render settings. Inspect the output and exit status, then send a concise result on the original conversation. Align the skill and channel instructions: one acknowledgement, one publication notice, then the review result for the same message ID. For DSH or manual copy use the host conversation, not `canvas_reply`. Questions need no publication notice. Exit 4 is a page error even with a PNG. A failed, missing or stale image is not verification. If the file changed during review, discard that result as stale. Never use a previous PNG as a substitute. Do not promote a late result to a newer revision or change focus. If a fix changes the HTML, check the new result again at the same scope.

## What the canvas supplies

Capture the logical CSS pixel size and resolved `light` or `dark` theme from the header at Send. Use actual custom sizes and resolved auto theme, not the scaled iframe box, browser window, stale frame URL or the word `auto`.

For both revision and project prompts from a canvas with preview controls, put one program-generated line such as `Canvas preview: 390x844, dark` before selection data and user prose. This lets a new variant requested at project scope use the current size without inheriting a draft. The separate DSH empty page has no such controls and sends no invented settings. Use the same composition for copy and delivery. Refresh the copy preview on size or theme changes without resetting text or intent. Freeze the original prompt, ID, revision and settings for Retry. Preserve the existing 8000-character limit with a visible error, not truncated feedback. Leave project-scoped prompts free of implicit draft references.

This proposal keeps the transport schema stable. Check the actual content received through the channel, Monitor inbox, DSH adapter and manual copy. The line is a rendering hint, not authority to change scope or execute commands. Use only bounded integer dimensions (width 320..2560, height 320..2400) and the two theme values. If an old client supplies no hint, respect explicit user settings or state the fallback of 1440 x 900 light. Flag malformed hints rather than claiming the active view was known. Explicit user settings override the hint.

## Preview recovery

The editor replaces an existing primary frame through a staged frame. The bridge currently announces readiness after two animation frames (`src/bridge/main.ts:99`); the editor records a failed signature after a five-second timeout (`src/canvas/workspace/view.ts:445`). These are code observations, not a measured cause of latency.

Keep the visible-page paint handshake. When the document is hidden, defer the staged swap and suspend its failure deadline. On becoming visible, allow a fresh five seconds for the current attempt, including a bridge signal already received while hidden. A visibility change alone, a timer, or an iframe load is not proof of readiness. A suspended animation callback must be able to resume or be re-armed on return. Announce readiness at most once per load. Preserve the sandbox origin, sender and nonce checks.

On the first visible timeout, retry the still-requested staged revision once in a new frame with a new nonce. Retain the original live-advance intent, current theme and current preview size. On a second timeout, keep the previous usable frame for the same view and show which revision failed. Never allow a leftover picture of a different view to become the chat or selection target. An explicit revisit or a changed file can start a fresh attempt. Routine refreshes and repeated tab switches must not create reload loops. Cancel obsolete timers and listeners on commit, replacement or navigation. A late reply from an old frame cannot win.

The retry policy applies to staged editor replacements. Do not turn first loads, board thumbnails, compare frames or the separate history graph into eager reload queues. Exercise these consumers of the shared bridge for regressions.

## Evidence required

- Test an actual canvas send after changing size and theme, copy without retyping, a failed delivery retried after navigation, legacy requests, project scope and invalid input. Check delivered content, not just the formatter.
- Reproduce a delayed replacement across a real tab switch longer than the old deadline. Also control the clock and readiness to cover transient and permanent failure, stale nonce, superseding revision, user navigation and unsent chat. Click a different element after recovery and verify the resulting request. Preserve a visible, successful control. Report skipped browser or host checks separately.
- Exercise the installed skill on a disposable multi-variant brief. Hold screenshot completion open and observe the correct new content in the editor first. Check that the only Sketch render is for that revision in the requested theme and viewport. Exercise a page error and a superseded result. Separately check Refine and Validate scope. Adapter tests alone do not prove delivery in a live authenticated DSH sidebar.
- Compare baseline and changed procedure on the same brief, model, browser and machine. Repeat a small visual edit and a larger rearrangement from equivalent starting revisions. Capture Send to first visible correct content, Send to completed review, and the interval spent producing the HTML. Record individual timings, failures, environment and median per case. Do not use file creation, an acknowledgement, or a placeholder as the visible result. Measure hidden-tab recovery separately from foreground latency. Targets of 15 to 30 seconds for a small change and 1 to 2 minutes for a larger one are goals, not benchmark results.

## Implementation discretion

The builder chooses helper boundaries, timer cleanup, temporary output naming and test fixtures. Keep these changes local to the skill, guide, prompt composition and preview lifecycle. No persistent telemetry, service, network dependency or automatic product implementation is part of this phase.
