import { describe, expect, it } from 'vitest';
import { geminiAccountRoute, requiredGeminiAccount } from '../src/shared/gemini-account-routing.js';

describe('Gemini Web account routing', () => {
  it('uses Pro for Neon/Hydrogen (and historical Argon), separate Ultra for Carbon', () => {
    const both = new Set(['pro', 'ultra'] as const);
    expect(geminiAccountRoute('argon', both)).toEqual({ model: 'argon', account: 'pro' });
    expect(geminiAccountRoute('neon', both)).toEqual({ model: 'neon', account: 'pro' });
    expect(geminiAccountRoute('hydrogen', both)).toEqual({ model: 'hydrogen', account: 'pro' });
    expect(geminiAccountRoute('carbon', both)).toEqual({ model: 'carbon', account: 'ultra' });
    expect(requiredGeminiAccount('carbon')).toBe('ultra');
  });

  it('never silently uses Pro for Carbon or Ultra for an unavailable Pro worker', () => {
    expect(geminiAccountRoute('carbon', new Set(['pro' as const]))).toBeNull();
    expect(geminiAccountRoute('argon', new Set(['ultra' as const]))).toBeNull();
    expect(geminiAccountRoute('neon', new Set(['ultra' as const]))).toBeNull();
    expect(geminiAccountRoute('hydrogen', new Set())).toBeNull();
  });

  it('rejects unknown model/Auto aliases before touching a browser', () => {
    for (const wrong of ['auto', 'flash', 'pro', 'Carbon', null, undefined, '', 'carbon-ultra'])
      expect(geminiAccountRoute(wrong, new Set(['pro', 'ultra'] as const))).toBeNull();
  });
});
