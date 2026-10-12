'use strict';
const { pipeRuntimeStream } = require('./runtime-streams');

// Metadata validators describe the verified original, never a second pathname stat.
function validators(identity) {
  return {
    etag: `W/"${Object.values(identity).map(value => value.toString(16)).join('-')}"`,
    modified: new Date(identity.mtimeMs).toUTCString()
  };
}

function notModified(headers, etag, modified) {
  if (headers['if-none-match'] !== undefined) {
    return headers['if-none-match'].split(',').some(value => {
      const tag = value.trim();
      return tag === '*' || tag.replace(/^W\//, '') === etag.slice(2);
    });
  }
  return Date.parse(headers['if-modified-since']) >= Date.parse(modified);
}

function byteRange(value, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  // Unsupported units, malformed and multipart ranges are ignored per RFC 9110.
  if (!match || (!match[1] && !match[2])) return null;
  const total = BigInt(size);
  let start;
  let end;
  if (!match[1]) {
    const suffix = BigInt(match[2]);
    start = suffix > total ? 0n : total - suffix;
    end = total - 1n;
  } else {
    start = BigInt(match[1]);
    end = match[2] ? BigInt(match[2]) : total - 1n;
    if (match[2] && end < start) return null;
    if (end >= total) end = total - 1n;
  }
  if (start >= total || end < start) return { unsatisfiable: true };
  return { start: Number(start), end: Number(end) };
}

function sendMediaOriginal(req, res, original) {
  const { etag, modified } = validators(original.identity);
  res.once('close', original.close);
  res.setHeader('Cache-Control', 'private, no-cache');
  res.setHeader('ETag', etag);
  res.setHeader('Last-Modified', modified);
  res.setHeader('Accept-Ranges', 'bytes');
  if (notModified(req.headers, etag, modified)) {
    original.close();
    return res.status(304).end();
  }
  let range;
  // Range applies only to GET. Weak ETags cannot satisfy If-Range's strong
  // comparison; a valid date can. Invalid/stale validators yield the full body.
  const ifRange = req.headers['if-range'];
  if (req.method === 'GET' && req.headers.range &&
      (ifRange === undefined || (!ifRange.includes('"') && Date.parse(ifRange) >= Date.parse(modified)))) {
    range = byteRange(req.headers.range, original.size);
  }
  if (range?.unsatisfiable) {
    original.close();
    res.setHeader('Content-Range', `bytes */${original.size}`);
    return res.status(416).end();
  }
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Content-Length', range ? range.end - range.start + 1 : original.size);
  if (range) {
    res.status(206);
    res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${original.size}`);
  }
  if (req.method === 'HEAD') {
    original.close();
    return res.end();
  }
  function fail() {
    original.close();
    if (res.headersSent) return res.destroy();
    for (const header of ['Content-Length', 'Content-Range', 'ETag', 'Last-Modified']) res.removeHeader(header);
    res.status(500).type('text/plain').send('Image unavailable');
  }
  try {
    const stream = range ? original.streamRange(range) : original.stream;
    stream.once('error', fail);
    return pipeRuntimeStream(stream, res, fail);
  } catch (_) {
    fail();
  }
}

module.exports = { sendMediaOriginal };
