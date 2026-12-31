If `file` does not exist yet, write the page there; its folder exists. The sidebar shows it once written and reloads on every change, so do not call align_open again. Then say in one line what to look at and end your turn; do not poll.

The person comments with Cindy's annotation; it arrives in their message under `# Browser comments:`, with a screenshot. A `#name` in the target selector is the block's `data-aid`; otherwise find the block by the target text and the marker in the screenshot. For each round:

- Make all changes in one `align_edit` call: the full new HTML of each changed block, keyed by its `data-aid`. To add a block, replace a neighbour or the parent with the old and the new one. The person sees those blocks marked as changed, until the next change of the page. Change only what the comments need. Edit the file directly only for what lies outside blocks, such as styles, and before `align_edit`, or rewrite it when most of the page must change.
- Then answer each comment in chat: what changed, or your question. If one is unclear, ask instead of guessing.

Once they are satisfied, summarise the result in chat if further work depends on it.

The page exists so that you and the person understand each other quickly and without ambiguity. Use any form of content that serves this, interactive or not; nothing is off limits. The rest is only what you cannot know about how the page is shown and commented on.

## Page

- Put a `data-aid` on every block worth commenting on, including each assumption, open question and option: short, semantic, unique, starting with a letter, e.g. `option-b`. In an SVG, put one on the `<g>` of each node: without it, only the whole drawing can be selected.
- What the person clicks or types in the page does not reach you, except as far as it shows in the screenshot of a comment.
- Every change reloads the page; keep state that should survive in `sessionStorage`.
- `blocks` finds only elements in the HTML source, not ones created by scripts.
- The sidebar is 400–700 px wide, a phone about 380 px. The person can open the page on their phone from the card in the chat; there it does not reload by itself: they close it and open it again.
- Put scripts, styles, fonts and images beside the page and link them relatively. Remote ones, such as from a CDN, do not load on the person's phone.

## Style

Plain semantic HTML is already styled, with light and dark themes. Your own CSS overrides it.

- Never set width, margin, padding, font or background on `html` or `body`. Only exception: `body { max-width: none }` for full-width layouts.
- Classes: `callout` + tone (start with a `<strong>` title), `badge` + tone, `card` (+ `recommended` for your pick), `grid` (side-by-side cards that stack when narrow), `lead` (intro), `muted`.
- Tones, only for these meanings: `decide` (the person must decide or answer), `risk` (risk, objection, cost), `agree` (settled), `change` (what changed), `note` (neutral).
- Colour tokens that follow the theme: `--a-bg`, `--a-surface`, `--a-fg`, `--a-muted`, `--a-line`, `--a-accent`, `--a-<tone>-fg|bg|line` (not for `note`). If you hard-code colours instead, add `:root { color-scheme: light }`.
