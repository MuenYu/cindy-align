---
name: align
description: Align with the person on an idea, plan, spec, architecture, design, UI mockup or set of options through an HTML page they annotate. Use when they ask to align on, review or discuss something visually, or type `/align <topic>`.
---

# Align

Write a page that makes your understanding inspectable, so the person can point at exactly what is wrong, unclear or missing. Content, structure and style are your call.

## Loop

1. **Write** `~/.align/artifacts/<short-slug>/index.html` (or where the person says), with assets beside it and referenced relatively. Remote CDN scripts and fonts work.
2. **Open** it: `align_open` with the absolute `path` (or `ghost_call` with `ghost_id: "align"`, `tool` and `args`). If `shown` is false, give the person the `url` or retry after a few seconds. Say in one line what to look at, then end your turn; do not poll.
3. **Annotations arrive** as a user message starting with `[Align]`, each with an id (`n3`), where it points and the note. A note on several elements is about them as a group.
4. **Edit** the same file; it reloads by itself. Then call `align_annotations` `reply` once per id: one or two lines on what changed, or your question. `resolve: true` only when settled; if your reply asks anything, leave it open.
5. Repeat until the person is satisfied, then summarise the result in chat if further work depends on it.

To resume after a break, `align_annotations` `read` lists the open threads (`all: true` adds resolved ones). It never shows unsent drafts and works only in the task the page is open in.

## Page

- Put `data-aid` on every block worth commenting on (sections, cards, list items, table rows, diagram nodes, options): short, semantic, e.g. `option-b`. Keep ids unchanged across revisions so notes stay attached; never reuse one for different content.
- Give each assumption, open question, alternative with its trade-offs, and doubt its own block.
- Show visual or structural topics: mockups, diagrams (inline SVG or HTML/CSS), tables, timelines, before/after.
- After feedback, put class `changed` on the blocks you changed and remove it from earlier rounds.
- Must read well at 400–700 px wide. Keep `position: fixed` content out of the bottom-right corner (toolbar).

## Style

Plain semantic HTML is already styled, with light and dark themes. Restyle elements only when the content needs it.

- Never set width, margin, padding, font or background on `html` or `body`. Only exception: `body { max-width: none }` for full-width layouts.
- Wrap tables wider than about 600 px in `<div style="overflow-x:auto">`.
- Classes: `callout` + tone (start with a `<strong>` title), `badge` + tone, `card` (+ `recommended` for your pick), `grid` (side-by-side cards that stack when narrow), `lead` (intro), `muted`.
- Tones, only for these meanings: `decide` (the person must decide or answer), `risk` (risk, objection, cost), `agree` (settled), `change` (changed this round), `note` (neutral).
- Your own CSS overrides the base. Use its colour tokens so dark mode works: `--a-bg`, `--a-surface`, `--a-fg`, `--a-muted`, `--a-line`, `--a-accent`, `--a-<tone>-fg|bg|line` (not for `note`). If you must hard-code colours, set text and background together and add `:root { color-scheme: light }`.
