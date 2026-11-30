import { renderEmptyState, renderErrorState } from '../../../components.js';
import { formatWeightDate, validDate } from '../weights/values.js';
import { currentNoteFilter } from './values.js';

function notesContentMarkup() {
  return `
      <button type="button" class="btn primary notes-add-action" id="notes-add" data-notes-add aria-controls="notes-editor">Add note</button>
      <div id="notes-compose-slot"><form id="notes-editor" class="notes-editor" novalidate hidden>
         <h3 id="notes-editor-title" tabindex="-1">Add note</h3><p id="notes-editor-context" class="section-desc" hidden></p>
        <fieldset id="notes-fields"><legend class="visually-hidden">Note entry</legend>
          <div class="form-group" id="notes-date-group"><label for="notes-date">Note date</label><input id="notes-date" type="date" class="custom-date-input" required aria-describedby="notes-timezone"><span id="notes-timezone" class="evidence-meta"></span></div>
           <div class="form-group" id="notes-text-group"><label for="notes-text">Note</label><textarea id="notes-text" rows="5" required data-preserve-whitespace="true" aria-describedby="notes-characters"></textarea><span id="notes-characters" class="evidence-meta"></span></div>
        </fieldset>
         <div class="notes-editor-actions"><button type="submit" class="btn primary" id="notes-save">Save note</button><button type="button" class="btn secondary" data-notes-cancel>Cancel</button></div>
       </form><p id="notes-save-status" role="status" aria-live="polite" hidden></p></div>
      <h3 id="notes-history-title" tabindex="-1">Recorded notes</h3>
      <div id="notes-filters" class="notes-filters" role="group" aria-labelledby="notes-history-title" hidden>
        <div class="form-field"><label class="form-label" for="notes-search">Find in current notes</label><input id="notes-search" class="form-control" type="search" autocomplete="off" data-dirty-ignore="true"></div>
        <div class="form-field"><label class="form-label" for="notes-filter-date">On date</label><input id="notes-filter-date" class="form-control" type="date" autocomplete="off" data-dirty-ignore="true"></div>
        <button type="button" class="btn tertiary" data-notes-clear-filters>Clear filters</button>
      </div>
      <p id="notes-load-status" role="status" aria-live="polite" hidden></p><button type="button" class="btn secondary" data-notes-reload hidden>Retry loading</button>
      <p id="notes-skipped" class="section-desc" hidden>Some note records could not be read.</p>
      <div id="notes-list" aria-labelledby="notes-history-title">
        <p id="notes-filter-status" class="notes-filter-status section-desc" role="status" aria-live="polite" aria-atomic="true"></p>
        <div id="notes-records"></div>
      </div>`;
}

export function notesDialogMarkup(redacted = false) {
  return `<div class="weight-dialog-card notes-dialog-card glass-card" role="dialog" aria-modal="true" aria-labelledby="notes-title">
    <header class="weight-dialog-header"><div><p class="evidence-eyebrow">Resident record</p><h2 id="notes-title" tabindex="-1">${redacted ? 'Notes unavailable' : 'Notes'}</h2></div><button type="button" class="btn-close" data-notes-close aria-label="Close notes">×</button></header>
    <div class="weight-dialog-body notes-dialog-body">${redacted ? '<p role="alert">Access or context changed. Previous resident details have been cleared. Close this dialog and open an authorized resident’s notes.</p>' : notesContentMarkup()}
    </div><footer class="weight-dialog-footer"><span id="notes-draft-status" class="evidence-meta" hidden></span><button type="button" class="btn secondary" data-notes-close>Close</button></footer>
  </div>`;
}

function text(doc, tag, value, className) {
  const node = doc.createElement(tag); node.textContent = value;
  if (className) node.className = className;
  return node;
}

export function renderNotesList(doc, view, formatTime) {
  const root = doc.getElementById('notes-records'), readable = [];
  if (!view.items.length && !view.unavailable.length) {
    root.innerHTML = view.skipped ? '' : renderEmptyState({ icon: '📝', title: 'No notes for this resident yet.', message: 'Choose Add note to record a note for this resident.' });
    return { readable, empty: root.firstElementChild };
  }
  const list = doc.createElement('ol'); list.className = 'notes-list';
  const entries = [...view.items, ...view.unavailable.map(item => ({ ...item, unreadable: true }))]
    .sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(b.created_at || '').localeCompare(String(a.created_at || '')));
  for (const item of entries) {
    const card = doc.createElement('li'); card.className = 'notes-record'; card.dataset.notesId = item.note_id;
    const header = doc.createElement('div'); header.className = 'notes-record-header';
    header.append(text(doc, 'h4', validDate(item.date) ? formatWeightDate(item.date) : 'Date unavailable'));
    card.append(header);
    if (item.unreadable) card.append(text(doc, 'p', "This note's history could not be read.", 'section-desc'));
    else {
      if (item.revisions.length > 1) header.append(text(doc, 'span', 'Edited', 'notes-edited evidence-meta'));
      if (item.source) card.append(text(doc, 'p', `Linked from the general note for ${formatWeightDate(item.source.date)}`, 'evidence-meta'));
      card.append(text(doc, 'p', item.note, 'notes-text'));
      card.append(text(doc, 'p', `Entered ${formatTime(item.updated_at, view.timezone)} · ${item.actor.label}`, 'evidence-meta'));
      if (item.revisions.length > 1) {
        const details = doc.createElement('details'); details.className = 'notes-versions';
        details.append(text(doc, 'summary', 'Earlier versions'));
        const versions = doc.createElement('ol'); versions.className = 'notes-revisions';
        for (const revision of item.revisions) {
          const entry = doc.createElement('li'); entry.className = 'notes-revision';
          entry.append(text(doc, 'strong', revision.revision_id === item.revision_id ? 'Current version' : 'Earlier version'));
          entry.append(text(doc, 'p', revision.note, 'notes-text'));
          entry.append(text(doc, 'p', `Entered ${formatTime(revision.entered_at, view.timezone)} · ${revision.actor.label}`, 'evidence-meta'));
          versions.append(entry);
        }
        details.append(versions); card.append(details);
      }
      const button = text(doc, 'button', 'Edit note', 'btn secondary'); button.type = 'button'; button.dataset.notesEdit = item.note_id;
      button.setAttribute('aria-label', `Edit note for ${formatWeightDate(item.date)}`); card.append(button);
      readable.push([item, card]);
    }
    list.append(card);
  }
  root.replaceChildren(list);
  return { readable, empty: null };
}

export function renderNotesFilterResults({ readable, empty }, { text, date, incomplete }) {
  const matches = currentNoteFilter(text, date);
  let count = 0;
  for (const [item, card] of readable) {
    const hide = !!matches && !matches(item);
    if (card.hidden !== hide) card.hidden = hide;
    if (!hide) count++;
  }
  if (empty) empty.hidden = !!matches;
  if (!matches) return '';
  const result = count ? `${count} matching ${count === 1 ? 'note' : 'notes'}`
    : incomplete ? 'No matches in readable notes' : 'No matching notes';
  return incomplete ? `${result}. Results are incomplete.` : result;
}

export function renderNotesError(doc) {
  doc.getElementById('notes-records').innerHTML = renderErrorState({ title: 'Notes unavailable', message: 'Retry loading to try again.' });
}
