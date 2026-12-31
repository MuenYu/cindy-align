// Align logic page: bridges Agent tool calls and the Node worker.

function nodeRequest(method, params) {
  return cindy.node.request({ method, params, timeoutMs: 30000 });
}

const escapeHtml = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// The card in the chat is how the page is opened on the phone, which has no sidebar. The phone draws
// its own native button from it, and also offers it as a shortcut in the task's header.
function sendCard(callId, page) {
  const parts = page.file.split(/[\\/]/);
  const name = escapeHtml((parts.at(-1) === 'index.html' ? parts.at(-2) : parts.at(-1)).slice(0, 80));
  // Cindy removes `class` from cards, so all styles are inline; only :hover needs a <style>.
  cindy.send({
    type: 'card-update',
    callId,
    v: 2,
    height: 50,
    html: `<style>button { background: transparent; } button:hover { background: var(--surface-hover, rgba(128, 128, 128, .15)); }</style>
<div style="display:flex;align-items:center;gap:10px;box-sizing:border-box;padding:8px 8px 8px 14px;border:1px solid var(--border-default, #e4e4e0);border-radius:12px;background:var(--surface-elevated, #fff);color:var(--text-primary, #1a1a1a);font-size:13px;line-height:20px">
<span data-ghost-icon="file-text" style="flex:none;width:16px;height:16px;color:var(--text-secondary, #6b6b66)"></span>
<div style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500">${name}</div>
<button data-ghost-action="open:${page.id}" data-ghost-primary data-ghost-task-shortcut="panel" data-ghost-task-shortcut-title="${name}" style="flex:none;height:32px;padding:0 14px;border:1px solid var(--border-default, #e4e4e0);border-radius:9999px;color:inherit;font:inherit;font-weight:500;cursor:pointer">Open page</button>
</div>`,
  });
}

// The page opens where the button was clicked: on the phone, or in this computer's sidebar.
async function handleCardAction(msg) {
  const ack = (status, note) => msg.clickId && cindy.send({ type: 'card-action-ack', clickId: msg.clickId, status, ...(note ? { note } : {}) });
  const id = /^open:([0-9a-f]{24})$/.exec(msg.actionId)?.[1];
  // The port may have changed since the card was made, so the card holds the id, not the URL.
  const found = await nodeRequest('url', { id });
  if (!found.ok) return ack('rejected', found.message ?? 'Could not open the page.');
  const shown = await cindy.preview({
    url: found.result.url,
    ...(msg.mobilePageId ? { mobilePageId: msg.mobilePageId } : { sessionId: msg.sessionId, reuseExisting: true }),
  });
  return shown?.ok ? ack('done') : ack('rejected', shown?.message ?? 'Could not open the page.');
}

async function handleTool(msg) {
  const { session_context: ctx, ...args } = msg.args ?? {};
  const reply = data => cindy.send({ type: 'tool-result', callId: msg.callId, ...data });
  const fail = (errorCode, message) => reply({ ok: false, errorCode, message });

  if (!ctx?.session_id) return fail('NO_SESSION', 'Align must be called from a task.');

  if (msg.tool === 'align_open') {
    if (!ctx.workdir_is_local) {
      return fail('LOCAL_TASK_REQUIRED', 'Align serves files from this computer; this task runs on a remote workspace.');
    }
    const opened = await nodeRequest('open', { path: args.path, session: ctx.session_id });
    if (!opened.ok) return fail('OPEN_FAILED', opened.message ?? 'Could not open the page.');
    const page = opened.result;
    sendCard(msg.callId, page);
    const shown = await cindy.preview({ url: page.url, sessionId: ctx.session_id, reuseExisting: true });
    return reply({
      ok: true,
      result: {
        ...page,
        shown: shown?.ok === true,
        ...(shown?.ok ? {} : {
          note: `The sidebar did not open (${shown?.errorCode ?? 'unknown'}: ${shown?.message ?? ''}). ` +
            'Give the person the url, or call align_open again a few seconds later.',
        }),
      },
    });
  }

  if (msg.tool === 'align_edit') {
    const edited = await nodeRequest('edit', { artifact: args.artifact, blocks: args.blocks, session: ctx.session_id });
    if (!edited.ok) return fail('EDIT_FAILED', edited.message ?? 'Align could not change the page.');
    return reply({ ok: true, result: edited.result });
  }

  return fail('UNKNOWN_TOOL', `Unknown tool ${msg.tool}.`);
}

cindy.onHostMessage(async msg => {
  if (msg.type === 'tool-call') {
    await handleTool(msg).catch(error =>
      cindy.send({ type: 'tool-result', callId: msg.callId, ok: false, errorCode: 'ALIGN_ERROR', message: error?.message ?? String(error) }));
  } else if (msg.type === 'event' && msg.name === 'card-action') {
    await handleCardAction(msg);
  }
});
