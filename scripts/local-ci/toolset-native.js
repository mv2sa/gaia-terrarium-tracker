'use strict';

const fs = require('fs');
const path = require('path');
const { SYSTEM_ROOTS, inside, execute } = require('./toolset-profile');
const crypto = require('crypto');

const HARDWARE_PAYLOADS = Object.freeze([
  { relative: 'adafruit_blinka/microcontroller/amlogic/meson_g12_common/pulseio/libgpiod_pulsein', elfClass: 2, machine: 183, type: 3 },
  { relative: 'adafruit_blinka/microcontroller/amlogic/a311d/pulseio/libgpiod_pulsein64', elfClass: 2, machine: 183, type: 3 },
  { relative: 'adafruit_blinka/microcontroller/amlogic/a311d/pulseio/libgpiod_pulsein', elfClass: 1, machine: 40, type: 2 },
  { relative: 'adafruit_blinka/microcontroller/bcm283x/pulseio/libgpiod_pulsein64', elfClass: 2, machine: 183, type: 2 },
  { relative: 'adafruit_blinka/microcontroller/bcm283x/pulseio/libgpiod_pulsein', elfClass: 1, machine: 40, type: 2 }
]);
const BARE_PACKAGES = Object.freeze([
  { name: 'bare-fs', version: '4.7.3', integrity: 'sha512-xRgplks8SvcKkdlv2M6Z2LZmRsmqd+x0nXXGXeMEjwdibj1HSDrlnqBRLeYdMvsgCox7Bq0e+DHwfczOfsn6IA==' },
  { name: 'bare-os', version: '3.9.3', integrity: 'sha512-fF4Q7QsyKVF5Rj0qvI8BgUNjqzC2JvQlpTaPLjVJVxYVUX5Zr9un+y3w1HmA4nNKdFmRBT8z/WmrjvXzXVerKQ==' },
  { name: 'bare-url', version: '2.4.5', integrity: 'sha512-K+y9xF1tN+CdPu4qWwr0QiK1Al07eFPGYK5M2pDXcmHdMdgC/tT/bpmMe1hrmRHaidKLkXrC+cRNYf3XVDUhSQ==' }
]);
const NONHOST_PREBUILDS = Object.freeze([
  { platform: 'android-ia32', elfClass: 1, machine: 3 },
  { platform: 'android-x64', elfClass: 2, machine: 62 },
  { platform: 'android-arm', elfClass: 1, machine: 40 },
  { platform: 'android-arm64', elfClass: 2, machine: 183 },
  { platform: 'linux-arm64', elfClass: 2, machine: 183 }
]);
const BARE_PAYLOADS = BARE_PACKAGES.flatMap(pkg => NONHOST_PREBUILDS.map(target => ({
  ...pkg, ...target, type: 3, relative: `${pkg.name}/prebuilds/${target.platform}/${pkg.name}.bare`
})));
const MUSL_PINS_REL = 'scripts/local-ci/toolset-native-musl-pins.json';
const PIN_KEYS = ['name', 'version', 'binary', 'selector', 'selectorHash', 'integrity', 'prefix', 'glibcSuffix'];

function safeRelative(value) {
  return typeof value === 'string' && /^[A-Za-z0-9@._/-]+$/.test(value) &&
    !value.startsWith('/') && !value.includes('..');
}

