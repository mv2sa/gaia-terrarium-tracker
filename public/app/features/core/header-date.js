import { resolveSelectedDate } from './tab-url-state.js';

export function retainHeaderDate(ctx) {
  const selected = ctx?.state?.selectedDate;
  const date = resolveSelectedDate(selected, null) || new Date().toLocaleDateString('en-CA');
  ctx?.actions?.showToast?.(`Invalid date. Keeping ${date}.`, 'error');
  return date;
}

// Normalize only the date before evaluating Back/Forward draft guards. The
// explicit enclosure and any other deep-link parameters keep their meaning.
export function readHeaderDate(ctx) {
  const url = new URL(window.location.href);
  const requested = url.searchParams.get('date');
  if (requested === null) return new Date().toLocaleDateString('en-CA');
  if (resolveSelectedDate(requested, null)) return requested;
  const date = retainHeaderDate(ctx);
  url.searchParams.set('date', date);
  history.replaceState({ ...history.state, date }, '', url);
  return date;
}
