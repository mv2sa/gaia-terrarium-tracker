'use strict';

const { parseTree, getNodePath, applyEdits } = require('jsonc-parser');

const PATH_FIELD_NAMES = new Set([
  'image',
  'photo',
  'photo_path',
  'photo_of_the_month_path',
  'photo_override',
  'selected_photo',
  'selected_photo_path',
  'timelapse_path',
  'video_path',
  'path'
]);

function isPathFieldPath(nodePath) {
  const last = Array.isArray(nodePath) ? nodePath[nodePath.length - 1] : null;
  return typeof last === 'string' && PATH_FIELD_NAMES.has(last);
}

function replacementForPath(value, rewrites = []) {
  if (typeof value !== 'string') return null;
  for (const rewrite of rewrites) {
    if (!rewrite || typeof rewrite.from !== 'string' || typeof rewrite.to !== 'string') continue;
    if (value === rewrite.from || value.startsWith(`${rewrite.from}/`)) {
      return `${rewrite.to}${value.slice(rewrite.from.length)}`;
    }
  }
  return null;
}

function collectStringValueEdits(node, rewrites, edits, corrections) {
  if (!node) return;
  if (node.type === 'string' && isPathFieldPath(getNodePath(node))) {
    const replacement = replacementForPath(node.value, rewrites);
    if (replacement !== null && replacement !== node.value) {
      edits.push({ offset: node.offset, length: node.length, content: JSON.stringify(replacement) });
      corrections.push({ path: getNodePath(node).join('.'), from: node.value, to: replacement });
    }
  }
  if (Array.isArray(node.children)) {
    node.children.forEach(child => collectStringValueEdits(child, rewrites, edits, corrections));
  }
}

function correctLegacyJsonPaths(text, rewrites = []) {
  const source = String(text || '');
  const errors = [];
  const root = parseTree(source, errors, { allowTrailingComma: true, disallowComments: false });
  if (!root || errors.length) {
    return { text: source, corrections: [], parseErrors: errors };
  }
  const edits = [];
  const corrections = [];
  collectStringValueEdits(root, rewrites, edits, corrections);
  return {
    text: edits.length ? applyEdits(source, edits) : source,
    corrections,
    parseErrors: []
  };
}

module.exports = {
  PATH_FIELD_NAMES,
  isPathFieldPath,
  replacementForPath,
  collectStringValueEdits,
  correctLegacyJsonPaths
};