function normalizeMuslPin(entry) {
  const invalid = () => { throw new Error('Invalid musl pin entry'); };
  if (!entry || Object.getPrototypeOf(entry) !== Object.prototype ||
      Object.keys(entry).some(key => !PIN_KEYS.includes(key)) ||
      PIN_KEYS.slice(0, 6).some(key => !Object.hasOwn(entry, key))) invalid();
  const { name, version, binary, selector, selectorHash, integrity, prefix = '', glibcSuffix = 'linux-x64-gnu' } = entry;
  if (typeof name !== 'string' || !/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+linux-x64-musl$/.test(name) || name.includes('..') ||
      typeof version !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version) ||
      typeof binary !== 'string' || !/^[A-Za-z0-9._-]+$/.test(binary) || binary.includes('..') ||
      !safeRelative(selector) || typeof selectorHash !== 'string' || !/^[a-f0-9]{64}$/.test(selectorHash) ||
      typeof integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]+=*$/.test(integrity) ||
      !(prefix === '' || (safeRelative(prefix) && prefix.endsWith('/node_modules/'))) ||
      !['linux-x64-gnu', 'linux-x64-glibc'].includes(glibcSuffix)) invalid();
  const main = binary.endsWith('.node') ? binary : `${binary}.linux-x64-musl.node`;
  return { name, version, prefix, glibcSuffix, relative: `${prefix}${name}/${main}`,
    lockKey: `node_modules/${prefix}${name}`, manifestRelative: `${prefix}${name}/package.json`,
    selectorRelative: `${prefix}${selector}`, binary: main, selector, selectorHash, integrity };
}

function parseMuslPinsFile(file, io = fs) {
  if (!path.isAbsolute(file) || io.realpathSync(file) !== file) throw new Error('Unsafe musl pins path');
  const before = io.lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.uid !== process.getuid() || (before.mode & 0o022) ||
      before.size <= 0 || before.size > 65536) {
    throw new Error('Unsafe musl pins file');
  }
  const matches = stat => stat.isFile() && stat.dev === before.dev && stat.ino === before.ino &&
    stat.uid === before.uid && stat.mode === before.mode && stat.size === before.size &&
    stat.mtimeMs === before.mtimeMs && stat.ctimeMs === before.ctimeMs && stat.size > 0 && stat.size <= 65536;
  const fd = io.openSync(file, io.constants.O_RDONLY | io.constants.O_NOFOLLOW);
  let raw;
  try {
    const opened = io.fstatSync(fd);
    if (!matches(opened)) throw new Error('Unsafe musl pins file');
    const buffer = Buffer.alloc(opened.size + 1);
    let length = 0, count;
    while (length < buffer.length && (count = io.readSync(fd, buffer, length, buffer.length - length, null))) length += count;
    if (length !== opened.size || !matches(io.fstatSync(fd))) throw new Error('Unsafe musl pins file');
    raw = buffer.subarray(0, length);
  } finally { io.closeSync(fd); }
  const data = JSON.parse(raw.toString('utf8'));
  if (!data || Object.getPrototypeOf(data) !== Object.prototype || Object.keys(data).sort().join(',') !== 'payloads,version' ||
      data.version !== 1 || !Array.isArray(data.payloads) || !data.payloads.length || data.payloads.length > 64) {
    throw new Error('Invalid musl pins schema');
  }
  const payloads = data.payloads.map(normalizeMuslPin);
  if (new Set(payloads.map(item => item.relative)).size !== payloads.length) throw new Error('Duplicate musl pin');
  return { payloads, sha256: crypto.createHash('sha256').update(raw).digest('hex') };
}

function loadMuslPins({ cwd, io = fs } = {}) {
  const fallback = path.join(__dirname, 'toolset-native-musl-pins.json');
  if (!cwd) return parseMuslPinsFile(fallback, io);
  const candidate = path.join(cwd, MUSL_PINS_REL);
  return parseMuslPinsFile(io.existsSync(candidate) || io.existsSync(path.join(cwd, 'scripts/local-ci/toolset-native.js'))
    ? candidate : fallback, io);
}

