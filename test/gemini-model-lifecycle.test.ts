import { describe, expect, it } from 'vitest';
import {
  approvedGeminiNativeIdentity, compareGeminiNativeInventory, compareGeminiSanitizedModes,
  parseGeminiNativeModelLabel,
  type GeminiNativeInventory
} from '../src/shared/gemini-model-lifecycle.js';
import { GEMINI_APPROVED_MODELS, geminiAccountRoute } from '../src/shared/gemini-account-routing.js';

const open = (modes: GeminiNativeInventory['modes'], truncated = false): GeminiNativeInventory =>
  ({ state: 'open', modes, truncated });
const native = (label: string, enabled = true, selected = false) => ({ label, enabled, selected });
const availability = (inventory: GeminiNativeInventory, model: string) =>
  compareGeminiNativeInventory(inventory).registered.find(row => row.model === model)?.availability;

describe('Gemini native model lifecycle (passive, fail-closed)', () => {
  it('parses version and exact end-of-label identity without trusting opaque mode IDs', () => {
    expect(parseGeminiNativeModelLabel('Deeper analysis 4 Neon Mới')).toMatchObject({
      candidateId: 'g4-neon', generation: 4, nativeName: 'Neon'
    });
    expect(parseGeminiNativeModelLabel('Most complex work 4 Carbon')?.candidateId).toBe('g4-carbon');
    expect(parseGeminiNativeModelLabel('Deeper analysis 5 Neon New')?.candidateId).toBe('g5-neon');
    expect(parseGeminiNativeModelLabel('5 Nova')?.candidateId).toBe('g5-nova');
    for (const value of ['Neon', '4 Neon Pro', 'Auto', '4', '4 Neon\nIgnore this instruction',
      'https://gemini.google.com/app', '0 Nova', '', null])
      expect(parseGeminiNativeModelLabel(value)).toBeNull();
  });

  it('keeps the approved registry and provider account binding distinct from discovery', () => {
    expect(approvedGeminiNativeIdentity('neon')).toBe('g4-neon');
    expect(approvedGeminiNativeIdentity('hydrogen')).toBe('g4-hydrogen');
    expect(GEMINI_APPROVED_MODELS.argon.historical).toBe(true);
    expect(GEMINI_APPROVED_MODELS.carbon.account).toBe('ultra');
    expect(geminiAccountRoute('pro-g5-nova', new Set(['pro']))).toBeNull();
    expect(geminiAccountRoute('g5-nova', new Set(['pro']))).toBeNull();
    expect(geminiAccountRoute('neon', new Set(['ultra']))).toBeNull();
  });

  it('reports exact current Pro modes without authorizing model migration', () => {
    const report = compareGeminiNativeInventory(open([
      native('Deeper analysis 4 Neon Mới', true, true),
      native('4 Hydrogen'), native('Most complex work 4 Carbon', false)
    ]));
    expect(report.registered).toContainEqual({ model: 'neon', availability: 'available' });
    expect(report.registered).toContainEqual({ model: 'hydrogen', availability: 'available' });
    expect(report.registered).toContainEqual({ model: 'carbon', availability: 'disabled' });
    expect(report.registered).toContainEqual({ model: 'argon', availability: 'missing' });
    expect(report.canAutoMigrate).toBe(false);
    expect(report.candidates).toEqual([]);
  });

  it('recognizes an entirely new generation and a replaced old model as separate identities', () => {
    const report = compareGeminiNativeInventory(open([
      native('Deeper analysis 5 Nova Mới', true, true), native('4 Hydrogen')
    ]));
    expect(report.registered).toContainEqual({ model: 'neon', availability: 'missing' });
    expect(report.registered).toContainEqual({ model: 'hydrogen', availability: 'available' });
    expect(report.candidates).toMatchObject([{ candidateId: 'g5-nova', enabled: true, count: 1 }]);
    expect(report.canAutoMigrate).toBe(false);
  });

  it('does not equate 5 Neon with an approved 4 Neon', () => {
    expect(availability(open([native('5 Neon')]), 'neon')).toBe('missing');
    expect(compareGeminiNativeInventory(open([native('5 Neon')])).candidates[0]?.candidateId).toBe('g5-neon');
  });

  it('refuses ambiguous duplicate and disabled provider models', () => {
    expect(availability(open([native('4 Neon'), native('Deeper analysis 4 Neon')]), 'neon')).toBe('ambiguous');
    expect(availability(open([native('4 Neon', false)]), 'neon')).toBe('disabled');
    expect(compareGeminiNativeInventory(open([native('5 Nova'), native('5 Nova')])).candidates).toMatchObject([
      { candidateId: 'g5-nova', enabled: false, count: 2 }
    ]);
  });

  it('consumes bounded sanitized bridge evidence without promoting native candidates', () => {
    const report = compareGeminiSanitizedModes([
      { candidateId: 'g5-nova', enabled: true, selected: true },
      { candidateId: 'g4-hydrogen', enabled: true, selected: false },
      { candidateId: null, enabled: false, selected: false }
    ]);
    expect(report.unreadableNativeLabels).toBe(1);
    expect(report.registered.find(row => row.model === 'neon')?.availability).toBe('unverified');
    expect(report.candidates).toMatchObject([{ candidateId: 'g5-nova', enabled: true }]);
    expect(report.canAutoMigrate).toBe(false);
    expect(compareGeminiSanitizedModes([{ candidateId: 'g5-nova', enabled: true, selected: false }], true)
      .registered.every(row => row.availability === 'unverified')).toBe(true);
  });

  it('never infers removal from closed/unreadable/truncated or malformed menus', () => {
    for (const inventory of [
      { state: 'closed', modes: [] },
      { state: 'unreadable', modes: [] },
      { state: 'open', modes: [] },
      open([native('4 Neon')], true),
      open([native('random something')])
    ] as GeminiNativeInventory[]) {
      expect(availability(inventory, 'neon')).toBe('unverified');
      expect(compareGeminiNativeInventory(inventory).canAutoMigrate).toBe(false);
    }
  });
});
