# Align

Personal Cindy plugin for aligning ideas with the AI. The AI writes an HTML page; you select blocks (one or several at once) or text on it, write annotations, and send them back to the task. The AI edits the page (it reloads by itself) and replies under each annotation.

Not published. Synced between machines by this dotfiles repo; install it on each machine from the deployed copy at `~/.config/cindy/plugins/align` by asking Cindy to run `ghost_forge_install` on that folder.

## How it works

```
Agent ──align_open(name)──▶ main.js ──node.request──▶ node/server.cjs (127.0.0.1:47860)
                              │                          │ serves the page folder, injects node/overlay.js,
                              │ cindy.preview(url)       │ stores annotations, pushes SSE reload/state
                              ▼                          ▼
                     task sidebar browser ◀──────── page + overlay
                              │ "Send to AI"
                              ▼
   server ──notification align/send──▶ main.js ──cindy.targets.send──▶ same task (queued user message)
```

- `ghost.json`: tools `align_open` / `align_annotations`, `preview` limited to `127.0.0.1`, `agent.tasks` + `agent.targets` for delivering annotations, resident Node worker.
- `main.js`: sandboxed logic page. Routes tool calls to the worker, opens the sidebar tab, and delivers annotation batches to the task with an idempotent `requestKey`.
- `node/server.cjs`: HTTP server and annotation store. State in `~/.align/` (`state.json`, `annotations/<id>.json`). The port is persisted so tabs left open survive a Cindy restart.
- `node/overlay.js`: UI injected into the page inside a shadow root. `A` toggles block picking (click for one, drag a box for several), selecting text offers a quote annotation, `⌘↵` saves a draft, `⌘⇧↵` sends all drafts.
- `node/guide.md`: how the AI should write a page. `align_open` is called before the page is written and returns it, so the AI always has it in time; there is no skill to skip. It is returned once per task: reopening a page in the same task does not repeat it.
- `node/waiting.html`: shown in the sidebar until the page file exists.

Start with `$align <topic>`, or just ask to align on something.

## Usage in the page

- **✎ Annotate** (or `A`): hover highlights a block (an element with a `data-aid`); click it to write a note. `Esc` cancels.
- **Drag a box** in the same mode to put one note on several blocks (up to 50). It takes the blocks inside it, plus the innermost ones it covers in part; anything it only grazes is ignored. Scrolling while dragging extends the box; `Esc` discards it.
- **Select text**: an "Annotate selection" button appears; the note keeps the quote. This also works where the AI gave no `data-aid`.
- **💬**: list of threads, replies, resolve/reopen, page-level notes.
- **Send to AI**: sends all drafts as one message. Notes stay drafts until you send.
- A bar left of a block marks what the AI changed since you last sent notes. The AI changes a page block by block: `align_annotations` reply takes the new HTML of each block by `data-aid`, so it never rewrites the whole file.
- If the AI changes the file while you are typing, the reload waits and the toolbar shows "Page updated · Reload". Unsaved text, including an open note, survives the reload.
