# Taste

Rules that keep a draft from reading as model-made. Adapted for app UI drafts from
[taste-skill](https://github.com/leonxlnx/taste-skill) 2.5.1 by Leonxlnx (MIT, notice in
`THIRD_PARTY_NOTICES.md` at the plugin root). The marketing-site rules there (one section per
screen, mandatory photographs, shader scenes, the browser gate) are left out on purpose.

One tell proves little; clusters and repetition are the signal. Every ban needs a positive move
beside it, or the nearest substitute shows up instead.

## One system per direction

A draft has exactly one of each: button pair (one filled primary per view, one secondary style,
text links as links), radius scale, card recipe, hairline, link look, heading scale. Never a
second grid or spacing scale inside one draft.

- Spacing from 4, 8, 12, 16, 24, 32, 48, 64, 96 for every margin, gap and padding.
- Two boxes deep at most: never text in a card in a card.
- One height per row of cards or tiles.
- Radius: one family (sharp 4/6/8, soft 8/12/20 or round 10/16/24) for frames, panels and
  controls.
- No ghost, gradient, shadowed or slanted buttons, and no third button style.

## Type

- One family, or a display face plus a text face, plus a monospace for ids, numbers and code.
  Load them; a fallback stack is not a choice.
- Text people read is 14px or more with line height 1.4 to 1.6; nothing under 12px.
  Muted grey only for labels, dates and meta, never for content.
- Sentence case everywhere. Labels at weight 500, never tracked capitals or small caps.
- Curly quotes. A number never wraps away from its unit. Tabular numerals where numbers are
  compared in a column.
- Emphasis by weight or contrast, never by a coloured marker behind words.
- One size per kind of element across the screen (every card title, every figure). A figure
  never outgrows the screen's title.

Pairings that work for product UI, when no design system picks one (Google Fonts):

| Feel | Display / text | Mono |
| --- | --- | --- |
| Exact, technical | Geist | Geist Mono |
| Neutral, engineered | IBM Plex Sans | IBM Plex Mono |
| Friendly, compact | Instrument Sans | DM Mono |
| Warm, readable | Hanken Grotesk | DM Mono |
| Editorial | Schibsted Grotesk | JetBrains Mono |
| Sturdy | Host Grotesk | JetBrains Mono |
| Rounded | Figtree | DM Mono |
| Serif headings | Newsreader / Hanken Grotesk | JetBrains Mono |

Different directions get different pairings, never Inter in all three by default.

## Colour

- The interface is 90 to 95% neutral. Colour comes from content, state and real logos.
- One near-black ink, never `#000`; hairlines at 12 to 15% of it.
- One accent at most: the primary button, focus ring, links, current state. Under 3% of a screen
  elsewhere. Its label 4.5:1 on it, it 3:1 on the ground.
- Status colours mean one thing each, everywhere.
- No violet or lavender as the draft's own accent, ground or gradient unless the product's brand
  is violet. It is the default model palette.
- Body text 4.5:1 or more in both themes.

## Copy and sample data

Draft text comes from `context.md` and the code. What it lacks gets a plainer line, not an
invented one.

- **Banned words** (each stands in for a fact): delve, tapestry, realm, embark, beacon, myriad,
  plethora, meticulous, elevate, unlock, unleash, empower, harness, supercharge, seamless,
  effortless, cutting-edge, revolutionary, transformative, holistic, next-level, world-class,
  game-changer, state-of-the-art, synergy, leverage, reimagine, powerful, robust, unparalleled.
  A word that is literal for the domain stays.
- **Stock lines:** "Unlock the power of", "Say goodbye to", "X made simple", "at your
  fingertips", "in just a few clicks", "It's not just X, it's Y", "Ready to transform your X?".
- **Residue:** "[Company Name]", lorem ipsum, `{{tokens}}`, markdown `**` or `##` on the
  rendered page, "Certainly!".
- **Invented specifics:** "38% fewer re-runs", "Trusted by 10,000+ teams", "Batch No. 047".
  Numbers only from the product or labelled as sample data in `meta.json`.
- **The default cast:** Priya, Daniel Okafor, Marcus, Sarah J., Elara, Acme, Northwind, Lumen,
  Nimbus, Apex. Use names that fit the product's market, varied in length and origin.
- **The stat strip:** three or four big figures over one-word labels on every dashboard. Show a
  figure where the user acts on it.
- **Shapes:** the -ing rider (", ensuring a smooth start"), the question answered at once ("The
  result? Three hours back."), "X. Y." two-fragment headings, "not X but Y" and its substitutes
  ("rather than", "without the"), virtue words about the product (simply, truly, effortless,
  thoughtful).
- **Process talk:** "Below you'll find", "This section shows", "We've added".
- **Punctuation:** em dashes everywhere, exclamation marks in UI text, emoji as bullets.
- **Microcopy:** write the empty state, the error and the confirmation in the product's voice.
  A button is a verb and an object ("Export invoices"); an error names the field and what to type.
- **Perfect evenness:** every card the same length. Real data is uneven; show that.

Over-correction is its own tell:

| Rule applied | Habit it breeds | Counter |
| --- | --- | --- |
| No em dashes | comma splices, only full stops | colons, brackets, semicolons where natural |
| No "not X but Y" | "rather than", "instead of" | state the positive fact alone |
| No hype words | calm words: quietly, steady, honest | a fact in place of the adjective |
| Avoid threes | everything in pairs | as many items as there are |
| Be specific | invented numbers | the product's data, or a plainer line |

Not tells: plain "is" and "has", perfect grammar, a list of three when there are three things,
the product's own wording.

## Access

- Every control has a name; an icon-only button gets `aria-label`.
- Form fields have a visible `<label>`; a placeholder is never the label. Errors appear under
  their field on submit, not while typing.
- Headings step down one level at a time; no `tabindex` above 0.
- A visible focus ring (2px, the accent, 3:1 on the ground) that never animates.
- Controls outside running text are 44px tall on touch layouts.

## Never

- Fade-in on scroll, parallax on text, tilt on hover, carousels, timed tabs, random blinking.
- A drawn look-alike of a real logo. Real product icons keep their own colours.
- Invented reviews, quotes, customers or metrics presented as real.
- Decoration without a job: gradients, glows, glass blur and emoji, unless the design system asks
  for them.
- Copying a reference site's code, copy, pictures or signature effect.
