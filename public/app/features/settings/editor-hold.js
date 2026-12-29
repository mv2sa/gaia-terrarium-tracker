// Restore, baseline writes and Markdown-only views can overlap. Preserve a
// pre-existing lock and make each release specific to its acquisition.
const holds = new WeakMap();

export function holdEditor(editor) {
  const lock = holds.get(editor) || {
    count: 0, inert: editor.inert, attribute: editor.hasAttribute('inert')
  };
  holds.set(editor, lock);
  lock.count++;
  editor.inert = true;
  editor.setAttribute('inert', '');
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--lock.count) return;
    holds.delete(editor);
    editor.inert = lock.inert;
    editor.toggleAttribute('inert', lock.attribute);
  };
}
