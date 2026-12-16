# Fast Canvas Iteration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Publish each canvas revision before review, check only the requested scope and recover a staged preview after a tab switch.

**Architecture:** Snapshot display settings with the existing prompt, not the transport envelope. Keep review scheduling in the agent instructions. Keep staged frame ownership, readiness and retries in the editor, separate from history.

**Tech Stack:** Bun, TypeScript, sandboxed browser frames, Chrome, agent-browser, Markdown skill instructions.

**Spec:** [Approved phase one design](../specs/2026-12-16-fast-canvas-iteration-design.md) (baseline `d9f1229`).

## Global Constraints

- Preserve numbered HTML, one whole-file Write, exact parent, selected scope, user-only Done/Resume and existing brief isolation.
- No new dependencies, CLI commands, cache, persistent mode, background daemon, telemetry or change to `shot --all`.
- Use CSS pixels: width 320..2560, height 320..2400. Resolve `light` or `dark` at Send. Keep the 8000-character limit and existing prompt contexts.
- Keep origin, source and nonce checks. Visible attempts have 5000 ms each, one automatic retry. Keep the last usable preview during replacement.
- Use the isolated worktree. Record each command's exit code and skips. Separate intended failing assertions from setup errors. Commit and push only when authorized.

## Review Focus

1. A theme change on an embedded canvas must update Copy without retyping or resetting an intent.
2. A failed send followed by another revision and size change must retry the same payload.
3. A ready signal received while hidden must not retarget chat until the editor is visible.
4. A stale timeout from v2 must not replace v3 or reset v3's retry budget.
5. A late successful screenshot with a different content identity must not verify the current revision.

---

### Task 1: Capture the displayed settings, not the frame address

**Files:** `src/canvas/header.ts`, `src/canvas/workspace/actions.ts`, `src/canvas/inspector.ts`, `src/canvas/app.ts`. Tests: `tests/unit/workspace.test.ts`, `tests/canvas-workspace-composer-browser.test.ts`, `tests/canvas-workspace-browser.test.ts`, `tests/channel.test.ts`, `tests/channel-inbox.test.ts`, `tests/dsh-canvas.test.ts`.

**Interfaces:** Add `export type PreviewSettings = PreviewSize & { theme: Theme }` and `Header.get currentPreview(): PreviewSettings` in `header.ts`. Add `preview?: PreviewSettings` to `Captured` and `CapturedContext`. Keep `buildPrompt(captured: Captured, description: string): Prompt | null` and the wire shape unchanged.

- [ ] **1. Pin generated text and actual delivery.** Extend the fork Retry test to type before switching to phone and dark, copy, send, then switch to tablet and light while delivery fails. Test automatic system theme changes with a controlled media query. Cover restore, project, new variant and selected text containing a false hint. In the existing channel, inbox and DSH fixtures compare received text with the generated prompt, preserving the DSH heading. Keep legacy no-hint controls. Check the boundary on the entire composed request, not the description alone.

```ts
// Preview follows the header; the retry follows the original send.
expect(sent.text.split("\n")[0]).toBe("Canvas preview: 390x844, dark");
expect(sent.text).toBe(copied);
expect(await evaluate("promptCalls[1].request")).toEqual(sent);
expect(project.context).toEqual({ scope: "project" });
expect(project.text).toStartWith("Canvas preview: 768x1024, light\n");
expect([accepted8000.status, refused8001.status]).toEqual([200, 400]);
```