function muslOwnership(file, declaration, io, glibc) {
  if (!glibc) throw new Error('Musl alternative requires verified controlled glibc runtime');
  const modules = file.slice(0, -declaration.relative.length);
  const manifestFile = path.join(modules, declaration.manifestRelative);
  const lockFile = path.join(modules, '../package-lock.json'), selector = path.join(modules, declaration.selectorRelative);
  for (const source of [file, manifestFile, lockFile, selector]) privateFile(source, io);
  const manifest = JSON.parse(io.readFileSync(manifestFile, 'utf8'));
  const lock = JSON.parse(io.readFileSync(lockFile, 'utf8')).packages?.[declaration.lockKey];
  const selectorHash = crypto.createHash('sha256').update(io.readFileSync(selector)).digest('hex');
  if (manifest.name !== declaration.name || manifest.version !== declaration.version || manifest.main !== declaration.binary ||
      JSON.stringify(manifest.os) !== '["linux"]' || JSON.stringify(manifest.cpu) !== '["x64"]' || JSON.stringify(manifest.libc) !== '["musl"]' ||
      lock?.version !== declaration.version || lock?.integrity !== declaration.integrity ||
      lock?.resolved !== `https://registry.npmjs.org/${declaration.name}/-/${declaration.name.split('/').at(-1)}-${declaration.version}.tgz` ||
      selectorHash !== declaration.selectorHash) throw new Error('Musl payload package or reviewed selector mismatch');
  const host = file.replaceAll('linux-x64-musl', declaration.glibcSuffix);
  privateFile(host, io);
  return { ...declaration, classification: 'nonselected-musl-alternative', elfClass: 2, machine: 62, type: 3,
    path: file, mode: io.statSync(file).mode & 0o777, sha256: crypto.createHash('sha256').update(io.readFileSync(file)).digest('hex') };
}

function privateFile(file, io) {
  const stat = io.lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o022) || io.realpathSync(file) !== file) throw new Error('Unsafe native payload or package metadata');
  return stat;
}

function bareOwnership(file, declaration, io) {
  const modules = file.slice(0, -declaration.relative.length), pkgRoot = path.join(modules, declaration.name);
  const manifestFile = path.join(pkgRoot, 'package.json'), binding = path.join(pkgRoot, 'binding.js');
  const lockFile = path.join(modules, '../package-lock.json'), selectorFile = path.join(modules, 'tar-stream/package.json');
  for (const source of [manifestFile, binding, lockFile, selectorFile]) privateFile(source, io);
  const manifest = JSON.parse(io.readFileSync(manifestFile, 'utf8'));
  const lock = JSON.parse(io.readFileSync(lockFile, 'utf8')).packages?.[`node_modules/${declaration.name}`];
  const selector = JSON.parse(io.readFileSync(selectorFile, 'utf8'));
  if (manifest.name !== declaration.name || manifest.version !== declaration.version || manifest.addon !== true ||
      lock?.version !== declaration.version || lock?.integrity !== declaration.integrity ||
      lock?.resolved !== `https://registry.npmjs.org/${declaration.name}/-/${declaration.name}-${declaration.version}.tgz`) {
    throw new Error('Native payload npm ownership mismatch');
  }
  if (io.readFileSync(binding, 'utf8') !== 'module.exports = require.addon()\n' || selector.name !== 'tar-stream' || selector.version !== '3.2.0' ||
      JSON.stringify(selector.imports?.fs) !== JSON.stringify({ bare: 'bare-fs', default: 'fs' })) throw new Error('Native payload runtime selector changed');
  return { distribution: `${declaration.name}==${declaration.version}`, selector: 'tar-stream@3.2.0:node-default-fs;Bare-require.addon', integrity: lock.integrity };
}

function elfIdentity(file, io = fs) {
  const fd = io.openSync(file, 'r'), header = Buffer.alloc(20);
  try {
    if (io.readSync(fd, header, 0, header.length, 0) !== header.length ||
        !header.subarray(0, 4).equals(Buffer.from([127, 69, 76, 70])) || header[5] !== 1 || header[6] !== 1) throw new Error('Unsupported ELF header');
    return { elfClass: header[4], machine: header.readUInt16LE(18), type: header.readUInt16LE(16) };
  } finally { io.closeSync(fd); }
}

