function escapeHtml(str) {
  if (typeof str !== 'string') return '';
  return str.replace(/[&<>'"]/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    "'": '&#39;',
    '"': '&quot;'
  }[ch]));
}

function escapeAttr(value) {
  return escapeHtml(String(value ?? '')).replace(/`/g, '&#96;');
}

function jsArg(value) {
  return escapeAttr(JSON.stringify(String(value ?? '')));
}

function escapeListItems(items) {
  return (Array.isArray(items) ? items : [])
    .map(item => `<li>${escapeHtml(String(item ?? ''))}</li>`)
    .join('');
}

function escapeWithLineBreaks(value) {
  return escapeHtml(String(value ?? '')).replace(/\n/g, '<br>');
}

export {
  escapeHtml,
  escapeAttr,
  jsArg,
  escapeListItems,
  escapeWithLineBreaks
};
