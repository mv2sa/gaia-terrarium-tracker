'use strict';

function leadingSpaces(line) {
  let count = 0;
  while (count < line.length && line[count] === ' ') count++;
  return count;
}

// Strips shell and YAML comments (# ...) while preserving quoted strings.
function stripComments(text) {
  if (typeof text !== 'string') return '';
  let result = '';
  let inSingle = false;
  let inDouble = false;
  let inComment = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inComment) {
      if (ch === '\n') { inComment = false; result += '\n'; }
      continue;
    }
    if (escaped) { result += ch; escaped = false; continue; }
    if (ch === '\\' && !inSingle) { escaped = true; result += ch; continue; }
    if (ch === "'" && !inDouble) { inSingle = !inSingle; result += ch; continue; }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; result += ch; continue; }
    if (ch === '#' && !inSingle && !inDouble) { inComment = true; continue; }
    result += ch;
  }
  return result;
}

// Slices line continuations (\ + newline) to resolve multi-line shell statements.
function spliceLineContinuations(text) {
  if (typeof text !== 'string') return '';
  let result = '';
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" && !inDouble) { inSingle = !inSingle; result += ch; continue; }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; result += ch; continue; }
    if (ch === '\\' && !inSingle) {
      let j = i + 1;
      while (j < text.length && (text[j] === ' ' || text[j] === '\t' || text[j] === '\r')) j++;
      if (j < text.length && text[j] === '\n') {
        i = j;
        result += ' ';
        continue;
      }
    }
    result += ch;
  }
  return result;
}

// Tokenizes a shell command string into discrete argument words.
function tokenizeShellWords(commandStr) {
  if (typeof commandStr !== 'string') return [];
  const tokens = [];
  let currentToken = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < commandStr.length; i++) {
    const ch = commandStr[i];
    if (escaped) { currentToken += ch; escaped = false; continue; }
    if (ch === '\\' && !inSingle) { escaped = true; continue; }
    if (ch === "'" && !inDouble) { inSingle = !inSingle; continue; }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; continue; }
    if (/\s/.test(ch) && !inSingle && !inDouble) {
      if (currentToken.length > 0) { tokens.push(currentToken); currentToken = ''; }
      continue;
    }
    currentToken += ch;
  }

  if (currentToken.length > 0) tokens.push(currentToken);
  return tokens;
}

// Splits shell text into logical command statements on command separators.
function splitShellStatements(cleanText) {
  const statements = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let parenDepth = 0;
  let braceDepth = 0;
  let escaped = false;

  for (let i = 0; i < cleanText.length; i++) {
    const ch = cleanText[i];
    if (escaped) { current += ch; escaped = false; continue; }
    if (ch === '\\' && !inSingle) { escaped = true; current += ch; continue; }
    if (ch === "'" && !inDouble) { inSingle = !inSingle; current += ch; continue; }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; current += ch; continue; }
    if (!inSingle && !inDouble) {
      if (ch === '(') { parenDepth++; current += ch; continue; }
      if (ch === ')' && parenDepth > 0) { parenDepth--; current += ch; continue; }
      if (ch === '{') { braceDepth++; current += ch; continue; }
      if (ch === '}' && braceDepth > 0) { braceDepth--; current += ch; continue; }

      if (parenDepth === 0 && braceDepth === 0) {
        if (ch === '\n' || ch === ';') {
          if (current.trim()) statements.push(current.trim());
          current = '';
          continue;
        }
        if (ch === '&' || ch === '|') {
          const next = cleanText[i + 1];
          if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) i++;
          if (current.trim()) statements.push(current.trim());
          current = '';
          continue;
        }
      }
    }
    current += ch;
  }

  if (current.trim()) statements.push(current.trim());
  return statements;
}

// Extracts top-level and nested command statements from shell code.
function extractAllShellStatements(scriptText) {
  const clean = spliceLineContinuations(stripComments(scriptText));
  const topStatements = splitShellStatements(clean);
  const allStatements = [];

  function processStatement(stmt) {
    if (!stmt || !stmt.trim()) return;
    allStatements.push(stmt.trim());

    const subRegex = /\$\(([\s\S]*?)\)|`([\s\S]*?)`/g;
    let subMatch;
    while ((subMatch = subRegex.exec(stmt)) !== null) {
      const inner = subMatch[1] || subMatch[2];
      if (inner && inner.trim()) {
        for (const s of splitShellStatements(inner)) processStatement(s);
      }
    }

    const trapMatch = /trap\s+['"]([\s\S]*?)['"]\s+([A-Za-z0-9_-]+)/.exec(stmt);
    if (trapMatch && trapMatch[1]) {
      for (const s of splitShellStatements(trapMatch[1])) processStatement(s);
    }
  }

  for (const s of topStatements) processStatement(s);
  return allStatements;
}

module.exports = {
  leadingSpaces,
  stripComments,
  spliceLineContinuations,
  tokenizeShellWords,
  splitShellStatements,
  extractAllShellStatements
};
