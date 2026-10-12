function defaultRoot() {
  return typeof window !== 'undefined' ? window : globalThis;
}

function createActionRouter(rootEl = defaultRoot().document) {
  if (!rootEl) return null;
  const handlers = new Map();
  const listener = event => {
    const target = event.target?.closest?.('[data-action]');
    if (!target || !rootEl.contains(target)) return;
    const handler = handlers.get(target.dataset.action);
    if (!handler) return;
    handler(event, target);
  };
  rootEl.addEventListener('click', listener);
  return {
    register(action, handler) {
      if (!action || typeof handler !== 'function') return this;
      handlers.set(action, handler);
      return this;
    },
    unregister(action) {
      handlers.delete(action);
      return this;
    },
    destroy() {
      rootEl.removeEventListener('click', listener);
      handlers.clear();
    }
  };
}

function installCompatibilityAction(windowObj, name, handler) {
  const previous = windowObj[name];
  windowObj[name] = handler;
  return () => {
    if (previous === undefined) {
      delete windowObj[name];
    } else {
      windowObj[name] = previous;
    }
  };
}

const TerrariumEvents = { createActionRouter, installCompatibilityAction };

export { createActionRouter, installCompatibilityAction, TerrariumEvents };
export default TerrariumEvents;