- [ ] **2. Run focused tests.** `bun test tests/unit/workspace.test.ts tests/canvas-workspace-composer-browser.test.ts tests/canvas-workspace-browser.test.ts tests/channel.test.ts tests/channel-inbox.test.ts tests/dsh-canvas.test.ts`. Require missing hint on the baseline, not a harness timeout. Existing forwarding controls may already pass.
- [ ] **3. Implement composition.** Wrap the current builder as `buildBody(captured: Captured, description: string): Prompt | null`. Prefix its non-null text once if settings exist. Expose a new value from the header getter, not a mutable reference. Extend `Inspector.show(node: VersionNode | undefined, selection: Selection | null, intent: unknown = null, advance = false, preview?: PreviewSettings): void` to replace the captured object. Pass the snapshot from both `showRequest` branches and refresh on theme and size changes. Do not read the not-yet-built header from the inspector constructor or current settings from Retry. Return a visible length error in `sendPrompt` using `MAX_PROMPT` without truncating Copy. Keep server-side validation.
- [ ] **4. Rerun step 2.** Require the correct generated line, captured payload, unchanged project scope and distinct malformed/absent cases. Check the no-controls DSH empty page still sends no hint. Include `bun test tests/canvas-workspace-chat.test.ts tests/canvas-live-session-browser.test.ts` to cover composer and live controls.
- [ ] **5. Review the scoped diff.** Proposed commit: `feat: send the active preview settings with canvas requests`.

### Task 2: Guard the staged editor replacement

**Files:** `src/canvas/workspace/view.ts`, `src/bridge/main.ts`. Test `tests/canvas-workspace-browser.test.ts`; reuse `tests/canvas-workspace-composer-browser.test.ts` for unsent text. Keep the `src/canvas/app.ts` message filter and separate history timeout intact.

**Interfaces:** Keep `WorkspaceView.commit(frame: HTMLIFrameElement): void` as the validated entry. Add private `stage(node: VersionNode, retry: boolean): void`, `watchStage(frame: HTMLIFrameElement, node: VersionNode, retry: boolean): void` and `cancelStage(): void`. Keep `announceReady(): void` in the bridge.

- [ ] **1. Add deterministic browser cases.** Use the existing navigating bad revision as the no-handshake control. In a separate fixture hold the real staged ready event at the parent, drive visibility and capture only the staged 5000 ms timer. Release the validated signal while hidden. Exercise first-attempt failure then success, permanent failure, changed hash, explicit revisit, transition to another view and a superseding v3. Deliver late callbacks after cancellation; force a wrong nonce separately. Test a same-view live advance with unsent text and select a different element after recovery.

```ts
// Hidden readiness cannot switch scope; the retry is a different frame.
expect(hidden.request).toContain("home/s (v1)");
expect(resumed.request).toContain("home/s (v2)");
expect(retry.nonce).not.toBe(first.nonce);
expect(permanent.attempts).toBe(2);
expect(permanent.label).toContain("v2 failed to load");
expect(afterStaleTimeout.request).toContain("home/s (v3)");
expect(afterStaleTimeout.description).toBe("Keep my draft");
```

- [ ] **2. Run `bun test tests/canvas-workspace-browser.test.ts tests/canvas-workspace-composer-browser.test.ts`.** Require distinct baseline failures for a hidden swap or expired hidden deadline and the missing second attempt. Do not use the test runner timeout as evidence.
- [ ] **3. Implement the lifecycle.** In `showInPrimary` cancel obsolete stages and place the first primary directly as today. For replacements, `stage` uses `place` with a fresh nonce and carries forward `stagedAdvance` on retry. `watchStage` owns one visibility listener and timer per attempt. Clear the deadline on hide; on return commit a previously validated ready frame or arm a fresh deadline. Check frame identity, visibility and the current timer generation before timeout. Commit only the current frame while visible. Detach handlers on every exit including editor teardown and when the requested node disappears. A retry spends its budget only on a visible timeout. On exhaustion use the existing same-view fallback and failure label. Reset failed suppression on explicit revisit or a different content signature, not routine renders.
- [ ] **4. Keep two visible animation frames before the bridge posts once.** Cancel and re-arm an interrupted chain on visibility changes, removing the listener on successful post. Verify there is no duplicate signal across repeated hide/show cycles. Never promote `load` or a clock to readiness.
- [ ] **5. Rerun step 2.** Bound the two existing permanent failure waits for two visible attempts plus margin, not all tests globally. Run `bun test tests/canvas-live-session-browser.test.ts tests/canvas-selection-browser.test.ts tests/canvas-lineage-browser.test.ts`. Confirm selection, comparison, board and history work. Independently hold a replacement across a real tab switch over five seconds; verify actual hidden state and rendered content before and after. Keep simulated and real observations separate.
- [ ] **6. Review the scoped diff.** Proposed commit: `fix: resume staged previews and retry one failed load`.

