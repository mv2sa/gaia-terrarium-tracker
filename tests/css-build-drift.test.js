const fs = require('fs');
const path = require('path');

const { CSS_DIR, DEFAULT_OUTPUT, cssPartialFilenames, bundleCss } = require('../scripts/build-css');
const { countLines, SOFT_LINE_CAP } = require('../scripts/check-file-size');

const repoRoot = path.resolve(__dirname, '..');
const tmpBase = path.join(repoRoot, 'tests/.tmp');
fs.mkdirSync(tmpBase, { recursive: true });
const scratchDir = fs.mkdtempSync(path.join(tmpBase, 'css-build-drift-'));
const scratchOutput = path.join(scratchDir, 'index.css');

describe('CSS bundle drift guard', () => {
  beforeEach(() => {
    fs.rmSync(scratchDir, { recursive: true, force: true });
    fs.mkdirSync(scratchDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  });

  afterAll(() => {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  });

  it('rebuilds the committed stylesheet byte-for-byte from ordered partials', () => {
    const result = bundleCss({ rootDir: repoRoot, outFile: path.relative(repoRoot, scratchOutput) });

    expect(fs.readFileSync(scratchOutput)).toEqual(
      fs.readFileSync(path.join(repoRoot, DEFAULT_OUTPUT))
    );
    expect(result.partials).toEqual(cssPartialFilenames({ rootDir: repoRoot }));
    expect(new Set(result.partials)).toEqual(new Set(
      fs.readdirSync(path.join(repoRoot, CSS_DIR)).filter(file => path.extname(file) === '.css')
    ));
  });

  it('orders discovered CSS partials by numeric prefix before bundling', () => {
    const cssDir = path.join(scratchDir, 'css');
    fs.mkdirSync(cssDir, { recursive: true });
    fs.writeFileSync(path.join(cssDir, '10-late.css'), Buffer.from('.late { order: 3; }\n'));
    fs.writeFileSync(path.join(cssDir, '02-middle.css'), Buffer.from('.middle { order: 2; }\n'));
    fs.writeFileSync(path.join(cssDir, '01-first.css'), Buffer.from('.first { order: 1; }\n'));
    fs.writeFileSync(path.join(cssDir, 'notes.txt'), Buffer.from('ignored\n'));

    const result = bundleCss({ rootDir: scratchDir, cssDir: 'css', outFile: 'bundle.css' });

    expect(result.partials).toEqual(['01-first.css', '02-middle.css', '10-late.css']);
    expect(fs.readFileSync(path.join(scratchDir, 'bundle.css'), 'utf8')).toBe('.first{order:1}.middle{order:2}.late{order:3}');
  });

  it('preserves modern custom properties and color-mix syntax while minifying', () => {
    const cssDir = path.join(scratchDir, 'css');
    fs.mkdirSync(cssDir, { recursive: true });
    fs.writeFileSync(path.join(cssDir, '01-modern.css'), ':root { --tone: color-mix(in srgb, var(--accent) 25%, blue); } .card { color: var(--tone); }');

    bundleCss({ rootDir: scratchDir, cssDir: 'css', outFile: 'bundle.css' });

    const output = fs.readFileSync(path.join(scratchDir, 'bundle.css'), 'utf8');
    expect(output).toContain('--tone:color-mix(in srgb, var(--accent) 25%, blue)');
    expect(output).toContain('color:var(--tone)');
  });

  // Minifying without an explicit browser baseline rewrites `(max-width: 768px)` into range
  // syntax `(width <= 768px)`, which older Safari/Chromium ignore outright -- every responsive
  // rule would stop applying and mobile keeper flows would render at desktop widths.
  it('keeps legacy max-width media queries instead of emitting range syntax', () => {
    const cssDir = path.join(scratchDir, 'css');
    fs.mkdirSync(cssDir, { recursive: true });
    fs.writeFileSync(path.join(cssDir, '01-responsive.css'), '@media (max-width: 768px) { .sidebar { display: none; } }');

    bundleCss({ rootDir: scratchDir, cssDir: 'css', outFile: 'bundle.css' });

    const output = fs.readFileSync(path.join(scratchDir, 'bundle.css'), 'utf8');
    expect(output).toContain('@media (max-width:768px)');
    expect(output).not.toMatch(/width\s*<=/);
  });

  it('ships the committed stylesheet without range-syntax media queries', () => {
    const committed = fs.readFileSync(path.join(repoRoot, DEFAULT_OUTPUT), 'utf8');

    // Container queries have their own supported grammar; this compatibility
    // guard is specifically for the legacy media-query syntax described above.
    expect(committed).not.toMatch(/@media\b[^{]*\bwidth\s*[<>]=?/);
    expect(committed).toContain('@media (max-width:');
  });

  it('keeps font-relative container reflow alongside legacy media-query syntax', () => {
    const cssDir = path.join(scratchDir, 'css');
    fs.mkdirSync(cssDir, { recursive: true });
    fs.writeFileSync(path.join(cssDir, '01-container.css'), [
      '.header { container-type: inline-size; container-name: sample; }',
      '@media (max-width: 768px) { .name { color: red; } }',
      '@container sample (width < 10rem) { .name { grid-row: 2; } }'
    ].join('\n'));

    bundleCss({ rootDir: scratchDir, cssDir: 'css', outFile: 'bundle.css' });

    const output = fs.readFileSync(path.join(scratchDir, 'bundle.css'), 'utf8');
    expect(output).toContain('@media (max-width:768px)');
    expect(output).not.toMatch(/@media\b[^{]*\bwidth\s*[<>]=?/);
    expect(output).toContain('@container sample (width<10rem)');
    expect(output).toContain('.name{grid-row:2}');
  });

  it('does not replace the existing output when transform fails', () => {
    fs.writeFileSync(scratchOutput, 'known-good');
    expect(() => bundleCss({
      rootDir: repoRoot,
      outFile: path.relative(repoRoot, scratchOutput),
      transformImpl: () => { throw new Error('invalid CSS'); }
    })).toThrow('invalid CSS');
    expect(fs.readFileSync(scratchOutput, 'utf8')).toBe('known-good');
  });

  it('does not replace the existing output when writing the temporary file fails', () => {
    fs.writeFileSync(scratchOutput, 'known-good');
    const failingFs = { ...fs, writeFileSync: () => { throw new Error('disk full'); } };
    expect(() => bundleCss({
      rootDir: repoRoot,
      outFile: path.relative(repoRoot, scratchOutput),
      fsImpl: failingFs
    })).toThrow('disk full');
    expect(fs.readFileSync(scratchOutput, 'utf8')).toBe('known-good');
  });

  it('skips rewriting when the existing output is byte-identical', () => {
    bundleCss({ rootDir: repoRoot, outFile: path.relative(repoRoot, scratchOutput) });
    const statBefore = fs.statSync(scratchOutput);

    const result = bundleCss({ rootDir: repoRoot, outFile: path.relative(repoRoot, scratchOutput) });
    const statAfter = fs.statSync(scratchOutput);

    expect(result.skipped).toBe(true);
    expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs);
  });

  it('keeps every CSS partial under the soft file-size cap', () => {
    const counts = cssPartialFilenames({ rootDir: repoRoot }).map(file => ({
      file,
      lines: countLines(fs.readFileSync(path.join(repoRoot, CSS_DIR, file), 'utf8'))
    }));

    expect(counts.filter(item => item.lines > SOFT_LINE_CAP)).toEqual([]);
  });
});
