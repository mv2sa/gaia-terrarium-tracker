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
// Reviewed installed alternatives: glibc runtime must choose GNU siblings. No wildcard ABI
// exclusion: a package version, file, lock identity or selector change requires review.
const MUSL_PAYLOADS = [
  ['@rolldown/binding-linux-x64-musl', '1.4.0', 'rolldown-binding', 'rolldown/dist/shared/binding-jZXWiIwW.mjs', 'b23e32216dc930d3883add6bddf8b928be4523eec5d61d41e89ab9ee951a817b', 'sha512-7vfFdVAExGFf2Kh9RDJKtID/M/p/BDohXjWXHonANmFu+cPgYqpTFjsm7KgBkKnBo1LYcz4yTn1QISl+W9GGzw=='],
  ['lightningcss-linux-x64-musl', '1.33.0', 'lightningcss', 'lightningcss/node/index.js', '8b7f10ff14d65a382bd7041a747df4a0d4b7c4e22b2842bcaca2588cd86bb045', 'sha512-RYiYbkokw0trfKqqzfF55lginwEPrD3OJDfTuJzFs1MK6iFnDenaz1fqLLtX4ITG3OktJQXOeTaw1awrBAlZPw=='],
  ['@unrs/resolver-binding-linux-x64-musl', '1.13.0', 'resolver', 'unrs-resolver/index.js', '4a9eb35408b36618b83c2ce81429d6012789ae8977666bac05b7eb18f72c2708', 'sha512-TOh1fqOjyq1OPoht3BDLd7Y+HeMJRwd5g2VNmCQclknEbjp4py5GFRmT4L/rOybF5Af8q0LT9zHs2WGkwlqtrw=='],
  ['@parcel/watcher-linux-x64-musl', '2.6.0', 'watcher.node', '@parcel/watcher/index.js', 'b341c2e73dbccb7ee08463534b7ebca32bb928ec5ea907b937e0d82501c03c73', 'sha512-tkBYKt7YQrjIJWYDnto2YgO8MRkjlMTSNoRHzsXinBqbLdeOM3L32wPZJvIZxqaLMfSlS/4sUjH/6STVP/XDLw==', '', 'linux-x64-glibc'],
  ['@oxc-parser/binding-linux-x64-musl', '0.152.0', 'parser', 'oxc-parser/src-js/bindings.js', '79b5a3bc982a2264fca8837ae7797135bfc9db80a989f58ce50f05062fdf076b', 'sha512-LcMp6BvrBnewSfdkLHoSqidhoAq4syKOTBV5TYHWd+2VnGkfD/nPRRVIzTBt/Lkbt7pfOFDGtkiTntFS0p6sQQ==', '@sentry/bundler-plugins/node_modules/'],
  ['@oxc-parser/binding-linux-x64-musl', '0.161.0', 'parser', 'oxc-parser/src-js/bindings.js', 'b040e17b12fc6fca70e798976c4f47aa45d11afc3dce29d58f8c6034d58cc7f3', 'sha512-dD+mCEBAeD9CledlhuO1Sbrh7l/0CAt/qH+ZMZY7ASTV/K7wkuUm+U5bRmiZcV3VqRD51uDkDvI7BVdims7EqQ=='],
  ['@oxc-resolver/binding-linux-x64-musl', '11.25.0', 'resolver', 'oxc-resolver/index.js', '26521615efaa295ff1b62875786f237ba4318e8a4d9c6e4ba9be5ad781d211a2', 'sha512-Ha2tO9HomMSUiq/aJtbnrJt+9hpaT3fP7J33wrCkmqGQBYWLv+2TdT5Z6M29uAmfndaH7QDkZ4pJprVBxr+vng=='],
  ['@resvg/resvg-js-linux-x64-musl', '2.6.2', 'resvgjs', '@resvg/resvg-js/js-binding.js', 'd5fbe3b7450d1e393ea9856e86e16465d25be8743cae7db03e2f3249aed61e56', 'sha512-UOf83vqTzoYQO9SZ0fPl2ZIFtNIz/Rr/y+7X8XRX1ZnBYsQ/tTb+cj9TE+KHOdmlTFBxhYzVkP2lRByCzqi4jQ==']
].map(([name, version, binary, selector, selectorHash, integrity, prefix = '', glibcSuffix = 'linux-x64-gnu']) => {
  const main = binary.endsWith('.node') ? binary : `${binary}.linux-x64-musl.node`;
  return {
    name, version, prefix, glibcSuffix,
    relative: `${prefix}${name}/${main}`,
    lockKey: `node_modules/${prefix}${name}`,
    manifestRelative: `${prefix}${name}/package.json`,
    selectorRelative: `${prefix}${selector}`,
    binary: main, selector, selectorHash, integrity
  };
});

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

function classifyNativeSeeds(seeds, { fsImpl: io = fs, platform = process.platform, arch = process.arch, glibc = false } = {}) {
  if (platform !== 'linux' || arch !== 'x64') throw new Error('Native classification requires controlled Linux x64');
  const runtimeSeeds = [], payloads = [];
  for (const file of seeds) {
    const identity = elfIdentity(file, io);
    const musl = MUSL_PAYLOADS.find(item => file.endsWith(`/node_modules/${item.relative}`));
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

module.exports = { nativeSeeds, nativeClosure, parseDynamic, classifyNativeSeeds };