### Task 3: Make Sketch the canvas default and measure it

**Files:** `skills/design-studio/SKILL.md`, `skills/design-studio/references/review.md`, `src/channel/server.ts` (instructions only), `docs/guide.md`, `docs/development.md`. Tests: `tests/canvas-installed-skill.test.ts`, `tests/channel.test.ts` and a disposable installed-skill run.

**Interfaces:** Consume `Canvas preview: 390x844, dark` from Task 1. Use `design-studio shot <draft.html> --width 390 --height 844 --theme dark --out <fresh.png>` per Sketch view. Preserve transport fields and the CLI exit codes.

- [ ] **1. Capture the old workflow.** In a disposable multi-variant brief run a small padding edit and a larger rearrangement on the unchanged installed baseline. Record the request, visible result, HTML production interval, actual shot arguments, completion and failures. Test packaged instructions for the new mode distinction and the live initialization instructions for the publication notice.

```ts
expect(skill).toMatch(/Sketch[\s\S]*Refine[\s\S]*Validate/);
expect(skill).not.toContain("After fixes, run `--all` again");
expect(review).not.toContain("Ending each round with `--all` guarantees that");
expect(instructions).toContain("checks pending");
```

- [ ] **2. Run `bun test tests/canvas-installed-skill.test.ts tests/channel.test.ts`.** Require old instructions at the failing assertions. Verify the isolated marketplace copy is actually the tested source before treating a result as evidence.
- [ ] **3. Update the policy and examples.** Bring up the canvas before checks. Process each ID once. Acknowledge, publish a complete revision with parent, report checks pending and launch the scoped shot in the background. Use the same ID for the final result; DSH and copy use their host conversation. Keep answering requests while checks run. Document the no-background fallback, fresh paths, content identity before/after, exit 4 even with PNG, failed and superseded jobs and rechecking after fixes. Keep mandatory host checks. Reuse brief context and refresh on scope changes. Treat the hint as bounded data, never shell input. Distinguish invalid hints from legacy absence, disclose 1440 x 900 light fallback and honor explicit settings.
- [ ] **4. Specify one-turn modes.** Apply Sketch to canvas channels including generated copy. Preserve ordinary terminal comparison and initial project discovery. Refine uses affected states, keyboard and both themes at requested sizes or active plus contrasting preset. Validate on explicit request or final sign-off covers the approved scope at 1440 x 900, 768 x 1024 and 390 x 844 in both themes plus custom cases, accessibility, interaction, lineage and design documentation. Do not mistake a selected label, question, extra check or Done for a mode change. Reserve `--all` for the whole latest set.
- [ ] **5. Rerun step 2 and verify behavior independently.** Use the same installed workflow with slow capture. Check the rendered change before releasing capture, one matching shot and no sibling shot. Overlap a later edit with a successful earlier result, mutate a disposable input during another capture and cause a page error. Require correct revision attribution, stale rejection and explicit error respectively. Exercise Refine, Validate, a subsequent implicit Sketch and legacy and malformed hints. Inspect a real authenticated DSH sidebar separately or report it unverified.
- [ ] **6. Measure and integrate.** Repeat both baseline and changed scenarios at least three times each on equivalent starting revisions with the same model, machine and browser. Report per-run timings and medians separately for Send to visible content, HTML production and review. Keep background recovery separate. Targets of 15 to 30 seconds and 1 to 2 minutes are not measured results. Record the repeatable protocol in `docs/development.md`.
- [ ] **7. Run `bun run typecheck`, `bun test` and `git diff --check` separately on the combined tree.** Require exit 0, review skipped cases and inspect the complete diff including new files. Confirm the protected behaviors with narrow negative controls, restore and recheck. Proposed commit: `feat: show canvas edits before scoped design review`. Share a verified GitHub URL only after publication is authorized and the remote PR head matches the tested commit.
