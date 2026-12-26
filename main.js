// Align logic page: bridges Agent tool calls and the Node worker.

function nodeRequest(method, params) {
  return cindy.node.request({ method, params, timeoutMs: 30000 });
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
  }
});