function classifyNativeSeeds(seeds, { fsImpl: io = fs, platform = process.platform, arch = process.arch, glibc = false, muslPayloads, cwd } = {}) {
  if (platform !== 'linux' || arch !== 'x64') throw new Error('Native classification requires controlled Linux x64');
  const activeMuslPayloads = Array.isArray(muslPayloads) ? muslPayloads : loadMuslPins({ cwd, io }).payloads;
  const runtimeSeeds = [], payloads = [];
  for (const file of seeds) {
    const identity = elfIdentity(file, io);
    const musl = activeMuslPayloads.find(item => file.endsWith(`/node_modules/${item.relative}`));
    if (musl) {
      if (identity.elfClass !== 2 || identity.machine !== 62 || identity.type !== 3) throw new Error('Musl payload ELF declaration mismatch');
      payloads.push(muslOwnership(file, musl, io, glibc));
      continue;
    }
    if (/\/node_modules\/[^\n]*musl[^/]*\//.test(file)) throw new Error('Undeclared musl platform payload');
    // CPython 3.14 Linux x64 sysconfig LIBPL ships this linker input beside build config.
    // It is not a loadable runtime root. The full stdlib fingerprint still includes it.
    if (file === '/usr/lib/python3.14/config-3.14-x86_64-linux-gnu/python.o') {
      if (identity.elfClass !== 2 || identity.machine !== 62 || identity.type !== 1) throw new Error('CPython build-object ELF declaration mismatch');
      const stat = io.lstatSync(file);
      if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022) || io.realpathSync(file) !== file) throw new Error('Unsafe CPython build object');
      let ancestor = path.dirname(file);
      while (true) {
        const parent = io.lstatSync(ancestor);
        if (!parent.isDirectory() || parent.uid !== 0 || (parent.mode & 0o022)) throw new Error('Unsafe CPython build-object ancestor');
        if (ancestor === '/') break;
        ancestor = path.dirname(ancestor);
      }
      payloads.push({ path: file, relative: 'config-3.14-x86_64-linux-gnu/python.o', distribution: 'CPython-3.14-Linux-x64-sysconfig-LIBPL',
        classification: 'relocatable-build-object', ...identity, mode: stat.mode & 0o777,
        sha256: crypto.createHash('sha256').update(io.readFileSync(file)).digest('hex') });
      continue;
    }
    const bare = BARE_PAYLOADS.find(item => file.endsWith(`/node_modules/${item.relative}`));
    if (bare) {
      if (bare.elfClass !== identity.elfClass || bare.machine !== identity.machine || bare.type !== identity.type) throw new Error('Native payload ELF declaration mismatch');
      const stat = privateFile(file, io), ownership = bareOwnership(file, bare, io);
      payloads.push({ path: file, ...bare, ...ownership, mode: stat.mode & 0o777,
        sha256: crypto.createHash('sha256').update(io.readFileSync(file)).digest('hex') });
      continue;
    }
    // Unknown prebuild ABI directories (including Android x64) cannot pass as host Linux ELF.
    if (/\/node_modules\/bare-(fs|os|url)\/prebuilds\//.test(file)) {
      const host = BARE_PACKAGES.find(pkg => file.endsWith(`/node_modules/${pkg.name}/prebuilds/linux-x64/${pkg.name}.bare`));
      if (!host) throw new Error('Undeclared platform prebuild');
      bareOwnership(file, { ...host, relative: `${host.name}/prebuilds/linux-x64/${host.name}.bare` }, io);
    }
    const declaration = HARDWARE_PAYLOADS.find(item => file.endsWith(`/site-packages/${item.relative}`));
    if (!declaration && identity.elfClass === 2 && identity.machine === 62 && [2, 3].includes(identity.type)) { runtimeSeeds.push(file); continue; }
    if (!declaration || declaration.elfClass !== identity.elfClass || declaration.machine !== identity.machine || declaration.type !== identity.type) {
      throw new Error('Undeclared foreign ELF runtime input');
    }
    const site = file.slice(0, -declaration.relative.length);
    const metadata = path.join(site, 'adafruit_blinka-9.2.0.dist-info');
    const stat = io.lstatSync(file);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o022) || io.realpathSync(file) !== file) throw new Error('Unsafe hardware payload');
    for (const name of ['METADATA', 'RECORD']) {
      const source = path.join(metadata, name), info = io.lstatSync(source);
      if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o022) || io.realpathSync(source) !== source) throw new Error('Unsafe hardware distribution metadata');
    }
    const text = io.readFileSync(path.join(metadata, 'METADATA'), 'utf8');
    if (!/^Name: Adafruit-Blinka\r?$/m.test(text) || !/^Version: 9\.2\.0\r?$/m.test(text)) throw new Error('Hardware payload distribution mismatch');
    const rows = io.readFileSync(path.join(metadata, 'RECORD'), 'utf8').split(/\r?\n/).filter(row => row.startsWith(`${declaration.relative},`));
    const bytes = io.readFileSync(file), hash = crypto.createHash('sha256').update(bytes).digest('base64url');
    if (rows.length !== 1 || rows[0] !== `${declaration.relative},sha256=${hash},${bytes.length}`) throw new Error('Hardware payload RECORD mismatch');
    payloads.push({ path: file, ...declaration, distribution: 'Adafruit-Blinka==9.2.0', mode: stat.mode & 0o777, sha256: hash });
  }
  return { runtimeSeeds, payloads };
}

