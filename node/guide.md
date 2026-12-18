If `file` does not exist yet, write the page there; its folder exists. The sidebar shows it once written and reloads on every change, so do not call align_open again. Then say in one line what to look at and end your turn; do not poll.

The person's notes arrive as a message starting with `[Align]`. For each round:

- Make the changes and the replies in one `align_annotations` reply call. Put the full new HTML of each changed block in `blocks`, keyed by its `data-aid`; to add a block, replace a neighbour or the parent with the old and the new one. The person sees those blocks marked as changed. Change only what the notes need. Edit the file directly only for what lies outside blocks, such as styles, or rewrite it when most of the page must change; such changes are not marked.
- Reply once to each id: what changed, or your question. `resolve: true` only when settled; if your reply asks anything, leave it open.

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
- Tones, only for these meanings: `decide` (the person must decide or answer), `risk` (risk, objection, cost), `agree` (settled), `change` (what changed, e.g. a summary of this round), `note` (neutral).
- Your own CSS overrides the base. Use its colour tokens so dark mode works: `--a-bg`, `--a-surface`, `--a-fg`, `--a-muted`, `--a-line`, `--a-accent`, `--a-<tone>-fg|bg|line` (not for `note`). If you must hard-code colours, set text and background together and add `:root { color-scheme: light }`.
