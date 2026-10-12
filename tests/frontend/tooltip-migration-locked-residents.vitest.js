// Focused coverage for the issue #589 migration of the locked resident topology controls.
//
// The disabled primary-resident radio and disabled remove button must explain themselves through
// the persistent `#resident-roster-topology-note` copy (`aria-describedby`), never through a native
// `title` or a hover-only tooltip: disabled native controls emit no focus or pointer events, so a
// tooltip anchored to the control itself would be unreachable by keyboard and touch.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { init as initRoster, renderResidentRoster } from '../../public/app/features/residents/roster.js';

const EPOCH = 'a'.repeat(64);

function fixtureHtml() {
  document.body.innerHTML = `
    <form id="baseline-form">
      <button type="button" id="btn-start-succession" hidden>Start Succession</button>
      <button type="button" id="btn-add-resident">Add Resident</button>
      <div class="settings-capability-empty" id="resident-roster-topology-note"></div>
      <div id="resident-roster"></div>
      <p id="resident-roster-status"></p>
      <div class="resident-roster-archived-section" id="resident-roster-archived-section" hidden>
        <div id="resident-roster-archived"></div>
      </div>
    </form>`;
}

function escape(value) {
  return String(value == null ? '' : value).replace(/[&<>'"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[ch]));
}

describe('locked resident topology controls tooltip migration (#589)', () => {
  beforeEach(() => {
    fixtureHtml();
    initRoster({
      deps: {
        escapeHtml: escape,
        escapeAttr: escape,
        renderEmptyState: vi.fn(() => ''),
        updateCareSheetLabels: vi.fn()
      },
      actions: {}
    });
  });

  it('drops the native titles and keeps the persistent aria-describedby explanation', () => {
    renderResidentRoster({
      primary_resident_id: 'gaia',
      residents: [{ id: 'gaia', name: 'Gaia', species: 'Abronia graminea', active: true }]
    });

    const primary = document.querySelector('.resident-primary');
    const remove = document.querySelector('.resident-remove');
    expect(primary.disabled).toBe(true);
    expect(remove.disabled).toBe(true);

    // No native browser tooltip survives on either locked control.
    expect(primary.hasAttribute('title')).toBe(false);
    expect(remove.hasAttribute('title')).toBe(false);
    expect(document.querySelectorAll('[title]')).toHaveLength(0);

    // Essential capability context stays in the always-visible persistent note.
    expect(primary.getAttribute('aria-describedby')).toBe('resident-roster-topology-note');
    expect(remove.getAttribute('aria-describedby')).toBe('resident-roster-topology-note');
    expect(document.getElementById('resident-roster-topology-note').hidden).toBe(false);

    // A tooltip is deliberately NOT attached to the disabled controls themselves.
    expect(document.querySelectorAll('[data-tooltip]')).toHaveLength(0);
  });

  it('renders no native titles or tooltips on the lifecycle-ready header controls either', () => {
    renderResidentRoster({
      context_epoch: EPOCH,
      primary_resident_id: 'gaia',
      residents: [{ id: 'gaia', name: 'Gaia', species: 'Abronia graminea', active: true }]
    });

    expect(document.querySelectorAll('[title]')).toHaveLength(0);
    expect(document.querySelectorAll('[data-tooltip]')).toHaveLength(0);
    expect(document.querySelector('.resident-archive').disabled).toBe(false);
  });
});
