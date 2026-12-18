// Align logic page: bridges Agent tool calls and the Node worker, and delivers the
// person's annotations back to the task that opened the page.

function nodeRequest(method, params, options = {}) {
  return cindy.node.request({ method, params, timeoutMs: 30000, ...options });
}

// Deliver one batch to the task that owns the page, then report the outcome to the worker.
// If reporting fails the batch stays pending and is resent later with the same requestKey.
async function deliver({ requestKey, session, text }) {
  const outcome = await sendToTask(session, requestKey, text);
  await nodeRequest('delivered', { requestKey, ...outcome }).catch(() => {});
}

async function sendToTask(session, requestKey, text) {
  const target = await cindy.targets.resolve({ session }).catch(error => ({ error }));
  if (target?.error) return { ok: false, errorCode: 'SEND_FAILED', message: target.error.message ?? String(target.error) };
  if (target?.kind !== 'task' && target?.kind !== 'bot') {
    return { ok: false, errorCode: 'TARGET_UNAVAILABLE', message: 'The task that opened this page is no longer available. Ask the AI to open it again in a new task.' };
  }
  try {
    const sent = await cindy.targets.send({ target: { kind: target.kind, id: target.id }, requestKey, text, delivery: 'queue' });
    if (sent?.accepted === true) return { ok: true };
    return { ok: false, errorCode: sent?.errorCode ?? 'SEND_FAILED', message: sent?.message ?? 'Delivery failed.' };
  } catch (error) {
    // The send may have reached Cindy before failing: never treat it as safe to resend.
    return { ok: false, errorCode: 'DELIVERY_UNCERTAIN', message: error?.message ?? String(error) };
  }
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

  if (msg.tool === 'align_annotations') {
    const method = args.action === 'reply' ? 'annotations/reply' : args.action === 'read' ? 'annotations/read' : null;
    if (!method) return fail('INVALID_ARGS', 'action must be read or reply.');
    const result = await nodeRequest(method, {
      artifact: args.artifact, all: args.all, replies: args.replies, blocks: args.blocks, session: ctx.session_id,
    });
    if (!result.ok) return fail('ANNOTATIONS_FAILED', result.message ?? 'Align could not complete the request.');
    return reply({ ok: true, result: result.result });
  }

  return fail('UNKNOWN_TOOL', `Unknown tool ${msg.tool}.`);
}

cindy.onHostMessage(async msg => {
  if (msg.type === 'event' && msg.name === 'node-notification' && msg.method === 'align/send') {
    await deliver(msg.params ?? {});
    return;
  }
  if (msg.type === 'tool-call') {
    await handleTool(msg).catch(error =>
      cindy.send({ type: 'tool-result', callId: msg.callId, ok: false, errorCode: 'ALIGN_ERROR', message: error?.message ?? String(error) }));
  }
});
