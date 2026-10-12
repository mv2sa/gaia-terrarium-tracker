'use strict';

const fs = require('fs');
const gate = require('../scripts/check-resident-consumers');

describe('resident consumer boundary gate', () => {
  const row = { file: 'lib/example.js', symbol: 'consume', time_semantics: 'current', classification: 'read', applicability: 'current_active_required', store: 'observation JSONL', status: 'pending', contract: 'Typed not_applicable when empty.' };
  const manifest = consumers => ({ schema_version: 1, required_boundaries: consumers.filter(item => item.status === 'pending').map(gate.boundaryId), consumers });

  test('requires exact schema, contracts, reasons, and required pending rows', () => {
    expect(() => gate.validateManifest({ schema_version: 2, consumers: [], required_boundaries: [] })).toThrow();
    expect(() => gate.validateManifest(manifest([{ ...row, applicability: 'anything' }]))).toThrow(/invalid contract/);
    expect(() => gate.validateManifest({ ...manifest([{ ...row, status: 'a2' }]), required_boundaries: [] })).toThrow(/requires reason/);
    expect(() => gate.validateManifest({ ...manifest([row]), required_boundaries: [] })).toThrow(/pending consumer must be required/);
  });

  test('checks both manifest-to-code drift and A1 completion', () => {
    const text = JSON.stringify(manifest([row]));
    const readFile = file => file === 'manifest' ? text : 'function consume() {}';
    expect(gate.check({ manifestPath: 'manifest', readFile }).ok).toBe(true);
    expect(gate.check({ manifestPath: 'manifest', readFile, complete: true }).pending).toHaveLength(1);
    expect(gate.check({ manifestPath: 'manifest', readFile: file => file === 'manifest' ? text : (() => { throw new Error('gone'); })() }).stale).toHaveLength(1);
  });

  test('finds stable JavaScript and Python boundaries', () => {
    expect(gate.symbolPattern('consume', '.js').test('async function consume(value) {}')).toBe(true);
    expect(gate.symbolPattern('consume', '.js').test('  consume(value) { return value; }')).toBe(true);
    expect(gate.symbolPattern('consume', '.py').test('def consume(value):')).toBe(true);
  });

  test('the repository manifest contains canonical boundaries and passes structural mode', () => {
    const value = gate.readManifest();
    expect(value.required_boundaries).toEqual(['lib/services/diagnostic.js#contextDump']);
    expect(value.consumers.filter(item => item.classification === 'cache')).toEqual([]);
    expect(gate.check({ readFile: file => fs.readFileSync(file, 'utf8') }).ok).toBe(true);
    expect(gate.check({ readFile: file => fs.readFileSync(file, 'utf8'), complete: true }).ok).toBe(true);
  });
});
