import { describe, expect, it } from 'vitest';
import {
  pathBasename,
  uploadedImageUrl,
  scopedUploadedImageUrl,
  pathRelativeTimelapse,
  observationIdentityParts,
  hashObservationKey,
  observationKey,
  getObservationDate,
  getObservationBucket
} from '../../public/app/features/observation-identity.js';

describe('features/observation-identity', () => {
  it('extracts the basename across posix/windows separators, tolerating nullish input', () => {
    expect(pathBasename('C:\\photos\\uploaded_1.jpg')).toBe('uploaded_1.jpg');
    expect(pathBasename('/a/b/c.jpg')).toBe('c.jpg');
    expect(pathBasename(null)).toBe('');
    expect(pathBasename(undefined)).toBe('');
  });

  it('builds uploaded-image URLs, scoping to the active terrarium when provided', () => {
    expect(uploadedImageUrl('/a/b/uploaded_1.jpg')).toBe('/api/images/uploaded/uploaded_1.jpg');
    expect(uploadedImageUrl('/a/b/uploaded_1.jpg', 'primary')).toBe('/api/images/uploaded/uploaded_1.jpg?terrarium=primary');
  });

  it('scopes already-resolved uploaded-image URLs without double-tagging', () => {
    expect(scopedUploadedImageUrl('')).toBe('');
    expect(scopedUploadedImageUrl('/api/images/uploaded/x.jpg')).toBe('/api/images/uploaded/x.jpg');
    expect(scopedUploadedImageUrl('/api/images/uploaded/x.jpg', 'primary')).toBe('/api/images/uploaded/x.jpg?terrarium=primary');
    expect(scopedUploadedImageUrl('/api/images/uploaded/x.jpg?terrarium=primary', 'primary')).toBe('/api/images/uploaded/x.jpg?terrarium=primary');
    expect(scopedUploadedImageUrl('/api/images/uploaded/x.jpg?a=1', 'primary')).toBe('/api/images/uploaded/x.jpg?a=1&terrarium=primary');
  });

  it('resolves raw photo paths to uploaded-image URLs only when they look like manual uploads', () => {
    expect(scopedUploadedImageUrl('/photos/uploaded_2.jpg')).toBe('/api/images/uploaded/uploaded_2.jpg');
    expect(scopedUploadedImageUrl('\\photos\\uploaded_2.jpg')).toBe('/api/images/uploaded/uploaded_2.jpg');
    expect(scopedUploadedImageUrl('/photos/regular.jpg')).toBe('/photos/regular.jpg');
  });

  it('extracts the relative path under /timelapse/, falling back to the basename', () => {
    expect(pathRelativeTimelapse('/data/timelapse/2024/out.mp4')).toBe('2024/out.mp4');
    expect(pathRelativeTimelapse('/data/out.mp4')).toBe('out.mp4');
    expect(pathRelativeTimelapse('demo://assets/arcadia-overview-night'))
      .toBe('demo-asset/arcadia-overview-night');
  });

  it('derives stable observation identity parts, keys, and anchors', () => {
    const obs = { image: '/a/b/a.jpg', image_time: '2024-05-01T10:00:00' };
    expect(observationIdentityParts(obs)).toEqual({ image: 'a.jpg', time: '2024-05-01T10:00:00' });
    expect(observationIdentityParts(null)).toEqual({ image: '', time: '' });
    expect(observationIdentityParts('not-an-object')).toEqual({ image: '', time: '' });

    // Falls back to observation.datetime, then observation.timestamp, when image_time is absent.
    expect(observationIdentityParts({ image: 'a.jpg', observation: { datetime: 'd1' } })).toEqual({ image: 'a.jpg', time: 'd1' });
    expect(observationIdentityParts({ image: 'a.jpg', observation: { timestamp: 't1' } })).toEqual({ image: 'a.jpg', time: 't1' });

    expect(hashObservationKey('abc')).toBe(hashObservationKey('abc'));
    expect(hashObservationKey('abc')).not.toBe(hashObservationKey('abcd'));
    expect(observationKey(obs)).toBe('a.jpg|2024-05-01T10:00:00');
  });

  it('resolves the best available observation date across fallbacks, or null if none parse', () => {
    expect(getObservationDate({ image_time: '2024-05-01T10:00:00' })).toBeInstanceOf(Date);
    expect(getObservationDate({ observation: { datetime: '2024-05-01T10:00:00' } })).toBeInstanceOf(Date);
    expect(getObservationDate({ timestamp: '2024-05-01T10:00:00' })).toBeInstanceOf(Date);
    expect(getObservationDate({ image_time: 'not-a-date' })).toBeNull();
    expect(getObservationDate({})).toBeNull();
  });

  it('buckets observations into time-of-day groups, or flags missing timestamps for review', () => {
    expect(getObservationBucket({ image_time: '2024-05-01T02:00:00' })).toMatchObject({ id: 'night' });
    expect(getObservationBucket({ image_time: '2024-05-01T07:00:00' })).toMatchObject({ id: 'morning' });
    expect(getObservationBucket({ image_time: '2024-05-01T13:00:00' })).toMatchObject({ id: 'afternoon' });
    expect(getObservationBucket({ image_time: '2024-05-01T19:00:00' })).toMatchObject({ id: 'evening' });
    expect(getObservationBucket({})).toMatchObject({ id: 'needs-timestamp-review', review: true });
  });
});
