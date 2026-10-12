'use strict';

const { parseTree } = require('jsonc-parser');

const TERRARIUM_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function checkNoDuplicateKeys(node) {
  if (node.type === 'object') {
    const seenKeys = new Set();
    for (const propNode of node.children) {
      const key = propNode.children[0].value;
      if (seenKeys.has(key)) {
        const err = new Error(`Duplicate object key "${key}".`);
        err.code = 'BACKUP_SELECTION_INVALID_REGISTRY';
        throw err;
      }
      seenKeys.add(key);
      checkNoDuplicateKeys(propNode.children[1]);
    }
  } else if (node.type === 'array') {
    for (const child of node.children) {
      checkNoDuplicateKeys(child);
    }
  }
}

function validateAndParseRegistryBytes(registryBytes) {
  if (!Buffer.isBuffer(registryBytes) && !(registryBytes instanceof Uint8Array)) {
    const err = new Error('registryBytes must be a Buffer or Uint8Array.');
    err.code = 'BACKUP_SELECTION_INVALID_REGISTRY';
    throw err;
  }

  let text;
  try {
    text = fatalUtf8Decoder.decode(registryBytes);
  } catch (_) {
    const err = new Error('registryBytes is not valid UTF-8.');
    err.code = 'BACKUP_SELECTION_INVALID_REGISTRY';
    throw err;
  }

  const parseErrors = [];
  const rootNode = parseTree(text, parseErrors, {
    disallowComments: true,
    allowTrailingComma: false,
    allowEmptyContent: false
  });

  if (parseErrors.length > 0 || !rootNode || rootNode.type !== 'object') {
    const err = new Error('registryBytes is not a valid JSON object.');
    err.code = 'BACKUP_SELECTION_INVALID_REGISTRY';
    throw err;
  }

  checkNoDuplicateKeys(rootNode);

  return { text, rootNode };
}

function inspectRegistryNodes(rootNode) {
  let terrariumsPropNode = null;
  let defaultTerrariumId = null;
  const unknownTopLevelProps = [];

  for (const propNode of rootNode.children) {
    const key = propNode.children[0].value;
    if (key === 'terrariums') {
      terrariumsPropNode = propNode;
    } else if (key === 'default_terrarium') {
      const valNode = propNode.children[1];
      if (valNode.type === 'string') {
        defaultTerrariumId = valNode.value;
      } else if (valNode.type === 'null') {
        defaultTerrariumId = null;
      } else {
        const err = new Error('default_terrarium must be a string or null.');
        err.code = 'BACKUP_SELECTION_INVALID_REGISTRY';
        throw err;
      }
    } else {
      unknownTopLevelProps.push(key);
    }
  }

  if (!terrariumsPropNode || terrariumsPropNode.children[1].type !== 'array') {
    const err = new Error('Registry must contain a "terrariums" array.');
    err.code = 'BACKUP_SELECTION_INVALID_REGISTRY';
    throw err;
  }

  const elementNodes = terrariumsPropNode.children[1].children;
  const availableMap = new Map();
  const entries = [];

  for (let i = 0; i < elementNodes.length; i++) {
    const elNode = elementNodes[i];
    if (elNode.type !== 'object') {
      const err = new Error(`Registry terrarium entry at index ${i} must be an object.`);
      err.code = 'BACKUP_SELECTION_INVALID_REGISTRY';
      throw err;
    }
    let idValue = null;
    for (const entryProp of elNode.children) {
      if (entryProp.children[0].value === 'id') {
        if (entryProp.children[1].type === 'string') {
          idValue = entryProp.children[1].value;
        }
        break;
      }
    }
    if (typeof idValue !== 'string' || !TERRARIUM_ID_PATTERN.test(idValue)) {
      const err = new Error(`Registry terrarium entry at index ${i} has invalid or missing id.`);
      err.code = 'BACKUP_SELECTION_INVALID_REGISTRY';
      throw err;
    }
    if (availableMap.has(idValue)) {
      const err = new Error(`Registry contains duplicate terrarium id "${idValue}".`);
      err.code = 'BACKUP_SELECTION_INVALID_REGISTRY';
      throw err;
    }
    availableMap.set(idValue, elNode);
    entries.push({ id: idValue, node: elNode });
  }

  return { availableMap, entries, defaultTerrariumId, unknownTopLevelProps };
}

function validateSelectedIds(selectedIds, availableMap) {
  if (!Array.isArray(selectedIds) && !(selectedIds instanceof Set)) {
    const err = new Error('selectedIds must be an array or Set of terrarium IDs.');
    err.code = 'BACKUP_SELECTION_INVALID_TERRARIUMS';
    throw err;
  }

  const idList = Array.isArray(selectedIds) ? selectedIds : [...selectedIds];
  if (idList.length === 0) {
    const err = new Error('selectedIds must not be empty.');
    err.code = 'BACKUP_SELECTION_EMPTY_TERRARIUMS';
    throw err;
  }

  const selectedSet = new Set();
  for (let i = 0; i < idList.length; i++) {
    const id = idList[i];
    if (typeof id !== 'string' || !TERRARIUM_ID_PATTERN.test(id)) {
      const err = new Error(`Invalid terrarium id at index ${i}: "${id}".`);
      err.code = 'BACKUP_SELECTION_INVALID_TERRARIUM_ID';
      throw err;
    }
    if (selectedSet.has(id)) {
      const err = new Error(`Duplicate selected terrarium id: "${id}".`);
      err.code = 'BACKUP_SELECTION_DUPLICATE_TERRARIUM_ID';
      throw err;
    }
    if (!availableMap.has(id)) {
      const err = new Error(`Unknown selected terrarium id: "${id}".`);
      err.code = 'BACKUP_SELECTION_UNKNOWN_TERRARIUM_ID';
      throw err;
    }
    selectedSet.add(id);
  }

  return selectedSet;
}

function emitSubsetJson(text, entries, selectedSet, defaultTerrariumId) {
  const selectedSlices = [];
  for (const entry of entries) {
    if (selectedSet.has(entry.id)) {
      selectedSlices.push(text.slice(entry.node.offset, entry.node.offset + entry.node.length));
    }
  }

  const includeDefault = Boolean(defaultTerrariumId && selectedSet.has(defaultTerrariumId));
  let output = '{\n';
  if (includeDefault) {
    output += `  "default_terrarium": ${JSON.stringify(defaultTerrariumId)},\n`;
  }
  output += '  "terrariums": [\n';
  output += selectedSlices.map(s => `    ${s}`).join(',\n');
  output += '\n  ]\n}';

  return Buffer.from(output, 'utf8');
}

function buildRegistrySubsetBytes(registryBytes, selectedIds) {
  const { text, rootNode } = validateAndParseRegistryBytes(registryBytes);
  const { availableMap, entries, defaultTerrariumId, unknownTopLevelProps } = inspectRegistryNodes(rootNode);
  const selectedSet = validateSelectedIds(selectedIds, availableMap);

  // When all registered terrariums are selected, return the original raw bytes verbatim.
  if (selectedSet.size === availableMap.size) {
    return Buffer.from(registryBytes);
  }

  // For partial selection, reject any unknown top-level keys.
  if (unknownTopLevelProps.length > 0) {
    const err = new Error(`Registry contains unknown top-level field "${unknownTopLevelProps[0]}" for partial selection.`);
    err.code = 'REGISTRY_SUBSET_UNKNOWN_FIELD';
    throw err;
  }

  return emitSubsetJson(text, entries, selectedSet, defaultTerrariumId);
}

module.exports = {
  buildRegistrySubsetBytes
};
