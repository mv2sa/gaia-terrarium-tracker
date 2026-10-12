const fs = require('fs');
const path = require('path');

const {
  HTML_DIR,
  DEFAULT_OUTPUT,
  htmlPartialFilenames,
  bundleHtml,
  validatePartialSequence
} = require('../scripts/build-html');
const { countLines, SOFT_LINE_CAP } = require('../scripts/check-file-size');

const repoRoot = path.resolve(__dirname, '..');
const tmpBase = path.join(repoRoot, 'tests/.tmp');
fs.mkdirSync(tmpBase, { recursive: true });
const scratchDir = fs.mkdtempSync(path.join(tmpBase, 'html-build-drift-'));
const scratchOutput = path.join(scratchDir, 'index.html');

describe('HTML bundle drift guard', () => {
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

  it('rebuilds the committed app shell byte-for-byte from ordered partials', () => {
    const result = bundleHtml({ rootDir: repoRoot, outFile: path.relative(repoRoot, scratchOutput) });

    expect(fs.readFileSync(scratchOutput)).toEqual(
      fs.readFileSync(path.join(repoRoot, DEFAULT_OUTPUT))
    );
    expect(result.partials).toEqual(htmlPartialFilenames({ rootDir: repoRoot }));
    expect(new Set(result.partials)).toEqual(new Set(
      fs.readdirSync(path.join(repoRoot, HTML_DIR)).filter(file => path.extname(file) === '.html')
    ));
  });

  it('orders discovered HTML partials by numeric prefix (not lexical) before bundling', () => {
    const htmlDir = path.join(scratchDir, 'html');
    fs.mkdirSync(htmlDir, { recursive: true });
    // Unpadded, contiguous 9/10/11 prefixes: lexical sort would wrongly place "10-" and "11-"
    // before "9-" (since '1' < '9'), so this proves numeric-aware ordering without violating
    // the contiguous-prefix requirement asserted elsewhere in this file.
    fs.writeFileSync(path.join(htmlDir, '11-third.html'), Buffer.from('<footer></footer>\n'));
    fs.writeFileSync(path.join(htmlDir, '9-first.html'), Buffer.from('<head></head>\n'));
    fs.writeFileSync(path.join(htmlDir, '10-second.html'), Buffer.from('<main></main>\n'));
    fs.writeFileSync(path.join(htmlDir, 'notes.txt'), Buffer.from('ignored\n'));

    const result = bundleHtml({ rootDir: scratchDir, htmlDir: 'html', outFile: 'bundle.html' });

    expect(result.partials).toEqual(['9-first.html', '10-second.html', '11-third.html']);
    expect(fs.readFileSync(path.join(scratchDir, 'bundle.html'), 'utf8')).toBe('<head></head>\n<main></main>\n<footer></footer>\n');
  });

  it('keeps every HTML partial under the soft file-size cap', () => {
    const counts = htmlPartialFilenames({ rootDir: repoRoot }).map(file => ({
      file,
      lines: countLines(fs.readFileSync(path.join(repoRoot, HTML_DIR, file), 'utf8'))
    }));

    expect(counts.filter(item => item.lines > SOFT_LINE_CAP)).toEqual([]);
  });

  it('keeps recursive HTML lint while excluding only source fragments', () => {
    const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    const ignoredHtml = fs.readFileSync(path.join(repoRoot, '.htmlvalidateignore'), 'utf8')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean);

    expect(packageJson.scripts['lint:html']).toBe('html-validate "public/**/*.html"');
    expect(ignoredHtml).toEqual(['public/html/']);
  });

  it('fails the build when a partial is missing its numeric prefix', () => {
    const htmlDir = path.join(scratchDir, 'html');
    fs.mkdirSync(htmlDir, { recursive: true });
    fs.writeFileSync(path.join(htmlDir, '01-first.html'), Buffer.from('<head></head>\n'));
    fs.writeFileSync(path.join(htmlDir, 'unprefixed.html'), Buffer.from('<main></main>\n'));

    expect(() => bundleHtml({ rootDir: scratchDir, htmlDir: 'html', outFile: 'bundle.html' }))
      .toThrow(/numeric prefix/);
    expect(fs.existsSync(path.join(scratchDir, 'bundle.html'))).toBe(false);
  });

  it('fails the build when two partials share a duplicate numeric prefix', () => {
    const htmlDir = path.join(scratchDir, 'html');
    fs.mkdirSync(htmlDir, { recursive: true });
    fs.writeFileSync(path.join(htmlDir, '01-first.html'), Buffer.from('<head></head>\n'));
    fs.writeFileSync(path.join(htmlDir, '01-also-first.html'), Buffer.from('<main></main>\n'));

    expect(() => bundleHtml({ rootDir: scratchDir, htmlDir: 'html', outFile: 'bundle.html' }))
      .toThrow(/duplicate partial prefixes/);
  });

  it('fails the build when partial prefixes are non-contiguous', () => {
    const htmlDir = path.join(scratchDir, 'html');
    fs.mkdirSync(htmlDir, { recursive: true });
    fs.writeFileSync(path.join(htmlDir, '01-first.html'), Buffer.from('<head></head>\n'));
    fs.writeFileSync(path.join(htmlDir, '02-second.html'), Buffer.from('<main></main>\n'));
    fs.writeFileSync(path.join(htmlDir, '04-fourth.html'), Buffer.from('<footer></footer>\n'));

    expect(() => bundleHtml({ rootDir: scratchDir, htmlDir: 'html', outFile: 'bundle.html' }))
      .toThrow(/non-contiguous partial prefixes/);
  });

  it('fails the build when the partials directory has no HTML files', () => {
    const htmlDir = path.join(scratchDir, 'html');
    fs.mkdirSync(htmlDir, { recursive: true });
    fs.writeFileSync(path.join(htmlDir, 'notes.txt'), Buffer.from('ignored\n'));

    expect(() => bundleHtml({ rootDir: scratchDir, htmlDir: 'html', outFile: 'bundle.html' }))
      .toThrow(/no HTML partials found/);
  });

  it('accepts a contiguous sequence regardless of the starting prefix', () => {
    expect(() => validatePartialSequence(['05-a.html', '06-b.html', '07-c.html'])).not.toThrow();
  });

  it('skips rewriting when the existing output is byte-identical', () => {
    bundleHtml({ rootDir: repoRoot, outFile: path.relative(repoRoot, scratchOutput) });
    const statBefore = fs.statSync(scratchOutput);

    const result = bundleHtml({ rootDir: repoRoot, outFile: path.relative(repoRoot, scratchOutput) });
    const statAfter = fs.statSync(scratchOutput);

    expect(result.skipped).toBe(true);
    expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs);
  });

  it('does not replace existing output when temporary file write fails (atomic write)', () => {
    fs.writeFileSync(scratchOutput, 'known-good-html');
    const failingFs = {
      ...fs,
      existsSync: () => false,
      writeFileSync: () => { throw new Error('disk full'); }
    };

    expect(() => bundleHtml({
      rootDir: repoRoot,
      outFile: path.relative(repoRoot, scratchOutput),
      fsImpl: failingFs
    })).toThrow('disk full');

    expect(fs.readFileSync(scratchOutput, 'utf8')).toBe('known-good-html');
  });
});
