// Keep request-free HTML headings in sync with the canonical custom icon.
// Run `node scripts/build-keeper-icon.mjs` after changing the Keeper artwork.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderIcon } from '../public/components.js';

const args = process.argv.slice(2);
if (args.some(arg => arg !== '--check')) throw new Error('Only --check is supported.');
const check = args.includes('--check');
const paths = [
  ['public/html/06-tab-report.html', 1],
  ['public/html/10-tab-settings-system-engine-oracle.html', 1],
  ['public/style-guide.html', 2]
];
const block = `<!-- keeper-ai-icon:start -->${renderIcon('keeper-ai')}<!-- keeper-ai-icon:end -->`;
for (const [relative, expected] of paths) {
  const path = fileURLToPath(new URL(`../${relative}`, import.meta.url));
  const source = readFileSync(path, 'utf8');
  const matches = source.match(/<!-- keeper-ai-icon:start -->[\s\S]*?<!-- keeper-ai-icon:end -->/g) || [];
  if (matches.length !== expected) throw new Error(`${relative}: expected ${expected} Keeper icon blocks.`);
  const next = source.replace(/<!-- keeper-ai-icon:start -->[\s\S]*?<!-- keeper-ai-icon:end -->/g, () => block);
  if (next !== source) {
    if (check) throw new Error(`${relative}: run node scripts/build-keeper-icon.mjs to refresh Keeper icons.`);
    writeFileSync(path, next);
  }
}
console.log(`Keeper icon HTML ${check ? 'checked' : 'generated'} from public/components.js.`);
