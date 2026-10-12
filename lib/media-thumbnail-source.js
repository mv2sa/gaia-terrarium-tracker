'use strict';

function thumbnailError(state) {
  return Object.assign(new Error('Thumbnail unavailable.'), { thumbnailState: state });
}

async function readThumbnailSource({ source, cap, crypto, signal }) {
  if (!Number.isSafeInteger(source.size) || source.size <= 0 || source.size > cap || !source.identity) {
    throw thumbnailError('rejected');
  }
  const stream = source.stream;
  const abort = () => stream.destroy(thumbnailError('rejected'));
  signal?.addEventListener('abort', abort, { once: true });
  const hash = crypto.createHash('sha256');
  const chunks = [];
  let size = 0;
  try {
    if (signal?.aborted) throw thumbnailError('rejected');
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > cap || size > source.size) throw thumbnailError('rejected');
      hash.update(chunk);
      chunks.push(chunk);
    }
    if (size !== source.size) throw thumbnailError('rejected');
    return { bytes: Buffer.concat(chunks), sourceSha256: hash.digest('hex') };
  } finally {
    signal?.removeEventListener('abort', abort);
    stream.destroy();
  }
}

// Read SOF dimensions without invoking a second decoder in the Node process.
function thumbnailDimensions(bytes) {
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8 ||
      bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return null;
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1];
    const length = bytes.readUInt16BE(offset + 2);
    if (length < 2 || offset + 2 + length > bytes.length) return null;
    if (marker === 0xc0 || marker === 0xc2) {
      if (length < 8) return null;
      const height = bytes.readUInt16BE(offset + 5);
      const width = bytes.readUInt16BE(offset + 7);
      return width > 0 && height > 0 && width <= 512 && height <= 512 ? { width, height } : null;
    }
    offset += length + 2;
  }
  return null;
}

module.exports = { readThumbnailSource, thumbnailDimensions, thumbnailError };
