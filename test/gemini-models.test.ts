import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defaultGeminiCatalogModels,
  geminiModelDisplayLabel,
  geminiSlotCapabilities,
  normalizeGeminiSuccessorMap,
  resolveGeminiModel
} from '../src/shared/gemini-models.js';
import {
  configureGeminiModelDiscovery,
  getGeminiDomRules,
  getGeminiModels,
  MAX_GEMINI_DOM_RULES_BYTES,
  observeGeminiModels,
  pendingGeminiModelRequest,
  requestGeminiModels,
  resetGeminiModelsForTests,
  restoreGeminiModels,
  startGeminiModelDiscovery
} from '../src/main/gemini-models.js';
import { DIR_LINK, makeTempDir, removeTempDir } from './helpers.js';

const durableStore = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('../src/main/durable.js', () => ({
  readDurable: async (name: string) => (name === 'gemini-models' ? durableStore.value : null),
  writeDurableSoon: (name: string, value: unknown) => {
    if (name === 'gemini-models') durableStore.value = structuredClone(value);
  }
}));

let tempDir: string | null = null;

beforeEach(() => {
  resetGeminiModelsForTests();
  durableStore.value = null;
  vi.useFakeTimers();
});

afterEach(async () => {
  vi.useRealTimers();
  if (tempDir) {
    await removeTempDir(tempDir);
    tempDir = null;
  }
});

