function checklistStatusBadge(status) {
  if (status === 'unavailable') return { className: 'info', label: 'Check unavailable' };
  if (status === 'in_progress') return { className: 'info', label: 'Incomplete' };
  if (status === 'complete') return { className: 'ok', label: 'Complete' };
  if (status === 'needs_review') return { className: 'warning', label: 'Needs review' };
  if (status === 'needs_ack') return { className: 'warning', label: 'Needs acceptance' };
  return { className: 'info', label: 'Optional' };
}

export { checklistStatusBadge };
