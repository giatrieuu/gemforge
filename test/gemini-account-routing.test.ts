import { describe, expect, it } from 'vitest';
import {
  geminiAccountRoute,
  geminiWorkerModel,
  requiredGeminiAccount
} from '../src/shared/gemini-account-routing.js';
import type { GeminiCatalogModelOption, GeminiModelCatalog } from '../src/shared/gemini-models.js';

const catalogWithDiscovered: GeminiModelCatalog = {
  state: 'ready',
  requestedAt: null,
  observedAt: 1_700_000_000_000,
  models: [
    {
      id: 'neon',
      candidateId: 'g4-neon',
      modeId: 'm-neon',
      label: '4 Neon',
      generation: 4,
      nativeName: 'Neon',
      accountTier: 'pro',
      supportsThinking: true,
      efforts: ['low', 'medium', 'high'],
      status: 'retired',
      observedAt: 1_700_000_000_000
    },
    {
      id: 'pro-g5-oxygen',
      candidateId: 'g5-oxygen',
      modeId: 'm-ox',
      label: '5 Oxygen',
      generation: 5,
      nativeName: 'Oxygen',
      accountTier: 'pro',
      supportsThinking: true,
      efforts: ['low', 'medium', 'high'],
      status: 'available',
      observedAt: 1_700_000_000_000
    },
    {
      id: 'pro-ng-flash',
      candidateId: 'ng-flash',
      modeId: 'm-flash',
      label: 'Flash',
      generation: null,
      nativeName: 'Flash',
      accountTier: 'pro',
      supportsThinking: true,
      efforts: ['low', 'medium', 'high'],
      status: 'disabled',
      observedAt: 1_700_000_000_000
    },
    {
      id: 'ultra-g5-carbon',
      candidateId: 'g5-carbon',
      modeId: 'm-u-carbon',
      label: '5 Carbon',
      generation: 5,
      nativeName: 'Carbon',
      accountTier: 'ultra',
      supportsThinking: true,
      efforts: ['low', 'medium', 'high'],
      status: 'available',
      observedAt: 1_700_000_000_000
    }
  ]
};