describe('Gemini dynamic model catalog & slot-partitioned discovery', () => {
  it.each(['pro', 'ultra', 'education'] as const)('keeps %s picker evidence slot-specific and provider entitlement unknown', (tier) => {
    const a = 'slot-aaaaaaaaaaaaaaaa', b = 'slot-bbbbbbbbbbbbbbbb';
    const label = tier === 'ultra' ? '4 Carbon' : '4 Neon';
    expect(observeGeminiModels({ ok: true, modes: [{ label, modeId: 'a-mode', enabled: true, efforts: ['high'] }] },
      { slotId: a, accountTier: tier, passive: true })).toBe(true);
    expect(observeGeminiModels({ ok: true, modes: [{ label, modeId: 'b-mode', enabled: true, efforts: ['low'] }] },
      { slotId: b, accountTier: tier, passive: true })).toBe(true);
    const catalog = getGeminiModels();
    expect(geminiSlotCapabilities(catalog, a, tier)).toMatchObject({
      models: expect.arrayContaining([expect.objectContaining({ modeId: 'a-mode', efforts: ['high'], supportsThinking: null })]),
      contextWindowTokens: null, maxOutputTokens: null, composerLimitChars: null, uploadLimitBytes: null, quota: null
    });
    expect(geminiSlotCapabilities(catalog, b, tier).models).toEqual(expect.arrayContaining([expect.objectContaining({ modeId: 'b-mode', efforts: ['low'] })]));
    expect(geminiSlotCapabilities(catalog, a, tier).models.filter(model => model.status === 'available')).toHaveLength(1);
    expect(geminiSlotCapabilities(catalog, b, tier).models.filter(model => model.status === 'available')).toHaveLength(1);
    expect(geminiSlotCapabilities(catalog, 'unobserved', tier).models).toEqual([]);
    expect(resolveGeminiModel('gemini-flagship', catalog, { activeTier: tier, slotId: a })?.efforts).toEqual(['high']);
  });
  it('discovers Education Neon only for the authenticated student slot and preserves per-slot effort', async () => {
    const first = 'slot-eeeeeeeeeeeeeeee';
    const second = 'slot-ffffffffffffffff';
    const options = { activeTier: 'education' as const, slotId: first };
    const observation = { ok: true, modes: [{ modeId: 'edu-neon', label: '4 Neon', enabled: true, efforts: ['high'] }] };
    expect(resolveGeminiModel('gemini-flagship', getGeminiModels(), options)).toBeNull();
    expect(observeGeminiModels({ ...observation, accountTier: 'education', slotId: first })).toBe(false);
    expect(observeGeminiModels(observation, { slotId: first, accountTier: 'education', passive: true })).toBe(true);
    expect(resolveGeminiModel('gemini-flagship', getGeminiModels(), options)).toMatchObject({
      id: 'education-g4-neon', accountTier: 'education', modeId: 'edu-neon', efforts: ['high']
    });
    expect(resolveGeminiModel('neon', getGeminiModels(), options)).toBeNull();
    expect(resolveGeminiModel('education-g4-neon', getGeminiModels(), { ...options, slotId: second })).toBeNull();
    expect(observeGeminiModels({ ok: true, modes: [{ modeId: 'edu-other-neon', label: '4 Neon', enabled: true, efforts: ['low'] }] },
      { slotId: second, accountTier: 'education', passive: true })).toBe(true);
    expect(resolveGeminiModel('education-g4-neon', getGeminiModels(), options)).toMatchObject({ modeId: 'edu-neon', efforts: ['high'] });
    expect(resolveGeminiModel('education-g4-neon', getGeminiModels(), { ...options, slotId: second })).toMatchObject({ modeId: 'edu-other-neon', efforts: ['low'] });
    expect(resolveGeminiModel('education-g4-neon', getGeminiModels(), { activeTier: 'pro' })).toBeNull();
    expect(observeGeminiModels({ ok: true, modes: [{ label: '4 Neon', enabled: false }] },
      { slotId: first, accountTier: 'education', passive: true })).toBe(true);
    expect(resolveGeminiModel('education-g4-neon', getGeminiModels(), options)).toBeNull();
    expect(resolveGeminiModel('neon', getGeminiModels(), { activeTier: 'pro' })?.id).toBe('neon');
    resetGeminiModelsForTests();
    await restoreGeminiModels();
    expect(resolveGeminiModel('education-g4-neon', getGeminiModels(), { ...options, slotId: second })).toMatchObject({ modeId: 'edu-other-neon', efforts: ['low'] });
  });

  it('seeds cold-start defaults from GEMINI_APPROVED_MODELS with historical Argon retired', () => {
    const initial = getGeminiModels();
    expect(initial.state).toBe('unknown');
    expect(initial.observedAt).toBeNull();
    expect(initial.models.map(m => ({ id: m.id, tier: m.accountTier, status: m.status, seeded: m.seeded }))).toEqual([
      { id: 'neon', tier: 'pro', status: 'available', seeded: true },
      { id: 'hydrogen', tier: 'pro', status: 'available', seeded: true },
      { id: 'argon', tier: 'pro', status: 'retired', seeded: true },
      { id: 'carbon', tier: 'ultra', status: 'available', seeded: true }
    ]);

    expect(resolveGeminiModel('gemini-flagship', initial)?.id).toBe('neon');
    expect(resolveGeminiModel('gemini-fast', initial)?.id).toBe('hydrogen');
    expect(resolveGeminiModel('gemini-flagship', initial, { activeTier: 'ultra' })?.id).toBe('carbon');
  });

  it('discovers 5 Oxygen Mới and generation-less Oxygen, retiring missing Pro modes only on that slot', () => {
    // 1. Discover Ultra slot first -> Carbon observed, Pro models remain untouched.
    expect(
      observeGeminiModels(
        {
          ok: true,
          truncated: false,
          modes: [{ modeId: 'dom-carbon-4', label: 'Most complex work 4 Carbon', enabled: true, selected: true }]
        },
        { slotId: 'slot-ultra-1', accountTier: 'ultra', passive: true }
      )
    ).toBe(true);

    expect(getGeminiModels().models.find(m => m.id === 'neon')?.status).toBe('available');
    expect(getGeminiModels().models.find(m => m.id === 'carbon')).toMatchObject({
      status: 'available',
      modeId: 'dom-carbon-4',
      seeded: false
    });

    // 2. Discover Pro slot #1 where Google replaced 4 Neon with 5 Oxygen Mới.
    requestGeminiModels(true, 'slot-pro-1');
    const pending = pendingGeminiModelRequest()!;
    expect(pending.slotId).toBe('slot-pro-1');

    expect(
      observeGeminiModels(
        {
          nonce: pending.nonce,
          ok: true,
          truncated: false,
          modes: [
            { modeId: 'dom-oxygen-5', label: '5 Oxygen Mới', enabled: true, selected: true },
            { modeId: 'dom-hydrogen-4', label: '4 Hydrogen', enabled: true, selected: false }
          ]
        },
        { slotId: 'slot-pro-1', accountTier: 'pro' }
      )
    ).toBe(true);

    expect(pendingGeminiModelRequest()).toBeNull();
    const afterNumbered = getGeminiModels();
    expect(afterNumbered.state).toBe('ready');
    expect(afterNumbered.models.find(m => m.id === 'neon')?.status).toBe('retired');
    expect(afterNumbered.models.find(m => m.id === 'carbon')?.status).toBe('available');
    expect(afterNumbered.models.find(m => m.id === 'pro-g5-oxygen')).toMatchObject({
      id: 'pro-g5-oxygen',
      candidateId: 'g5-oxygen',
      modeId: 'dom-oxygen-5',
      label: '5 Oxygen',
      generation: 5,
      nativeName: 'Oxygen',
      accountTier: 'pro',
      status: 'available'
    });

    // Role alias gemini-flagship automatically picks 5 Oxygen on Pro while Carbon stays on Ultra!
    expect(resolveGeminiModel('gemini-flagship', afterNumbered)).toMatchObject({
      id: 'pro-g5-oxygen',
      modeId: 'dom-oxygen-5',
      accountTier: 'pro',
      via: 'alias'
    });
    expect(resolveGeminiModel('gemini-fast', afterNumbered)?.id).toBe('hydrogen');
    expect(resolveGeminiModel('gemini-flagship', afterNumbered, { activeTier: 'ultra' })?.id).toBe('carbon');

    // 3. Later Google drops generation numbers on slot-pro-1: "Oxygen" + "Flash".
    expect(
      observeGeminiModels(
        {
          ok: true,
          truncated: false,
          modes: [
            { modeId: 'dom-oxygen-ng', label: 'Oxygen', enabled: true, selected: true },
            { modeId: 'dom-flash-ng', label: 'Flash New', enabled: true, selected: false }
          ]
        },
        { slotId: 'slot-pro-1', accountTier: 'pro', passive: true }
      )
    ).toBe(true);

    const afterUnnumbered = getGeminiModels();
    expect(afterUnnumbered.models.find(m => m.id === 'pro-g5-oxygen')?.status).toBe('retired');
    expect(afterUnnumbered.models.find(m => m.id === 'hydrogen')?.status).toBe('retired');
    expect(afterUnnumbered.models.find(m => m.id === 'pro-ng-oxygen')).toMatchObject({
      generation: null,
      nativeName: 'Oxygen',
      label: 'Oxygen',
      status: 'available'
    });
    expect(resolveGeminiModel('gemini-flagship', afterUnnumbered)?.id).toBe('pro-ng-oxygen');
    expect(resolveGeminiModel('gemini-fast', afterUnnumbered)?.id).toBe('pro-ng-flash');
    // Ultra slot was STILL never wiped!
    expect(afterUnnumbered.models.find(m => m.id === 'carbon')?.status).toBe('available');
  });

  it('partitions multiple Pro slots independently without cross-slot retirement', () => {
    // Pro Slot A still has 4 Neon + 4 Hydrogen.
    expect(
      observeGeminiModels(
        {
          ok: true,
          truncated: false,
          modes: [
            { modeId: 'a-neon', label: '4 Neon', enabled: true },
            { modeId: 'a-hyd', label: '4 Hydrogen', enabled: true }
          ]
        },
        { slotId: 'pro-a', accountTier: 'pro', passive: true }
      )
    ).toBe(true);

    // Pro Slot B rolled out 5 Oxygen + 4 Hydrogen (no 4 Neon on Slot B).
    expect(
      observeGeminiModels(
        {
          ok: true,
          truncated: false,
          modes: [
            { modeId: 'b-ox', label: '5 Oxygen', enabled: true },
            { modeId: 'b-hyd', label: '4 Hydrogen', enabled: true }
          ]
        },
        { slotId: 'pro-b', accountTier: 'pro', passive: true }
      )
    ).toBe(true);

    const catalog = getGeminiModels();
    const neon = catalog.models.find(m => m.id === 'neon')!;
    const oxygen = catalog.models.find(m => m.id === 'pro-g5-oxygen')!;

    // Aggregate status stays available because pro-a still offers 4 Neon, while pro-b offers 5 Oxygen.
    expect(neon.status).toBe('available');
    expect(neon.slots?.['pro-a']?.status).toBe('available');
    expect(oxygen.status).toBe('available');
    expect(oxygen.slots?.['pro-b']?.status).toBe('available');

    // Now Pro Slot A also upgrades to 5 Oxygen -> 4 Neon is retired on pro-a and therefore retired overall!
    expect(
      observeGeminiModels(
        {
          ok: true,
          truncated: false,
          modes: [{ modeId: 'a-ox', label: '5 Oxygen', enabled: true }]
        },
        { slotId: 'pro-a', accountTier: 'pro', passive: true }
      )
    ).toBe(true);

    const afterBothUpgraded = getGeminiModels();
    expect(afterBothUpgraded.models.find(m => m.id === 'neon')?.status).toBe('retired');
    expect(afterBothUpgraded.models.find(m => m.id === 'hydrogen')?.slots?.['pro-a']?.status).toBe('retired');
    expect(afterBothUpgraded.models.find(m => m.id === 'hydrogen')?.slots?.['pro-b']?.status).toBe('available');
    expect(afterBothUpgraded.models.find(m => m.id === 'hydrogen')?.status).toBe('available');
    expect(resolveGeminiModel('hydrogen', afterBothUpgraded, { slotId: 'pro-a' })).toBeNull();
    expect(resolveGeminiModel('hydrogen', afterBothUpgraded, { slotId: 'pro-b' })?.modeId).toBe('b-hyd');
  });

  it('never retires missing models when truncated=true, ok=false, or modes are empty/ambiguous', () => {
    observeGeminiModels(
      {
        ok: true,
        truncated: false,
        modes: [
          { modeId: 'm-neon', label: '4 Neon', enabled: true },
          { modeId: 'm-hyd', label: '4 Hydrogen', enabled: true }
        ]
      },
      { slotId: 'pro-1', accountTier: 'pro', passive: true }
    );

    // Truncated observation upserts new mode without retiring missing 4 Neon.
    expect(
      observeGeminiModels(
        {
          ok: true,
          truncated: true,
          modes: [{ modeId: 'm-ox', label: '5 Oxygen', enabled: true }]
        },
        { slotId: 'pro-1', accountTier: 'pro', passive: true }
      )
    ).toBe(true);
    expect(getGeminiModels().models.find(m => m.id === 'neon')?.status).toBe('available');
    expect(getGeminiModels().models.find(m => m.id === 'pro-g5-oxygen')?.status).toBe('available');

    // Ambiguous duplicate labels in a single menu are rejected completely.
    expect(
      observeGeminiModels(
        {
          ok: true,
          truncated: false,
          modes: [
            { modeId: 'm-1', label: '5 Oxygen', enabled: true },
            { modeId: 'm-2', label: 'Deeper analysis 5 Oxygen Mới', enabled: true }
          ]
        },
        { slotId: 'pro-1', accountTier: 'pro', passive: true }
      )
    ).toBe(false);

    // Failed nonce-bound refresh settles request with error while keeping previously observed models.
    requestGeminiModels(true, 'pro-1');
    const req = pendingGeminiModelRequest()!;
    expect(
      observeGeminiModels(
        { nonce: req.nonce, ok: false, error: 'picker_unavailable', modes: [] },
        { slotId: 'pro-1', accountTier: 'pro' }
      )
    ).toBe(true);
    expect(pendingGeminiModelRequest()).toBeNull();
    expect(getGeminiModels().state).toBe('ready');
    expect(getGeminiModels().error).toContain('native model picker');
    expect(getGeminiModels().models.find(m => m.id === 'neon')?.status).toBe('available');
  });

  it('persists to durable store and restores across restarts without restoring pending request authority', async () => {
    const wake = vi.fn(async () => {});
    configureGeminiModelDiscovery({ wake, changed: () => {} });
    await startGeminiModelDiscovery(true, 'pro-main');
    const req = pendingGeminiModelRequest()!;
    expect(wake).toHaveBeenCalledWith(req.nonce, true, 'pro-main');

    observeGeminiModels(
      {
        nonce: req.nonce,
        ok: true,
        truncated: false,
        modes: [{ modeId: 'm-ox', label: 'Gemini Pro New', enabled: true }]
      },
      { slotId: 'pro-main', accountTier: 'pro' }
    );

    resetGeminiModelsForTests();
    await restoreGeminiModels();
    const restored = getGeminiModels();
    expect(restored.state).toBe('ready');
    expect(pendingGeminiModelRequest()).toBeNull();
    expect(restored.models.find(m => m.id === 'pro-ng-gemini-pro')).toMatchObject({
      label: 'Gemini Pro',
      generation: null,
      status: 'available'
    });
  });
});

