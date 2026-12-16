# Render and review

## Rendering

```bash
design-studio shot --all .design                       # latest version of every draft, light and dark, plus shots/sheet-<theme>-1440x900.png
design-studio shot --all .design --width 390 --height 844 --theme light   # phone pass
design-studio shot .design/drafts/<target>/<draft>/v2.html --theme dark --height 1800   # one draft, long page
design-studio shot .design/drafts/<target>/<draft>/v5.html --width 390 --height 844 --theme dark --out .design/shots/checks/<target>-<draft>-v5-dark-390x844-<run>.png   # Sketch check of one canvas edit
```

Which command a round needs depends on the mode in `SKILL.md`: the whole latest set with `--all` for a first round, a terminal review or a review of the entire set; individual files with a fresh `--out` for Sketch, Refine and scoped Validate.

Open the PNGs with the file-reading tool and look at them. The sheets give the overview; open the single PNG wherever the sheet shows something odd or too small to judge.

- Exit 1: no screenshot. Fix the cause; do not review from the source instead.
- Exit 4: the PNGs exist but a page threw, and the error is printed. That is a failed check, not a verified render. A Tailwind error leaves the page unstyled: `@apply` works only with Tailwind utilities, so define reusable classes with `@utility`.
- `--height` sets the visible area; file names carry width and height (`v2-dark-1440x1800.png`). Below 500 px the draft is drawn in a frame of the exact width, and the grey strip on the right is not part of the design.
- Every render you describe must be newer than the HTML it shows. Render to a fresh `--out` path after the last write, and discard the result if the file's hash changed during the run.

## Checklist

A full round works through every item. Sketch looks only at the requested change, clipping and readability in the changed view. Fix every failed item, render the changed files again at the same scope, and look again.

1. **First glance.** The most important thing on the screen is the most prominent one. One primary action per area.
2. **Content.** Real labels and data from `context.md`. Every element the code lacks is in `proposed`.
3. **States.** Empty, in progress, error and long values are visible and none of them breaks the layout.
4. **Alignment and rhythm.** Edges line up, spacing follows one scale, related items sit closer than unrelated ones.
5. **Type.** At most three sizes in a block, clear hierarchy, numbers and ids in a monospace face where they are compared.
6. **Colour.** Accent only for actions and current state; status colours mean the same thing everywhere; body text is readable in both themes (no light text on a light button, no grey on grey).
7. **Dark theme.** Not an inversion: surfaces step up in lightness, borders stay visible, nothing stays white.
8. **Overflow.** Nothing scrolls sideways at 390; long paths and URLs truncate or wrap on purpose.
9. **Consistency.** With a design system: only its tokens. Across screens of one direction: the same shell markup.
10. **Taste.** No decoration without a job: no gradients, glows or emoji unless the design system asks for them. One button pair, one radius family, one card recipe per draft (`taste.md`).
11. **Copy.** No banned word, stock line, invented figure, default-cast name or template residue in the rendered text; buttons are a verb and an object; empty, error and confirmation text is written, not stock (`taste.md`).
