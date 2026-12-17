---
name: align
description: Align with the person by generating a page they can annotate. Use when the person asks to align, review, or discuss an idea, plan, proposal, spec, architecture, design direction, UI mockup, or set of options visually, or types `/align <topic>`. You write one HTML page in whatever form best exposes the idea; they select elements or text on it and comment; comments come back to this task; you revise and reply until aligned.
---

# Align

The page exists for one purpose: make your understanding inspectable so the person can point at the exact part that is wrong, unclear or missing. Content, structure and style are entirely your call; choose whatever makes the idea and its open decisions easiest to see and to point at.

## Loop

1. **Write the page** as a local HTML file with your normal file tools.
   - Location: `~/.align/artifacts/<short-slug>/index.html` unless the person names a place. Keep assets (images, extra CSS/JS) in the same folder; reference them relatively.
   - One self-contained page is usually best. Remote CDN scripts and fonts work if you need them.
2. **Open it**: call the Align tool `align_open` with the absolute path (directly if it is in your tool list, otherwise `ghost_call` with `ghost_id: "align"`). It shows the page in this task's sidebar. Check `shown` in the result: if it is false the sidebar did not open, so give the person the `url` (or retry after a few seconds) instead of saying it is open. Tell the person in one line what to look at, then end your turn. Do not poll or wait.
3. **Annotations arrive** as a user message starting with `[Align]`. Each line has an annotation id (`n3`), where it points (`data-aid`, CSS path, element text, selected text) and the comment. An annotation can cover several elements the person boxed together; they are listed under it and the comment applies to all of them as a group (it may be about how they relate). Reply once, to the annotation id.
4. **Act on them**: edit the same file (the page reloads by itself; do not call `align_open` again unless the person closed the tab). Then call `align_annotations` with `action: "reply"` and one reply per annotation id: one or two lines saying what changed, or the question you need answered. Use `resolve: true` only when the point is settled; leave it open when you asked something back.
5. Repeat until the person is satisfied. Then summarise the agreed result in chat if it feeds further work.

## Writing a page that is easy to align on

- **Put `data-aid` on every block a person might want to comment on** (sections, cards, list items, table rows, diagram nodes, options). Use short stable semantic ids such as `data-aid="auth-flow"` or `data-aid="option-b"`, and keep them unchanged across revisions so earlier annotations stay pinned to the right place. Give new blocks new ids; do not reuse an id for different content.
- **Surface what needs a decision**: assumptions, open questions, alternatives with trade-offs, and what you are unsure about. Make each one its own annotatable block rather than burying it in a paragraph.
- **Show, do not just tell** when the topic is visual or structural: mockups, diagrams (inline SVG or HTML/CSS), tables, timelines, before/after.
- **Make revisions visible**: after a round of feedback, put `changed` on the blocks you changed (and drop it from blocks changed in earlier rounds) so the person can verify quickly.
- Keep it readable in a narrow sidebar (around 400–700 px wide). Avoid `position: fixed` content in the bottom-right corner; the Align toolbar sits there.

## Base style (already on every page)

Align injects a base stylesheet, so plain semantic HTML (`h1`–`h4`, `p`, lists, `table`, `code`, `pre`, `blockquote`, `figure`, `details`) is already well set: 16px text, 1.75 line height, a centred column of at most 48rem that scales its padding with the window, and light/dark colours that follow the system theme. Never set layout or typography on `html` or `body` (width, margin, padding, font, font size, background): the base style owns the page frame, and any rule you put there breaks it. The one exception is `body { max-width: none }` for a full-width layout such as a mockup. Do not restyle the other elements unless the content needs it. Wrap a table that may be wider than about 600 px (many columns, long identifiers) in `<div style="overflow-x:auto">` so it scrolls instead of widening the page. The goal is that the same meaning always looks the same across pages, so the person learns the visual language once.

Optional classes, use them whenever their meaning fits:

| Class | Use for |
|---|---|
| `callout` + a tone | A highlighted block; start it with `<strong>` as its title |
| `badge` + a tone | A short inline label |
| `card` (+ `recommended`) | A bounded unit such as an option; `recommended` marks the one you recommend |
| `grid` | Side-by-side cards that stack in a narrow sidebar |
| `changed` | A block you changed in the latest round (blue bar on its left) |
| `lead`, `muted` | Intro paragraph; secondary text |

Tones, with fixed meanings: `decide` (amber: the person must decide or answer), `risk` (red: risk, objection, cost), `agree` (green: settled, agreed), `change` (blue: changed this round), `note` (neutral). Never use a tone colour for decoration.

Write your own CSS freely for anything else (diagrams, mockups, timelines, custom layouts); it always overrides the base style. In your CSS use the colour tokens instead of hard-coded colours so dark mode keeps working: `--a-bg`, `--a-surface`, `--a-fg`, `--a-muted`, `--a-line`, `--a-accent`, and `--a-<tone>-fg|bg|line` for `decide`, `risk`, `agree` and `change` (`note` uses the neutral tokens). If you must hard-code colours, set both text and background together and add `:root { color-scheme: light }` so the page does not mix with dark-mode tokens.

## Reading annotations later

`align_annotations` with `action: "read"` and the artifact id (or the page path) lists open threads; `all: true` includes resolved ones. It shows only what the person has sent, never their unsent drafts, and works only from the task the page is open in. Use it when resuming work after a break or when the message was truncated.