describe('resolveGeminiModel, normalizeGeminiSuccessorMap & strict Pro/Ultra tier isolation', () => {
  it('resolves successor mappings within the same tier and refuses Pro <-> Ultra cross-tier substitution', () => {
    observeGeminiModels(
      {
        ok: true,
        truncated: false,
        modes: [{ modeId: 'm-ox', label: '5 Oxygen', enabled: true }]
      },
      { slotId: 'pro-1', accountTier: 'pro', passive: true }
    );
    const catalog = getGeminiModels();

    // Without successorMap, retired 'neon' returns null rather than silently guessing.
    expect(resolveGeminiModel('neon', catalog)).toBeNull();

    // Explicit same-tier successorMap ('neon' -> 'pro-g5-oxygen') resolves cleanly.
    const mapped = resolveGeminiModel('neon', catalog, {
      successorMap: { Neon: 'pro-g5-oxygen' }
    });
    expect(mapped).toMatchObject({
      id: 'pro-g5-oxygen',
      requested: 'neon',
      accountTier: 'pro',
      via: 'successor'
    });
    expect(geminiModelDisplayLabel('neon', catalog, { neon: 'pro-g5-oxygen' })).toBe('4 Neon → 5 Oxygen');
    expect(geminiModelDisplayLabel('gemini-flagship', catalog)).toBe('Gemini Flagship (5 Oxygen)');

    // Cross-tier successorMap ('neon' -> 'carbon' or 'carbon' -> 'pro-g5-oxygen') is strictly refused!
    expect(
      resolveGeminiModel('neon', catalog, {
        successorMap: { neon: 'carbon' }
      })
    ).toBeNull();

    // Tier mismatch in activeTier or availableTiers is strictly refused!
    expect(resolveGeminiModel('carbon', catalog, { activeTier: 'pro' })).toBeNull();
    expect(resolveGeminiModel('carbon', catalog, { availableTiers: new Set(['pro']) })).toBeNull();
    expect(resolveGeminiModel('pro-g5-oxygen', catalog, { activeTier: 'ultra' })).toBeNull();
    expect(
      resolveGeminiModel('gemini-flagship', catalog, {
        activeTier: 'ultra',
        availableTiers: new Set(['pro'])
      })
    ).toBeNull();
  });

  it('normalizes successor maps safely by stripping cycles, self-maps, and invalid keys', () => {
    const map = normalizeGeminiSuccessorMap({
      ' Neon ': ' PRO-G5-OXYGEN ',
      self: 'self',
      'a': 'b',
      'b': 'a',
      'bad space': 'pro-g5-oxygen',
      empty: ''
    });
    expect(map).toEqual({
      neon: 'pro-g5-oxygen',
      a: 'b'
    });
  });
});

