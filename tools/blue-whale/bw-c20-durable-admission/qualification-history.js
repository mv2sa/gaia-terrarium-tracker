'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createValidMinimalJpeg } = require('./file-fixtures');

// Generated setup only, before any seed publication. These are not live writers
// and do not grant permission to rewrite production histories.
function growQualificationHistory(fixture, scale) {
  if (![16, 128, 512, 2048].includes(scale)) throw new Error('Unsupported generated qualification history');
  const eventsPath = path.join(fixture.roots.N, 'keeper-continuity/events.json');
  const continuity = JSON.parse(fs.readFileSync(eventsPath, 'utf8'));
  continuity.events = Array.from({ length: scale }, (_, index) => ({
    event_id: `00000000-0000-4000-8000-${String(10000 + index).padStart(12, '0')}`,
    timestamp: new Date(Date.UTC(2026, 8, 1, 0, 0, index)).toISOString(),
    transition: 'owner_promoted', actor_label: 'system_bootstrap', subject_label: `generated_keeper_${index}`
  }));
  fs.writeFileSync(eventsPath, JSON.stringify(continuity), { mode: 0o600 });
  const jpeg = createValidMinimalJpeg();
  let mediaBytes = 0;
  for (let index = 0; index < scale; index++) {
    const relative = `2026/09/01/generated-history-${String(index).padStart(4, '0')}.jpg`;
    const target = path.join(fixture.roots.T, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    const comment = Buffer.concat([crypto.createHash('sha256').update(`generated-media-${index}`).digest(),
      Buffer.from(`Generated opaque JPEG cohort ${index}`)]);
    const segment = Buffer.alloc(4);
    segment[0] = 0xff; segment[1] = 0xfe; segment.writeUInt16BE(comment.length + 2, 2);
    const bytes = Buffer.concat([jpeg.subarray(0, 2), segment, comment, jpeg.subarray(2)]);
    fs.writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 });
    const time = new Date(Date.UTC(2026, 8, 1, 0, 0, index));
    fs.utimesSync(target, time, time);
    fixture.registry.mediaOwners[relative] = fixture.registry.terrariums[0].id;
    mediaBytes += bytes.length;
  }
  fs.writeFileSync(path.join(fixture.roots.N, 'terrariums.json'), JSON.stringify(fixture.registry), { mode: 0o600 });
  const histories = [];
  for (const terrarium of fixture.registry.terrariums) {
    for (const relative of ['care/resident-weights.jsonl', 'care/resident-lengths.jsonl', 'observations/2026-10-01-observations.jsonl']) {
      const file = path.join(fixture.roots.N, terrarium.id, relative);
      histories.push({ category: relative.startsWith('care') ? 'care' : 'observations', bytes: fs.statSync(file).size,
        generatedRows: scale, representation: 'Generated opaque retained historical lines plus observation EOF edge cases' });
    }
  }
  return { scale, histories, continuityEvents: continuity.events.length, continuityBytes: fs.statSync(eventsPath).size,
    generatedMediaFiles: scale, generatedMediaBytes: mediaBytes,
    mediaRepresentation: 'Distinct generated JPEG comment bytes; tiny fixtures, not JPEG-year or hardware qualification' };
}

module.exports = { growQualificationHistory };
