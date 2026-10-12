// The text editor owns strings only. Stored structured records are never converted to text.
const snapshots = new WeakMap();
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const retainedValue = value => value !== undefined && typeof value !== 'string';

function describeValue(value) {
  const node = document.createElement(Array.isArray(value) ? 'ol' : isObject(value) ? 'dl' : 'span');
  if (Array.isArray(value)) {
    value.forEach(item => { const row = document.createElement('li'); row.append(describeValue(item)); node.append(row); });
    if (!value.length) node.textContent = 'Empty list';
  } else if (isObject(value)) {
    Object.entries(value).forEach(([key, item]) => {
      const term = document.createElement('dt');
      term.textContent = key;
      const detail = document.createElement('dd');
      detail.append(describeValue(item));
      node.append(term, detail);
    });
    if (!Object.keys(value).length) node.textContent = 'Empty record';
  } else node.textContent = value === null ? 'Null' : String(value);
  return node;
}

export function populateInventoryField(id, value, list = false) {
  const field = document.getElementById(id);
  if (!field) return;
  const retained = list && Array.isArray(value) ? value.filter(retainedValue) : retainedValue(value) ? [value] : [];
  const locked = retained.length > 0 && !(list && Array.isArray(value));
  field.readOnly = locked;
  field.value = list ? (Array.isArray(value) ? value.filter(item => typeof item === 'string').join('\n') : '') : typeof value === 'string' ? value : '';
  const previous = snapshots.get(field);
  if (previous) field.placeholder = previous.placeholder;
  snapshots.set(field, { value: field.value, placeholder: field.placeholder });
  if (locked) field.placeholder = 'Structured value retained below';
  const noticeId = `${id}-retained`;
  document.getElementById(noticeId)?.remove();
  const descriptions = (field.getAttribute('aria-describedby') || '').split(/\s+/).filter(token => token && token !== noticeId);
  if (retained.length) {
    const notice = document.createElement('div');
    notice.id = noticeId;
    notice.className = 'inventory-retained-records';
    const heading = document.createElement('strong');
    heading.textContent = 'Retained records · read only';
    const help = document.createElement('p');
    help.textContent = locked ? 'This structured value stays unchanged when you save.' : 'Edit plain-text entries above. These records stay unchanged when you save.';
    notice.append(heading, help);
    retained.forEach(item => notice.append(describeValue(item)));
    field.after(notice);
    descriptions.push(noticeId);
  }
  if (descriptions.length) field.setAttribute('aria-describedby', descriptions.join(' '));
  else field.removeAttribute('aria-describedby');
}

// Existing string slots consume edited lines in order; structured entries keep their relative
// source order. Deleted string slots disappear; extra lines append after all original entries.
function mergeTextEntries(previous, incoming) {
  if (!Array.isArray(previous)) return retainedValue(previous) ? previous : incoming;
  let index = 0;
  const merged = [];
  for (const item of previous) {
    if (typeof item !== 'string') merged.push(item);
    else if (index < incoming.length) merged.push(incoming[index++]);
  }
  return [...merged, ...incoming.slice(index)];
}

export function inventoryDraft(previous, fields, parse) {
  if (previous !== undefined && !isObject(previous)) return previous;
  const draft = { ...previous };
  for (const [key, id] of Object.entries(fields)) {
    const field = document.getElementById(id);
    if (!field || snapshots.get(field)?.value === field.value) continue;
    const incoming = parse(id);
    draft[key] = Array.isArray(incoming) ? mergeTextEntries(previous?.[key], incoming)
      : retainedValue(previous?.[key]) ? previous[key] : incoming;
  }
  return draft;
}
