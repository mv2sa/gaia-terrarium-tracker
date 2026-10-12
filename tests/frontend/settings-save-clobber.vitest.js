import { afterEach, describe, expect, it } from 'vitest';
import { readControlValue } from '../../public/app/features/settings/system.js';

// Regression guard: a missing settings control must never silently clobber a saved value on submit.
// Before this, `document.getElementById('upload-instructions')?.value || ''` would erase saved upload
// instructions (and temperature-unit/sighting-profile would reset to defaults) if the control was
// absent at save time.
describe('readControlValue (settings save-clobber guard)', () => {
  afterEach(() => { document.body.innerHTML = ''; });

  it('returns the control value when present, honouring a legitimately empty value', () => {
    document.body.innerHTML = '<input id="x" value="camera">';
    expect(readControlValue('x', 'PRESERVED')).toBe('camera');
    document.body.innerHTML = '<textarea id="x"></textarea>'; // present but intentionally cleared
    expect(readControlValue('x', 'PRESERVED')).toBe('');
  });

  it('returns the fallback (preserving the current config) when the control is absent', () => {
    document.body.innerHTML = ''; // render gap / removed control
    expect(readControlValue('x', 'existing instructions')).toBe('existing instructions');
    expect(readControlValue('x', '')).toBe('');
    expect(readControlValue('x', undefined)).toBeUndefined();
  });
});
