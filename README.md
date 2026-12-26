# Align

Cindy plugin for aligning ideas with the AI. The AI writes an HTML page; you comment on it with Cindy's built-in annotation, and the AI changes the page, which reloads by itself, and answers in chat.

Install Align from the Cindy marketplace. To run a development copy instead, clone [this repo](https://github.com/MuenYu/cindy-align), then ask Cindy to run `ghost_forge_install` on the clone. The Cindy marketplace reviews each submitted version and requires an icon (`assets/icon.png`, at most 180 KiB, exported from `assets/icon.svg`).

## How it works

```
Agent ──align_open(name)──▶ main.js ──node.request──▶ node/server.cjs (127.0.0.1:47860)
      ──align_edit(blocks)─▶    │                          │ serves the page folder, injects node/overlay.js,
                                │ cindy.preview(url)       │ replaces blocks, pushes reloads (SSE)
                                ▼                          ▼
                       task sidebar browser ◀──────── page + overlay
                                │ Cindy's annotation
                                ▼
                       comments in the chat input, sent as your message
```

- `LISTING.md`: introduction shown on the plugin's details page in Cindy.
- `ghost.json`: tools `align_open` / `align_edit`, `preview` limited to `127.0.0.1`, resident Node worker.
- `main.js`: sandboxed logic page. Routes tool calls to the worker and opens the sidebar tab.
- `node/server.cjs`: HTTP server. State in `~/.align/state.json`; the port is persisted so tabs left open survive a Cindy restart. Pages created by name are in `~/.align/artifacts/`. (`~/.align/annotations/` holds notes from versions before 0.9 and is no longer read.)
- `node/overlay.js`: injected into the page. Reloads it, marks changed blocks, and makes blocks selectable for Cindy's annotation (below).
- `node/guide.md`: how the AI should write a page. `align_open` is called before the page is written and returns it, once per task, so the AI always has it in time.
- `node/waiting.html`: animated page outline shown in the sidebar until the page file exists.

## Usage

Start with `$align <topic>`, or just ask to align on something. Then turn on annotation in the sidebar browser's toolbar, click what you mean, and type or dictate a comment. Comments collect in the chat input; send them like any message.

A bar left of a block marks what the AI changed last. The AI changes a page block by block: `align_edit` takes the new HTML of each block by `data-aid`, so it never rewrites the whole file.

## Selecting blocks with Cindy's annotation

Cindy selects the innermost HTML element under the pointer and identifies it by `id`. It cannot select anything inside an SVG. So while annotation is on, the overlay covers each SVG element that has a `data-aid` with a transparent HTML element of the same size, text and id, and gives HTML blocks their `data-aid` as `id`. Both are undone when it is turned off.

Cindy has no signal for this mode. The overlay looks for the full-screen `<div>` Cindy adds under `<html>` (`apps/desktop/src/preload/browserCommentPreload.ts`, checked in 0.1.206). If a Cindy update changes that, comments still work, but a drawing can only be selected as a whole: update `isCindyLayer`.

## License

[MIT](LICENSE)
