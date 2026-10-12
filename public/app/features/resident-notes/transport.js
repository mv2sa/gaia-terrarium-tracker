export function createNotesRequest(ctx, view, current, invalidate) {
  return async (path, options = {}) => {
    const controller = new AbortController(); view.controllers.add(controller);
    let timer, abort;
    try {
      return await Promise.race([
        (async () => {
          const response = await ctx.deps.fetch(path, { ...options, signal: controller.signal });
          if (!current()) throw new Error('Request context changed.');
          if ([401, 403].includes(response.status)) { invalidate(); throw new Error('Access is no longer available.'); }
          const data = await response.json();
          if (!current()) throw new Error('Request context changed.');
          if (!response.ok) throw Object.assign(new Error(data.error || 'Notes are unavailable.'), { status: response.status, code: data.code });
          return data;
        })(),
        new Promise((_, reject) => { abort = () => reject(new Error('Request context changed.')); controller.signal.addEventListener('abort', abort, { once: true }); }),
        new Promise((_, reject) => { timer = setTimeout(() => { reject(new Error('The request timed out. Please retry.')); controller.abort(); }, 30000); })
      ]);
    } finally { clearTimeout(timer); controller.signal.removeEventListener('abort', abort); view.controllers.delete(controller); }
  };
}