describe('getGeminiDomRules validation, overrides, size cap, and symlink/junction rejection', () => {
  it('loads valid version:1 defaults from resources/gemini-dom-rules.json', () => {
    const rules = getGeminiDomRules();
    expect(rules.version).toBe(1);
    expect(rules.modePicker.length).toBeGreaterThan(0);
    expect(rules.modeMenu.length).toBeGreaterThan(0);
    expect(rules.chatModePill.length).toBeGreaterThan(0);
    expect(rules.taskModePill.length).toBeGreaterThan(0);
    expect(rules.taskContainer.length).toBeGreaterThan(0);
    expect(rules.taskBusyIndicator.length).toBeGreaterThan(0);
    expect(rules.taskResultBody.length).toBeGreaterThan(0);
    expect(rules.quotaErrorPhrases.length).toBeGreaterThan(0);
    expect(rules.unfulfilledErrorPhrases.length).toBeGreaterThan(0);
  });

  it('merges valid <userData>/gemini-dom-rules.json overrides and falls back on malformed/oversized/schema errors', async () => {
    tempDir = await makeTempDir('gf-dom-rules-');
    const overrideFile = path.join(tempDir, 'gemini-dom-rules.json');

    // Valid partial override
    await fs.writeFile(
      overrideFile,
      JSON.stringify({
        version: 1,
        modePicker: ['button[data-test-id="custom-gemini-picker"]'],
        taskModePill: ['button[data-test-id="custom-task-pill"]']
      }),
      'utf8'
    );
    const merged = getGeminiDomRules(tempDir);
    expect(merged.modePicker).toEqual(['button[data-test-id="custom-gemini-picker"]']);
    expect(merged.taskModePill).toEqual(['button[data-test-id="custom-task-pill"]']);
    expect(merged.modeMenu).toEqual(getGeminiDomRules().modeMenu);

    // Oversized file (> 32768 bytes) falls back to default rules
    await fs.writeFile(
      overrideFile,
      JSON.stringify({
        version: 1,
        quotaErrorPhrases: Array.from({ length: 20 }, (_, i) => `phrase-${i}-${'x'.repeat(200)}`)
      }) + ' '.repeat(MAX_GEMINI_DOM_RULES_BYTES),
      'utf8'
    );
    expect(getGeminiDomRules(tempDir)).toEqual(getGeminiDomRules());

    // Wrong version, unknown keys, or multiline control chars fall back to default rules
    for (const invalid of [
      { version: 2, modePicker: ['button'] },
      { version: 1, unknownKey: ['button'] },
      { version: 1, modePicker: [] },
      { version: 1, modePicker: ['button\ninjected'] }
    ]) {
      await fs.writeFile(overrideFile, JSON.stringify(invalid), 'utf8');
      expect(getGeminiDomRules(tempDir)).toEqual(getGeminiDomRules());
    }
  });

  it('rejects symlinked override files and symlinked/junction userData directories', async () => {
    tempDir = await makeTempDir('gf-dom-symlink-');
    const outsideDir = path.join(tempDir, 'outside');
    const realUserData = path.join(tempDir, 'userdata');
    const junctionUserData = path.join(tempDir, 'userdata-link');
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.mkdir(realUserData, { recursive: true });

    const outsidePayload = JSON.stringify({
      version: 1,
      modePicker: ['button#hijacked-from-symlink']
    });
    const outsideFile = path.join(outsideDir, 'gemini-dom-rules.json');
    await fs.writeFile(outsideFile, outsidePayload, 'utf8');

    // 1. Directory junction / symlink for userData (works on Windows without admin rights)
    await fs.symlink(outsideDir, junctionUserData, DIR_LINK);
    expect(getGeminiDomRules(junctionUserData).modePicker).not.toContain('button#hijacked-from-symlink');
    expect(getGeminiDomRules(junctionUserData)).toEqual(getGeminiDomRules());

    // 2. Direct file symlink or directory link at <userData>/gemini-dom-rules.json
    const linkedOverride = path.join(realUserData, 'gemini-dom-rules.json');
    let createdFileLink = false;
    try {
      await fs.symlink(outsideFile, linkedOverride, 'file');
      createdFileLink = true;
    } catch {
      // Windows without Developer Mode blocks file symlinks with EPERM; test directory junction at target path too.
      await fs.symlink(outsideDir, linkedOverride, DIR_LINK);
    }
    expect(getGeminiDomRules(realUserData).modePicker).not.toContain('button#hijacked-from-symlink');
    expect(getGeminiDomRules(realUserData)).toEqual(getGeminiDomRules());
    if (createdFileLink) {
      expect((await fs.lstat(linkedOverride)).isSymbolicLink()).toBe(true);
    }
  });

  it('displays Gemini Flagship label according to active Ultra or Pro tier option', () => {
    const baseline = defaultGeminiCatalogModels();
    expect(geminiModelDisplayLabel('gemini-flagship', baseline, undefined, { activeTier: 'ultra' })).toBe(
      'Gemini Flagship (4 Carbon)'
    );
    expect(geminiModelDisplayLabel('gemini-flagship', baseline, undefined, { activeTier: 'pro' })).toBe(
      'Gemini Flagship (4 Neon)'
    );
  });

  it('strips a Gemini catalog only when the original outbox frame matches', async () => {
    const { userPromptText, prependUserPrompt } = await import('../src/shared/user-prompt.js');
    const instructions = '# Gemini Prime in GemForge  You are the prime orchestrator of this local session.';
    const collapsed =
      `[[COS_CONTEXT:${instructions.length}]]  ${instructions}  [[/COS_CONTEXT]]  hello  ` +
      '## Local CoS MCP tools (cos-mcp v1)  Use only the listed local tools when useful.  ' +
      'Available tools (JSON):  [{"surface":"core","name":"agents"}]';
    expect(userPromptText(collapsed)).toBeNull();
    const legacySource = prependUserPrompt('hello', instructions).replaceAll('GF_CONTEXT', 'COS_CONTEXT');
    expect(userPromptText(collapsed, legacySource)).toBe('hello');
    expect(userPromptText(collapsed, prependUserPrompt('hello', instructions))).toBeNull();
    expect(userPromptText(collapsed.replaceAll('COS_CONTEXT', 'GF_CONTEXT').replace('Local CoS MCP tools', 'Local GemForge MCP tools'),
      prependUserPrompt('hello', instructions))).toBe('hello');
    expect(userPromptText(collapsed, prependUserPrompt('different', instructions))).toBeNull();
    expect(userPromptText('hello')).toBeNull();

    const exactWithBootstrap =
      `[[COS_CONTEXT:5]]\n12345\n[[/COS_CONTEXT]]\n\ncheck repo\n\n` +
      '## Local CoS MCP tools (cos-mcp v1)\nUse only the listed local tools when useful.\n' +
      'Available tools (JSON):\n[{"surface":"core","name":"read"}]';
    expect(userPromptText(exactWithBootstrap)).toContain('Available tools (JSON)');
    expect(userPromptText(exactWithBootstrap, prependUserPrompt('check repo', '12345').replaceAll('GF_CONTEXT', 'COS_CONTEXT'))).toBe('check repo');
  });

  it('resolves gemini-flagship to Ultra 4 Carbon modeId when activeTier is ultra', () => {
    observeGeminiModels(
      {
        ok: true,
        truncated: false,
        modes: [
          { modeId: '95a4c0abcba24364', label: '4 Carbon', enabled: true },
          { modeId: '56fdd199312815e2', label: '4 Hydrogen', enabled: true },
          { modeId: '797f3d0293f288ad', label: '4 Neon', enabled: true }
        ]
      },
      { slotId: 'slot-ultra-live', accountTier: 'ultra', passive: true }
    );
    const resolved = resolveGeminiModel('gemini-flagship', getGeminiModels(), {
      activeTier: 'ultra',
      slotId: 'slot-ultra-live'
    });
    expect(resolved).toMatchObject({
      id: 'carbon',
      modeId: '95a4c0abcba24364',
      label: '4 Carbon'
    });
  });

  it('detects internal cos-mcp-result user turns and strips cos_mcp blocks from displayed assistant prose', async () => {
    const { isInternalMcpResultPrompt, stripDisplayedMcpToolBlocks } = await import('../src/shared/user-prompt.js');

    expect(isInternalMcpResultPrompt('```cos-mcp-result\n{"callId":"gemini-1","surface":"core","name":"agents","ok":true,"result":"ok"}\n```')).toBe(true);
    expect(isInternalMcpResultPrompt('```cos-mcp-result  {"callId":"gemini-1","surface":"core","name":"agents","ok":true,"result":"ok"}  ```')).toBe(true);
    expect(isInternalMcpResultPrompt('Please inspect `cos-mcp-result` logs')).toBe(false);

    expect(stripDisplayedMcpToolBlocks('JSON\n{"cos_mcp":true,"surface":"core","name":"agents","arguments":{"action":"status"}}')).toEqual({
      text: '',
      stripped: true
    });
    expect(stripDisplayedMcpToolBlocks(
      'Để mình kiểm tra trạng thái sub-agent ngay nhé.\n\nJSON\n{"cos_mcp":true,"surface":"core","name":"agents","arguments":{"action":"status"}}'
    )).toEqual({
      text: 'Để mình kiểm tra trạng thái sub-agent ngay nhé.',
      stripped: true
    });
    expect(stripDisplayedMcpToolBlocks(
      'Running tool:\n\n```json\n{"cos_mcp":true,"surface":"core","name":"read","arguments":{"paths":["README.md"]}}\n```'
    )).toEqual({
      text: 'Running tool:',
      stripped: true
    });
    expect(stripDisplayedMcpToolBlocks('Normal snippet:\n\n```json\n{"hello":"world"}\n```')).toEqual({
      text: 'Normal snippet:\n\n```json\n{"hello":"world"}\n```',
      stripped: false
    });
  });
});