function elfFile(file, io = fs) {
  const fd = io.openSync(file, 'r');
  try {
    const magic = Buffer.alloc(4);
    return io.readSync(fd, magic, 0, 4, 0) === 4 && magic.equals(Buffer.from([0x7f, 69, 76, 70]));
  } finally { io.closeSync(fd); }
}

function nativeSeeds(inputs, { fsImpl: io = fs, maxEntries = 100000 } = {}) {
  const found = new Set();
  const visited = new Set();
  let entries = 0;
  function walk(file, exclusions = []) {
    if (exclusions.includes(file)) return;
    if (++entries > maxEntries) throw new Error('Native discovery entry limit exceeded');
    const real = io.realpathSync(file);
    if (visited.has(real)) return;
    visited.add(real);
    const stat = io.statSync(file);
    if (stat.isDirectory()) {
      for (const name of io.readdirSync(file).sort()) walk(path.join(file, name), exclusions);
    } else if (stat.isFile() && elfFile(file, io)) found.add(real);
    else if (!stat.isFile()) throw new Error('Unsupported native discovery input');
  }
  for (const input of inputs) {
    if (input.kind === 'optional-file' && !io.existsSync(input.path)) continue;
    walk(input.path, (input.exclusions || []).map(relative => path.join(input.path, relative)));
  }
  return [...found].sort();
}

function parseDynamic(text) {
  const needed = [], rpath = [], runpath = [];
  let hasRunpath = false;
  for (const line of text.split('\n')) {
    const dependency = line.match(/\(NEEDED\).*\[([^\]]+)\]/);
    if (dependency) needed.push(dependency[1]);
    const search = line.match(/\((RPATH|RUNPATH)\).*\[([^\]]*)\]/);
    if (search) {
      if (search[1] === 'RUNPATH') hasRunpath = true;
      (search[1] === 'RPATH' ? rpath : runpath).push(...search[2].split(':'));
    }
    if (/\((?:AUDIT|DEPAUDIT|FILTER|AUXILIARY)\)/.test(line)) throw new Error('Unsupported ELF runtime injection');
  }
  const interpreter = text.match(/Requesting program interpreter:\s*([^\]]+)\]/)?.[1];
  return { needed, rpath, runpath, hasRunpath, interpreter };
}

