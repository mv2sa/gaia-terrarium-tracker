import { describe, expect, test } from 'vitest';
import { keeperError } from '../../public/app/features/keeper-ai/presentation.js';
import { keeperCareErrorCopy } from '../../public/app/features/residents/keeper-care-errors.js';

describe('migration hold copy', () => {
  test.each([keeperError, keeperCareErrorCopy])('explains the hold without suggesting credential or usage reset', render => {
    const text = render({ code: 'STATE_MIGRATION_PENDING', status: 503 });
    expect(text).toContain('Owner-reviewed state migration');
    expect(text).toContain('Do not remove saved keys or reset usage');
    expect(text).toContain('Manual care remains available');
    expect(text).not.toContain('Try again');
  });
  test.each([keeperError, keeperCareErrorCopy])('offline maintenance explains the pause without suggesting a reset', render => {
    const text = render({ code: 'STATE_OFFLINE_LOCKED', status: 503 });
    expect(text).toContain('paused for offline maintenance');
    expect(text).toContain('Do not reset keys or usage');
    expect(text).toContain('Manual care remains available');
  });
});
