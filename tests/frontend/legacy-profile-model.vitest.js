import { describe, expect, it } from 'vitest';
import {
  LEGACY_PROFILE_LIMITS,
  LEGACY_PROFILE_MEDIA_SLOTS,
  buildLegacyProfilePutBody,
  buildProtectedExportRequestBody,
  emptyLegacyProfileDraft,
  generateHighlightId,
  highlightTextMessage,
  legacyProfileDraftsEqual,
  legacyProfileMediaSlotLabel,
  lifecycleDateDisplay,
  normalizeLegacyProfileForClient,
  normalizeMediaCatalogueForClient,
  selectedMediaIds,
  storyMessage
} from '../../public/app/features/residents/legacy-profile-model.js';

describe('legacy-profile-model (Evergreen EV-02 pure helpers)', () => {
  it('exposes the exact four identity-reference slots', () => {
    expect(LEGACY_PROFILE_MEDIA_SLOTS).toEqual(['profile', 'head', 'body', 'side']);
  });

  it('labels every known slot and falls back for an unknown one', () => {
    expect(legacyProfileMediaSlotLabel('profile')).toBe('Profile');
    expect(legacyProfileMediaSlotLabel('head')).toBe('Head');
    expect(legacyProfileMediaSlotLabel('body')).toBe('Body');
    expect(legacyProfileMediaSlotLabel('side')).toBe('Side');
    expect(legacyProfileMediaSlotLabel('unknown')).toBe('Reference');
  });

  it('generates a lowercase UUIDv4 highlight id', () => {
    const id = generateHighlightId();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('fails closed when the browser has no secure random source', () => {
    const originalCrypto = globalThis.crypto;
    // jsdom exposes randomUUID on Crypto.prototype, not as an own property of the instance, so
    // deleting `crypto.randomUUID` is a no-op -- remove the whole global instead (mirrors the
    // equivalent residents-lifecycle-model.vitest.js regression).
    // eslint-disable-next-line no-global-assign
    delete globalThis.crypto;
    try {
      expect(() => generateHighlightId()).toThrowError(
        expect.objectContaining({ code: 'LEGACY_PROFILE_NO_SECURE_RANDOM' })
      );
    } finally {
      globalThis.crypto = originalCrypto;
    }
  });

  it('returns an empty draft for a null/absent profile', () => {
    expect(normalizeLegacyProfileForClient(null)).toEqual(emptyLegacyProfileDraft());
    expect(normalizeLegacyProfileForClient(undefined)).toEqual(emptyLegacyProfileDraft());
  });

  it('normalizes a saved profile, generating an id for any highlight missing one', () => {
    const draft = normalizeLegacyProfileForClient({
      story: 'A calm terrarium resident.',
      highlights: [
        { id: 'a'.repeat(8) + '-' + 'b'.repeat(4) + '-4' + 'c'.repeat(3) + '-8' + 'd'.repeat(3) + '-' + 'e'.repeat(12), date: '2024-01-01', text: 'Arrived' },
        { date: null, text: 'No id on file' }
      ]
    });
    expect(draft.story).toBe('A calm terrarium resident.');
    expect(draft.highlights).toHaveLength(2);
    expect(draft.highlights[0].date).toBe('2024-01-01');
    expect(draft.highlights[1].id).toMatch(/^[0-9a-f-]{36}$/);
    expect(draft.highlights[1].date).toBeNull();
  });

  it('compares drafts by value, not by highlight array identity', () => {
    const a = { story: 'x', highlights: [{ id: '1', date: null, text: 'hi' }] };
    const b = { story: 'x', highlights: [{ id: '1', date: null, text: 'hi' }] };
    const c = { story: 'x', highlights: [{ id: '1', date: null, text: 'bye' }] };
    expect(legacyProfileDraftsEqual(a, b)).toBe(true);
    expect(legacyProfileDraftsEqual(a, c)).toBe(false);
    expect(legacyProfileDraftsEqual(null, emptyLegacyProfileDraft())).toBe(true);
  });

  it('builds the exact PUT body, defaulting expected_revision to null', () => {
    const body = buildLegacyProfilePutBody({
      contextEpoch: 'epoch',
      expectedRevision: undefined,
      story: '  hi  ',
      highlights: [{ id: 'h1', date: '2024-01-01', text: '  did a thing  ' }, { id: 'h2', date: '', text: 'x' }]
    });
    expect(body).toEqual({
      context_epoch: 'epoch',
      expected_revision: null,
      story: '  hi  ',
      highlights: [
        { id: 'h1', date: '2024-01-01', text: 'did a thing' },
        { id: 'h2', date: null, text: 'x' }
      ]
    });
  });

  it('renders lifecycle dates as "Not recorded" when absent', () => {
    expect(lifecycleDateDisplay(null)).toBe('Not recorded');
    expect(lifecycleDateDisplay('')).toBe('Not recorded');
    expect(lifecycleDateDisplay('2020-05-01')).toBe('2020-05-01');
  });

  it('validates highlight text bounds', () => {
    expect(highlightTextMessage('')).toMatch(/before saving/);
    expect(highlightTextMessage('   ')).toMatch(/before saving/);
    expect(highlightTextMessage('a real highlight')).toBe('');
    expect(highlightTextMessage('x'.repeat(LEGACY_PROFILE_LIMITS.highlightTextMaxBytes + 1))).toMatch(/Shorten/);
  });

  it('validates story bounds', () => {
    expect(storyMessage('a short story')).toBe('');
    expect(storyMessage('x'.repeat(LEGACY_PROFILE_LIMITS.storyMaxBytes + 1))).toMatch(/Shorten/);
  });

  it('normalizes a media catalogue response: only known slots with an original URL, always unchecked', () => {
    const media = normalizeMediaCatalogueForClient([
      {
        media_id: 'resident-reference:profile',
        slot: 'profile',
        original_url: '/api/media/abc/original?terrarium=gaia',
        thumbnail_url: '/api/media/abc/thumbnail?terrarium=gaia'
      },
      // No original URL: the original action could not work, so this row is not selectable.
      { media_id: 'resident-reference:head', slot: 'head', original_url: '', thumbnail_url: '/api/media/def/thumbnail?terrarium=gaia' },
      { media_id: 'resident-reference:unknown', slot: 'unknown', original_url: '/api/media/ghi/original?terrarium=gaia' },
      null
    ]);
    expect(media).toEqual([
      {
        media_id: 'resident-reference:profile',
        slot: 'profile',
        original_url: '/api/media/abc/original?terrarium=gaia',
        thumbnail_url: '/api/media/abc/thumbnail?terrarium=gaia',
        checked: false
      }
    ]);
  });

  it('keeps a row with an original but no thumbnail, so the preview-unavailable state can render', () => {
    const media = normalizeMediaCatalogueForClient([
      { media_id: 'resident-reference:body', slot: 'body', original_url: '/api/media/xyz/original?terrarium=gaia' }
    ]);
    expect(media).toEqual([
      {
        media_id: 'resident-reference:body',
        slot: 'body',
        original_url: '/api/media/xyz/original?terrarium=gaia',
        thumbnail_url: '',
        checked: false
      }
    ]);
  });

  it('never carries a retired display_url field onto a normalized row', () => {
    const media = normalizeMediaCatalogueForClient([
      {
        media_id: 'resident-reference:side',
        slot: 'side',
        display_url: '/api/images/residents/x/side.jpg',
        original_url: '/api/media/side/original?terrarium=gaia',
        thumbnail_url: '/api/media/side/thumbnail?terrarium=gaia'
      }
    ]);
    expect(media[0]).not.toHaveProperty('display_url');
  });

  it('collects only checked media ids', () => {
    const media = [
      { media_id: 'a', checked: true },
      { media_id: 'b', checked: false },
      { media_id: 'c', checked: true }
    ];
    expect(selectedMediaIds(media)).toEqual(['a', 'c']);
    expect(selectedMediaIds(null)).toEqual([]);
  });

  it('builds the exact protected export request body with the fixed acknowledgement flag', () => {
    expect(buildProtectedExportRequestBody({ terrariumId: 't', residentId: 'r', revision: 'a'.repeat(64), mediaIds: ['resident-reference:profile'] })).toEqual({
      terrarium_id: 't',
      resident_id: 'r',
      expected_revision: 'a'.repeat(64),
      media_ids: ['resident-reference:profile'],
      sensitive_media_acknowledged: true
    });
    expect(buildProtectedExportRequestBody({ terrariumId: 't', residentId: 'r' }).media_ids).toEqual([]);
  });
});
