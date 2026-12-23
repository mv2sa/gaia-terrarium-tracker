'use strict';

const { withAnchoredDirs, assertProcFdPath } = require('../resident-care-anchor');

const PREFIX = 'KEEPER_AI';
const fail = code => Object.assign(new Error(code), { code, status: 503 });

function createStateFile({ fs, path, crypto, notesDir, filename, limit }) {
  const uid = process.getuid();
  function assertPrivate(stat, directory) {
    if (stat.uid !== uid || (stat.mode & 0o777) !== (directory ? 0o700 : 0o600) ||
        (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) throw fail('STATE_PATH_UNSAFE');
    if (!directory && (!Number.isSafeInteger(stat.size) || stat.size < 0 || stat.size > limit)) throw fail('STATE_FILE_TOO_LARGE');
  }
  function inspect(ctx, name = filename) {
    try {
      const stat = fs.lstatSync(`/proc/self/fd/${ctx.dirFd}/${name}`);
      assertPrivate(stat, false);
      return stat;
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  function anchored(create, operation) {
    return withAnchoredDirs(fs, path, notesDir, ['auth'], create, ctx => {
      if (!ctx) return null;
      assertPrivate(fs.fstatSync(ctx.dirFd), true);
      return operation(ctx);
    }, PREFIX);
  }
  function read() {
    return anchored(false, ctx => {
      const before = inspect(ctx);
      if (!before) { ctx.recheck(); return null; }
      const proc = `/proc/self/fd/${ctx.dirFd}/${filename}`;
      const fd = fs.openSync(proc, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const stat = fs.fstatSync(fd);
        assertPrivate(stat, false);
        if (stat.dev !== before.dev || stat.ino !== before.ino) throw fail('STATE_MUTATION_CONFLICT');
        assertProcFdPath(fs, fd, path.join(ctx.dirWant, filename), PREFIX);
        const bytes = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < bytes.length) {
          const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
          if (!Number.isSafeInteger(count) || count <= 0) throw fail('STATE_MUTATION_CONFLICT');
          offset += count;
        }
        if (fs.readSync(fd, Buffer.alloc(1), 0, 1, offset) || fs.fstatSync(fd).size !== stat.size) throw fail('STATE_MUTATION_CONFLICT');
        ctx.recheck();
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } finally { fs.closeSync(fd); }
    });
  }
  function write(text) {
    const bytes = Buffer.from(text);
    if (bytes.length > limit) throw fail('STATE_FILE_TOO_LARGE');
    return anchored(true, ctx => {
      const original = inspect(ctx);
      const name = `.keeper-ai-${crypto.randomUUID()}.tmp`;
      const temporary = `/proc/self/fd/${ctx.dirFd}/${name}`;
      let fd;
      let created = false;
      try {
        fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
        created = true;
        let offset = 0;
        while (offset < bytes.length) {
          const count = fs.writeSync(fd, bytes, offset, bytes.length - offset);
          if (!Number.isSafeInteger(count) || count <= 0) throw fail('STATE_WRITE_FAILED');
          offset += count;
        }
        fs.fsyncSync(fd);
        assertPrivate(fs.fstatSync(fd), false);
        fs.closeSync(fd); fd = undefined;
        ctx.recheck();
        const current = inspect(ctx);
        if (original ? !current || original.dev !== current.dev || original.ino !== current.ino : current !== null) throw fail('STATE_MUTATION_CONFLICT');
        fs.renameSync(temporary, `/proc/self/fd/${ctx.dirFd}/${filename}`);
        created = false;
        ctx.markCommitted();
        fs.fsyncSync(ctx.dirFd);
        ctx.recheck();
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
        if (created) fs.unlinkSync(temporary);
      }
    });
  }
  function syncDirectory() {
    return anchored(false, ctx => {
      ctx.recheck();
      fs.fsyncSync(ctx.dirFd);
      ctx.recheck();
    });
  }
  return { read, write, syncDirectory };
}

module.exports = { createStateFile };
