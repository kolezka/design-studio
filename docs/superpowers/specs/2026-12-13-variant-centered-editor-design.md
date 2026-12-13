# Variant-centered editor

Open the editor for unfinished work, preferring the last viewed unfinished variant, then the most recently created. If all variants are done, open the variants board. With no variants, offer to create the first one in project chat. Only the user marks work done or resumes it. Neither action changes the current screen.

The board represents directions, not revisions. A named variant can contain multiple views; legacy drafts without a variant remain independent. Refine the active view by adding a revision without moving the user. Keep earlier revisions for inspection, comparison and restoration. Explicitly forking starts a new direction without altering the original.

A compact toolbar replaces the introductory banner. A collapsible chat panel can be opened without selecting anything. Its context is project, view, or selected element. Distinguish delivery from actual agent activity. Keep the last usable preview until its successor is ready; background changes must not steal focus. Respect reduced motion and preserve a failed prompt for retry.

## Approaches

The graph-first approach makes side-by-side exploration easy but makes small refinements hard to see. An unconditional editor loses the overview once work is done. The chosen approach uses the completion state only on entry, retaining explicit navigation thereafter.
