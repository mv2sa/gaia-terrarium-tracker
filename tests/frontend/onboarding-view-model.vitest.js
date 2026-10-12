import { describe, expect, it } from 'vitest';
import { checklistStatusBadge } from '../../public/app/features/onboarding/view-model.js';

describe('onboarding checklist view model', () => {
  it('maps checklist statuses to badges', () => {
    expect(checklistStatusBadge('complete')).toEqual({ className: 'ok', label: 'Complete' });
    expect(checklistStatusBadge('needs_review')).toEqual({ className: 'warning', label: 'Needs review' });
    expect(checklistStatusBadge('needs_ack')).toEqual({ className: 'warning', label: 'Needs acceptance' });
    expect(checklistStatusBadge('unknown')).toEqual({ className: 'info', label: 'Optional' });
  });
});
