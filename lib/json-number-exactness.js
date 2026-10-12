'use strict';

const { parseTree } = require('jsonc-parser');
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function invalidRegistry() {
  return Object.assign(new Error('Archived registry must be strict UTF-8 JSON without duplicate keys.'), {
    code: 'RESTORE_REGISTRY_CONFLICT', status: 409
  });
}

function decimalIdentity(literal) {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(literal);
  const fraction = match[3] || '';
  const digits = (match[2] + fraction).replace(/^0+/, '');
  if (!digits) return '0';
  const trimmed = digits.replace(/0+$/, '');
  const exponent = BigInt(match[4] || '0') - BigInt(fraction.length) + BigInt(digits.length - trimmed.length);
  return `${match[1]}${trimmed}e${exponent}`;
}

function checkNodeNumbers(node, text, pointer) {
  if (node.type === 'number') {
    const literal = text.slice(node.offset, node.offset + node.length);
    const value = Number(literal);
    if (!Number.isFinite(value) || Object.is(value, -0) || decimalIdentity(literal) !== decimalIdentity(JSON.stringify(value))) {
      throw Object.assign(new Error('A registry number cannot be restored without changing its value.'), {
        code: 'REGISTRY_NUMBER_NOT_REPRESENTABLE', status: 409, pointer
      });
    }
  }
  if (node.type === 'object') {
    const names = new Set();
    for (const property of node.children) {
      const name = property.children[0].value;
      if (names.has(name)) throw invalidRegistry();
      names.add(name);
      checkNodeNumbers(property.children[1], text, `${pointer}/${name.replace(/~/g, '~0').replace(/\//g, '~1')}`);
    }
  } else if (node.type === 'array') {
    node.children.forEach((child, index) => checkNodeNumbers(child, text, `${pointer}/${index}`));
  }
}

function parseExactRegistryBytes(bytes) {
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) throw invalidRegistry();
  let text;
  try { text = decoder.decode(bytes); } catch (_) { throw invalidRegistry(); }
  const errors = [];
  const root = parseTree(text, errors, { disallowComments: true, allowTrailingComma: false });
  if (!root || errors.length) throw invalidRegistry();
  checkNodeNumbers(root, text, '');
  return JSON.parse(text);
}

module.exports = { parseExactRegistryBytes };