function nativeClosure({ seeds, payloads = [], allowedRoots, fsImpl: io = fs, run = execute, env, maxEntries = 100000 }) {
  const cache = run('/usr/sbin/ldconfig', ['-p'], { env });
  const libraries = new Map();
  for (const line of cache.split('\n')) {
    const match = line.match(/^\s*(\S+)\s+\([^)]*x86-64[^)]*\)\s+=>\s+(\S+)$/);
    if (match && !libraries.has(match[1])) libraries.set(match[1], match[2]);
  }
  const roots = [...allowedRoots, ...SYSTEM_ROOTS];
  // auditwheel's sibling *.libs directories contain dependencies, not independent entry
  // points. Every such seed must be reached from an entry's loader context or fail closed.
  const bundled = seeds.filter(file => /\/site-packages\/[^/]+\.libs\//.test(file));
  const seen = new Set(), reached = new Set(), files = new Set();
  const pending = seeds.filter(file => !bundled.includes(file)).map(file => ({ file, inherited: [] }));
  function admit(file) {
    if (!path.isAbsolute(file) || !roots.some(root => inside(file, root))) throw new Error(`Native dependency outside profile: ${file}`);
    const real = io.realpathSync(file);
    if (payloads.some(payload => payload.path === real)) throw new Error('NATIVE_REQUIRED_PAYLOAD_CONFLICT');
    if (!roots.some(root => inside(real, root))) throw new Error(`Native dependency target outside profile: ${file}`);
    // Canonicalize parent aliases (/lib -> /usr/lib), retaining the final library symlink
    // itself so retargeting an admitted SONAME edge also changes the fingerprint.
    files.add(path.join(io.realpathSync(path.dirname(file)), path.basename(file)));
    files.add(real);
    if (files.size > maxEntries) throw new Error('Native closure limit exceeded');
    return real;
  }
  while (pending.length) {
    const context = pending.pop(), file = admit(context.file);
    const key = JSON.stringify([file, context.inherited]);
    if (seen.has(key)) continue;
    seen.add(key); reached.add(file);
    if (seen.size > maxEntries) throw new Error('Native loader context limit exceeded');
    // Validate every DT_NEEDED/PT_INTERP edge, not only the initial scanned roots. An
    // allowed directory can contain non-host ELF files that were never seed inputs.
    const identity = elfIdentity(file, io);
    if (identity.elfClass !== 2 || identity.machine !== 62 || ![2, 3].includes(identity.type)) {
      throw new Error('Unsupported runtime ELF identity: expected ELF64 little-endian x86-64 ET_EXEC/ET_DYN');
    }
    // readelf only parses bytes; never execute a loader/ldd against candidate-owned binaries.
    const dynamic = parseDynamic(run('/usr/bin/readelf', ['-l', '-d', file], { env }));
    if (dynamic.interpreter) pending.push({ file: dynamic.interpreter, inherited: [] });
    const own = (dynamic.hasRunpath ? dynamic.runpath : dynamic.rpath).map(dir => {
      const resolved = dir.replace(/\$\{ORIGIN\}|\$ORIGIN/g, path.dirname(file));
      if (resolved.includes('$') || !path.isAbsolute(resolved)) throw new Error('Unsupported ELF search path');
      const normalized = path.normalize(resolved);
      if (!roots.some(root => inside(normalized, root))) throw new Error('ELF search path escapes admitted roots');
      if (io.existsSync(normalized) && !roots.some(root => inside(io.realpathSync(normalized), root))) throw new Error('ELF search target escapes admitted roots');
      return normalized;
    });
    const inherited = [...new Set([...(dynamic.hasRunpath ? [] : own), ...context.inherited])];
    const search = dynamic.hasRunpath ? own : inherited;
    for (const name of dynamic.needed) {
      if (name.includes('/')) throw new Error('Unsupported ELF dependency name');
      const selected = search.map(dir => path.join(dir, name)).find(target => io.existsSync(target)) || libraries.get(name);
      if (!selected) throw new Error(`Unresolved native dependency: ${name}`);
      pending.push({ file: selected, inherited });
    }
  }
  for (const file of bundled) if (!reached.has(io.realpathSync(file))) throw new Error(`Bundled native library has no verified loader context: ${file}`);
  return [...files].sort().map((file, index) => ({ id: `native-${index}`, kind: 'file', path: file }));
}

module.exports = { nativeSeeds, nativeClosure, parseDynamic, classifyNativeSeeds, loadMuslPins, parseMuslPinsFile, MUSL_PINS_REL };
