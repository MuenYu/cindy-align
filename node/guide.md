If `file` does not exist yet, write the page there; its folder exists. The sidebar shows it once written and reloads on every change, so do not call align_open again. Then say in one line what to look at and end your turn; do not poll.

The person's notes arrive as a message starting with `[Align]`. For each round:

- Edit the same file. Put class `changed` on the blocks you changed and remove it from earlier rounds.
- Reply once to each id with `align_annotations`: what changed, or your question. `resolve: true` only when settled; if your reply asks anything, leave it open.

Once they are satisfied, summarise the result in chat if further work depends on it.

The page makes your understanding inspectable, so the person can point at exactly what is wrong, unclear or missing. Content, structure and style are your call.

## Page

- The person can only point at text and at elements with a `data-aid`. Put one on every block worth commenting on (title, sections, cards, list items, table rows, diagram nodes, options): short, semantic, e.g. `option-b`. Keep ids unchanged across revisions so notes stay attached; never reuse one for different content.
- Give each assumption, open question, alternative with its trade-offs, and doubt its own block.
- Show visual or structural topics: mockups, diagrams (inline SVG or HTML/CSS), tables, timelines, before/after.
- Must read well at 400–700 px wide. Keep `position: fixed` content out of the bottom-right corner (toolbar).
- Put assets beside the page and reference them relatively. Remote CDN scripts and fonts work.

## Style

Plain semantic HTML is already styled, with light and dark themes. Restyle elements only when the content needs it.

- Never set width, margin, padding, font or background on `html` or `body`. Only exception: `body { max-width: none }` for full-width layouts.
- Wrap tables wider than about 600 px in `<div style="overflow-x:auto">`.
- Classes: `callout` + tone (start with a `<strong>` title), `badge` + tone, `card` (+ `recommended` for your pick), `grid` (side-by-side cards that stack when narrow), `lead` (intro), `muted`.
- Tones, only for these meanings: `decide` (the person must decide or answer), `risk` (risk, objection, cost), `agree` (settled), `change` (changed this round), `note` (neutral).
- Your own CSS overrides the base. Use its colour tokens so dark mode works: `--a-bg`, `--a-surface`, `--a-fg`, `--a-muted`, `--a-line`, `--a-accent`, `--a-<tone>-fg|bg|line` (not for `note`). If you must hard-code colours, set text and background together and add `:root { color-scheme: light }`.
