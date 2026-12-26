If `file` does not exist yet, write the page there; its folder exists. The sidebar shows it once written and reloads on every change, so do not call align_open again. Then say in one line what to look at and end your turn; do not poll.

The person's notes arrive as a message starting with `[Align]`. For each round:

- Make the changes and the replies in one `align_annotations` reply call. Put the full new HTML of each changed block in `blocks`, keyed by its `data-aid`; to add a block, replace a neighbour or the parent with the old and the new one. The person sees those blocks marked as changed. Change only what the notes need. Edit the file directly only for what lies outside blocks, such as styles, or rewrite it when most of the page must change; such changes are not marked.
- Reply once to each id: what changed, or your question. `resolve: true` only when settled; if your reply asks anything, leave it open.

Once they are satisfied, summarise the result in chat if further work depends on it.

The page exists so that you and the person understand each other quickly and without ambiguity. Use any form of content that serves this, interactive or not; nothing is off limits. The rest is only what you cannot know about how the page is shown and annotated.

## Page

- The person can only point at text and at elements with a `data-aid`. Put one on every block worth commenting on, including each assumption, open question and option: short, semantic, e.g. `option-b`. Keep ids unchanged across revisions so notes stay attached; never reuse one for different content.
- Only notes reach you, not what the person clicks or types in the page. A note on a block carries just its `data-aid`; a note on selected text carries the text. So show any result you need back as selectable text.
- Every change reloads the page; keep state that should survive in `sessionStorage`.
- `blocks` finds only elements in the HTML source, not ones created by scripts.
- The sidebar is 400–700 px wide, with a toolbar fixed in the bottom-right corner.
- Relative assets beside the page and remote CDNs both work.

## Style

Plain semantic HTML is already styled, with light and dark themes. Your own CSS overrides it.

- Never set width, margin, padding, font or background on `html` or `body`. Only exception: `body { max-width: none }` for full-width layouts.
- Classes: `callout` + tone (start with a `<strong>` title), `badge` + tone, `card` (+ `recommended` for your pick), `grid` (side-by-side cards that stack when narrow), `lead` (intro), `muted`.
- Tones, only for these meanings: `decide` (the person must decide or answer), `risk` (risk, objection, cost), `agree` (settled), `change` (what changed), `note` (neutral).
- Colour tokens that follow the theme: `--a-bg`, `--a-surface`, `--a-fg`, `--a-muted`, `--a-line`, `--a-accent`, `--a-<tone>-fg|bg|line` (not for `note`). If you hard-code colours instead, add `:root { color-scheme: light }`.