describe('Gemini Web account routing', () => {
  it('uses Pro for Neon/Hydrogen (and historical Argon), separate Ultra for Carbon when catalog omitted', () => {
    const both = new Set(['pro', 'ultra'] as const);
    expect(geminiAccountRoute('argon', both)).toEqual({ model: 'argon', account: 'pro' });
    expect(geminiAccountRoute('neon', both)).toEqual({ model: 'neon', account: 'pro' });
    expect(geminiAccountRoute('hydrogen', both)).toEqual({ model: 'hydrogen', account: 'pro' });
    expect(geminiAccountRoute('carbon', both)).toEqual({ model: 'carbon', account: 'ultra' });
    expect(requiredGeminiAccount('carbon')).toBe('ultra');
    expect(requiredGeminiAccount('neon')).toBe('pro');
  });

  it('admits smart role aliases (gemini-flagship, gemini-fast) with clean tier routing', () => {
    const both = new Set(['pro', 'ultra'] as const);
    const proOnly = new Set(['pro'] as const);
    const ultraOnly = new Set(['ultra'] as const);

    expect(geminiWorkerModel('gemini-flagship')).toBe(true);
    expect(geminiWorkerModel('gemini-fast')).toBe(true);
    expect(requiredGeminiAccount('gemini-flagship')).toBe('pro');
    expect(requiredGeminiAccount('gemini-fast')).toBe('pro');

    expect(geminiAccountRoute('gemini-flagship', both)).toEqual({ model: 'gemini-flagship', account: 'pro' });
    expect(geminiAccountRoute('gemini-fast', proOnly)).toEqual({ model: 'gemini-fast', account: 'pro' });
    expect(geminiAccountRoute('gemini-flagship', ultraOnly)).toEqual({ model: 'gemini-flagship', account: 'ultra' });
    expect(geminiAccountRoute('gemini-flagship', new Set())).toBeNull();
  });

  it('admits active discovered models in GeminiModelCatalog while rejecting retired, disabled, or unverified IDs', () => {
    const both = new Set(['pro', 'ultra'] as const);
    const proOnly = new Set(['pro'] as const);
    const ultraOnly = new Set(['ultra'] as const);

    // Without catalog, dynamic IDs are not blindly admitted.
    expect(geminiWorkerModel('pro-g5-oxygen')).toBe(false);
    expect(geminiAccountRoute('pro-g5-oxygen', proOnly)).toBeNull();

    // With catalog, active discovered models are admitted on their exact tier only.
    expect(geminiWorkerModel('pro-g5-oxygen', catalogWithDiscovered)).toBe(true);
    expect(requiredGeminiAccount('pro-g5-oxygen', catalogWithDiscovered)).toBe('pro');
    expect(geminiAccountRoute('pro-g5-oxygen', proOnly, catalogWithDiscovered)).toEqual({
      model: 'pro-g5-oxygen',
      account: 'pro'
    });
    expect(geminiAccountRoute('pro-g5-oxygen', ultraOnly, catalogWithDiscovered)).toBeNull();

    expect(geminiWorkerModel('ultra-g5-carbon', catalogWithDiscovered)).toBe(true);
    expect(requiredGeminiAccount('ultra-g5-carbon', catalogWithDiscovered)).toBe('ultra');
    expect(geminiAccountRoute('ultra-g5-carbon', both, catalogWithDiscovered)).toEqual({
      model: 'ultra-g5-carbon',
      account: 'ultra'
    });
    expect(geminiAccountRoute('ultra-g5-carbon', proOnly, catalogWithDiscovered)).toBeNull();

    // Disabled or retired non-legacy discovered models are rejected.
    expect(geminiWorkerModel('pro-ng-flash', catalogWithDiscovered)).toBe(false);
    expect(geminiAccountRoute('pro-ng-flash', both, catalogWithDiscovered)).toBeNull();

    // Legacy IDs remain backward-compatible for historical replay.
    expect(geminiWorkerModel('neon', catalogWithDiscovered)).toBe(true);
    expect(geminiWorkerModel('argon', catalogWithDiscovered)).toBe(true);
  });

  it('routes role aliases only to tiers that actually offer an active model in the catalog', () => {
    const ultraOnlyActive: GeminiCatalogModelOption[] = [
      {
        id: 'neon',
        candidateId: 'g4-neon',
        modeId: null,
        label: '4 Neon',
        generation: 4,
        nativeName: 'Neon',
        accountTier: 'pro',
        supportsThinking: true,
        efforts: ['low', 'medium', 'high'],
        status: 'retired',
        observedAt: 1_700_000_000_000
      },
      {
        id: 'carbon',
        candidateId: 'g4-carbon',
        modeId: 'm-carbon',
        label: '4 Carbon',
        generation: 4,
        nativeName: 'Carbon',
        accountTier: 'ultra',
        supportsThinking: true,
        efforts: ['low', 'medium', 'high'],
        status: 'available',
        observedAt: 1_700_000_000_000
      }
    ];
    expect(requiredGeminiAccount('gemini-flagship', ultraOnlyActive)).toBe('ultra');
    expect(geminiAccountRoute('gemini-flagship', new Set(['pro'] as const), ultraOnlyActive)).toBeNull();
    expect(geminiAccountRoute('gemini-flagship', new Set(['pro', 'ultra'] as const), ultraOnlyActive)).toEqual({
      model: 'gemini-flagship',
      account: 'ultra'
    });
  });

  it('never silently uses Pro for Carbon or Ultra for an unavailable Pro worker', () => {
    expect(geminiAccountRoute('carbon', new Set(['pro' as const]))).toBeNull();
    expect(geminiAccountRoute('argon', new Set(['ultra' as const]))).toBeNull();
    expect(geminiAccountRoute('neon', new Set(['ultra' as const]))).toBeNull();
    expect(geminiAccountRoute('hydrogen', new Set())).toBeNull();
  });

  it('rejects unknown model/Auto aliases before touching a browser', () => {
    for (const wrong of ['auto', 'flash', 'pro', 'Carbon', null, undefined, '', 'carbon-ultra']) {
      expect(geminiAccountRoute(wrong, new Set(['pro', 'ultra'] as const))).toBeNull();
    }
  });
});
