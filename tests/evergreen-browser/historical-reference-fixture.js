const fs = require('fs');
const path = require('path');
const { contextEpoch, validateOccupancyAuthority } = require('../../lib/occupancy-authority');

const MINIMAL_JPEG_BASE64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCdABmX/9k=';

function seedHistoricalReference(terrarium, residentId) {
  // Only the isolated browser fixture root; preserve occupancy identity and periods.
  if (![terrarium, residentId].every(value => /^[a-z0-9-]+$/.test(value))) throw new Error('Invalid fixture identity');
  const root = path.join(__dirname, '..', '.tmp', 'evergreen-browser', 'notes', terrarium);
  const baselinePath = path.join(root, 'enclosure_baseline.json');
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  const resident = baseline.residents.find(item => item.id === residentId);
  if (resident?.active !== true) throw new Error('Expected active fixture resident');
  const relative = `residents/${residentId}/profile.jpg`;
  resident.photo = relative;
  resident.reference_photos = { ...resident.reference_photos, profile: relative };
  if (baseline.resident?.id === residentId) baseline.resident = { ...baseline.resident, photo: relative, reference_photos: resident.reference_photos };
  baseline.context_epoch = contextEpoch(baseline);
  if (!validateOccupancyAuthority(baseline).valid) throw new Error('Invalid fixture authority');
  const photoPath = path.join(root, relative);
  fs.mkdirSync(path.dirname(photoPath), { recursive: true });
  fs.writeFileSync(photoPath, Buffer.from(MINIMAL_JPEG_BASE64, 'base64'));
  fs.writeFileSync(baselinePath, JSON.stringify(baseline, null, 2));
  return photoPath;
}

module.exports = { seedHistoricalReference, MINIMAL_JPEG_BASE64 };
