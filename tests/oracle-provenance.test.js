'use strict';

const {
  normalizeGenerationProvenance,
  provenanceForResult,
  provenanceFields
} = require('../lib/llm/provenance');

describe('Oracle generation provenance', () => {
  test('normalizes only registry-backed LLM metadata with the original timestamp', () => {
    expect(normalizeGenerationProvenance({
      source: 'llm',
      provider: 'gemini',
      model: 'gemini-flash-latest',
      modeId: 'gemini:gemini-flash-latest',
      task: 'report',
      generated_at: '2026-07-11T16:00:00.000Z'
    })).toEqual({
      generation_source: 'llm',
      oracle_provider: {
        id: 'gemini',
        label: 'Google Gemini',
        model: 'gemini-flash-latest',
        modeId: 'gemini:gemini-flash-latest',
        task: 'report',
        generated_at: '2026-07-11T16:00:00.000Z'
      }
    });
  });

  test('handles deterministic, safety, malformed, and result metadata without trusting labels', () => {
    expect(normalizeGenerationProvenance({
      generation_source: 'cv_only_deterministic',
      provider: 'not-used',
      safety_outcome: 'partial_safety_fallback'
    })).toEqual({
      generation_source: 'cv_only_deterministic',
      safety_outcome: 'partial_safety_fallback'
    });
    expect(normalizeGenerationProvenance({ source: 'llm', provider: 'unknown', model: 'x', task: 'report' })).toBeNull();
    expect(normalizeGenerationProvenance({ source: 'other' })).toBeNull();
    expect(normalizeGenerationProvenance({
      generation_source: 'demo_simulator',
      provider: 'not-used',
      safety_outcome: 'partial_safety_fallback'
    })).toEqual({
      generation_source: 'demo_simulator',
      demo: true,
      safety_outcome: 'partial_safety_fallback'
    });
    expect(provenanceForResult({
      provider: 'copilot-cli',
      model: 'gpt-5.5',
      modeId: 'copilot-gpt-5.5-high'
    }, { task: 'diagnostic', now: () => '2026-07-11T17:00:00.000Z' }))
      .toMatchObject({ generation_source: 'llm', oracle_provider: { id: 'copilot-cli', task: 'diagnostic' } });
    expect(provenanceForResult({
      modeId: 'agy-gemini-3.5-flash-high',
      mode: { provider: 'agy', model: 'Gemini 3.5 Flash (High)' },
      task: 'vision'
    })).toMatchObject({ oracle_provider: { id: 'agy-cli', modeId: 'agy-gemini-3.5-flash-high' } });
  });

  test('normalizes stored result metadata, legacy modes, and safe optional fields', () => {
    expect(normalizeGenerationProvenance({
      source: 'llm',
      mode_id: 'copilot-gpt-5.5-high',
      task: 'report',
      safetyOutcome: 'response_rejected_safety_guidelines'
    }, { now: () => '2026-07-11T18:00:00.000Z' })).toMatchObject({
      oracle_provider: {
        id: 'copilot-cli',
        model: 'gpt-5.5',
        modeId: 'copilot-gpt-5.5-high',
        generated_at: '2026-07-11T18:00:00.000Z'
      },
      safety_outcome: 'response_rejected_safety_guidelines'
    });
    expect(provenanceFields({
      generation_source: 'llm',
      oracle_provider: {
        id: 'gemini',
        model: 'gemini-flash-latest',
        task: 'report',
        generated_at: '2026-07-11T18:30:00.000Z'
      }
    })).toMatchObject({ oracle_provider: { id: 'gemini', label: 'Google Gemini' } });
    expect(provenanceFields({ generation_source: 'cv_only_deterministic' }))
      .toEqual({ generation_source: 'cv_only_deterministic' });
    expect(provenanceFields({ generation_source: 'demo_simulator' }))
      .toEqual({ generation_source: 'demo_simulator', demo: true });
    expect(provenanceFields({
      oracle_provider: { id: 'unknown', model: 'x', task: 'report' }
    })).toEqual({});
    expect(provenanceFields({ provider: 'unknown' })).toEqual({});
    const generatedNow = normalizeGenerationProvenance({
      source: 'llm',
      provider: 'gemini',
      model: 'model',
      task: 'report',
      safety_outcome: 'not-a-safety-outcome'
    });
    expect(generatedNow).toMatchObject({
      oracle_provider: { id: 'gemini', model: 'model', task: 'report' }
    });
    expect(generatedNow.oracle_provider.modeId).toBeUndefined();
    expect(normalizeGenerationProvenance()).toBeNull();
    expect(provenanceForResult()).toBeNull();
    expect(provenanceFields()).toEqual({});
  });
});
