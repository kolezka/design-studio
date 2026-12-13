# Variant-centered Editor Implementation Plan

> For agentic workers: execute the testable tasks below independently, then verify the combined browser workflow.

**Goal:** Return to unfinished work directly and refine a variant without accumulating cards.

**Architecture:** Keep version files and graph lineage intact. Derive the workspace from scanned nodes, store variant completion outside the design files, and carry explicit chat scope to each transport.

**Tech Stack:** Bun, TypeScript, native DOM, SSE, sandboxed previews.

**Spec:** `docs/superpowers/specs/2026-12-13-variant-centered-editor-design.md`

## Global constraints

No automatic completion, file migrations, overwriting old revisions, or cross-origin access to session operations. Keep legacy multi-view designs usable. UI copy is English.

## Review focus

- Multiple views in the same named variant share completion, not revision lists.
- Marking done does not navigate until a later entry.
- Empty, missing and unreadable state are distinct.
- Reconnecting or finishing a background write does not switch the active variant.
- Project prompts without a draft work over both standalone and DSH transports.

## Tasks

1. [ ] Add a variant workspace model and completion persistence. Cover shared variants and legacy drafts, creation order and explicit resume. Test absent and corrupt completion records separately.
2. [ ] Extend `src/shared/chat.ts`, channel, inbox and `dsh/canvas.js` with explicit project scope, keeping existing version messages valid. Test project questions, refinement and fork instructions at the receiving end.
3. [ ] Build the editor and board in `src/canvas/app.ts`, `page.html` and `page.css`. Bind selection and revision history to the active view. Expose comparison and non-destructive restoration. Remove the marketing header. Test navigation in a real browser.
4. [ ] Add a collapsible chat panel and targeted live activity. Check background arrival, retry after failure, reduced motion and keyboard controls. Keep revision lineage available as history.
5. [ ] Typecheck, run the full Bun suite, inspect the final diff, commit and open a feature PR without merging.
