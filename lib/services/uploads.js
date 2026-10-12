'use strict';

const { captureTimestamp, createUploadCaptureTime, filenameCaptureTime } = require('../upload-capture-time');

function createUploadsService(deps) {
  const { fs, path, spawn, logger = console, dateFactory = () => new Date(), runtimeLifecycle,
    exifTimeoutMs = 10000, setTimeout: schedule = setTimeout, clearTimeout: cancel = clearTimeout } = deps;
  const { safeUploadedFilename, uploadedIdentity } = createUploadCaptureTime({ path });
  const stops = new Set();
  runtimeLifecycle?.registerCancellation('upload-exif', () => {
    for (const stop of stops) stop();
  });

  function getExifTakenDate(imagePath) {
    const execute = () => readExif(imagePath);
    return runtimeLifecycle ? runtimeLifecycle.run('upload-exif', execute) : execute();
  }
  function readExif(imagePath) {
    return new Promise(resolve => {
      const pythonScript = `
import sys
from PIL import Image
from PIL.ExifTags import TAGS
try:
    with Image.open(sys.argv[1]) as img:
        exif = img._getexif()
        if exif:
            data = {TAGS.get(tag, tag): val for tag, val in exif.items()}
            date_str = data.get('DateTimeOriginal') or data.get('DateTime') or data.get('DateTimeDigitized')
            offset = data.get('OffsetTime') or data.get('OffsetTimeOriginal') or ""
            if date_str:
                print(f"{date_str}|{offset}")
except Exception:
    pass
`;
      let child;
      try { child = spawn('python3', ['-c', pythonScript, imagePath]); }
      catch { resolve(null); return; }
      let stdout = '';
      let failed = false, stderrBytes = 0;
      const stop = () => {
        if (failed) return;
        failed = true;
        child.kill('SIGKILL');
      };
      stops.add(stop);
      const timer = schedule(stop, exifTimeoutMs);
      child.stdout.on('data', data => {
        if (failed) return;
        stdout += data.toString();
        if (Buffer.byteLength(stdout) > 8192) { stdout = ''; stop(); }
      });
      child.stderr?.on('data', data => { stderrBytes += data.length; if (stderrBytes > 8192) stop(); });
      child.stdout.on('error', stop);
      child.stderr?.on('error', stop);
      child.on('close', code => {
        cancel(timer); stops.delete(stop);
        if (!failed && code === 0 && stdout.trim()) {
          const [dateStr, offset] = stdout.trim().split('|');
          let value = dateStr.replace(/^(\d{4}):(\d{2}):(\d{2})/, '$1-$2-$3');
          if (offset && /^[+-]\d{2}:\d{2}$/.test(offset)) value += offset;
          const date = new Date(value);
          if (!Number.isNaN(date.getTime())) return resolve(date);
        }
        return resolve(null);
      });
      // Spawn/stream errors are not child close. Retain ownership until close is observed.
      child.on('error', stop);
    });
  }

  async function resolveUploadTakenDate({ filePath, lastModifiedMs, demo }) {
    if (!demo) {
      try {
        const exif = await (deps.getExifTakenDate || getExifTakenDate)(filePath);
        if (exif) return exif;
      } catch (err) { logger.error('[upload] Failed to read EXIF:', err); }
    }
    const modified = typeof lastModifiedMs === 'string' || typeof lastModifiedMs === 'number' ? Number(lastModifiedMs) : NaN;
    if (lastModifiedMs && Number.isFinite(modified) && modified > 0) {
      const date = new Date(modified);
      if (!Number.isNaN(date.getTime())) return date;
    }
    return dateFactory();
  }

  function moveUploadWithoutOverwrite(sourcePath, targetDir, filename) {
    const ext = path.extname(filename);
    const stem = filename.slice(0, filename.length - ext.length);
    for (let i = 0; i < 1000; i += 1) {
      const candidateName = i === 0 ? filename : `${stem}-${i}${ext}`;
      const candidatePath = path.join(targetDir, candidateName);
      try {
        fs.copyFileSync(sourcePath, candidatePath, fs.constants.COPYFILE_EXCL);
        fs.unlinkSync(sourcePath);
        return { path: candidatePath, filename: candidateName };
      } catch (err) {
        if (err.code === 'EEXIST') continue;
        try { if (fs.existsSync(candidatePath)) fs.unlinkSync(candidatePath); } catch (_) {}
        throw err;
      }
    }
    throw new Error(`Could not allocate a unique upload filename for ${filename}`);
  }

  function isLikelyJpeg(filePath) {
    let fd;
    try {
      fd = fs.openSync(filePath, 'r');
      const header = Buffer.alloc(3);
      const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
      return bytesRead === 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
    } catch (err) {
      logger.error('[upload] Failed to inspect upload bytes:', err);
      return false;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  function historicalCaptureTimes(tPaths, filenames) {
    const times = new Map();
    if (!tPaths.observationsDir || filenames.size === 0) return times;
    let files;
    try { files = fs.readdirSync(tPaths.observationsDir); }
    catch (err) { if (err.code === 'ENOENT') return times; throw err; }
    for (const file of files.filter(name => /^\d{4}-\d{2}-\d{2}-observations\.jsonl$/.test(name)).sort()) {
      const fullPath = path.join(tPaths.observationsDir, file);
      if (!fs.lstatSync(fullPath).isFile()) continue;
      for (const line of fs.readFileSync(fullPath, 'utf8').split('\n')) {
        let row;
        try { row = JSON.parse(line); } catch (_) { continue; }
        if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
        const filename = uploadedIdentity(row.image, tPaths);
        if (!filenames.has(filename)) continue;
        const timestamp = captureTimestamp(row.image_time) || captureTimestamp(row.observation?.datetime);
        if (timestamp) times.set(filename, timestamp);
      }
    }
    return times;
  }

  function listUploads(tPaths) {
    if (!fs.existsSync(tPaths.photosDir)) return [];
    const files = fs.readdirSync(tPaths.photosDir).filter(name => !name.startsWith('.') && /\.jpe?g$/i.test(name));
    const captureTimes = historicalCaptureTimes(tPaths, new Set(files));
    return files.flatMap(filename => {
      const stat = fs.lstatSync(path.join(tPaths.photosDir, filename));
      if (!stat.isFile()) return [];
      return [{ filename,
        url: `/api/images/uploaded/${encodeURIComponent(filename)}?terrarium=${encodeURIComponent(tPaths.terrariumId)}`,
        taken_at: captureTimes.get(filename) || filenameCaptureTime(filename) || stat.mtime.toISOString(),
        // mtime is capture time. Birth time is filesystem upload time, not the capture-time filename.
        uploaded_at: stat.birthtime.toISOString()
      }];
    }).sort((a, b) => new Date(b.taken_at) - new Date(a.taken_at));
  }

  return { safeUploadedFilename, getExifTakenDate, resolveUploadTakenDate, moveUploadWithoutOverwrite, isLikelyJpeg, listUploads };
}

module.exports = { createUploadsService };
