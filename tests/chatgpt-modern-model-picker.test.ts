import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const CAND_EXT = path.resolve(__dirname, '../extension');
const CHATGPT_DOM_SRC = fs.readFileSync(path.join(CAND_EXT, 'chatgpt-dom.js'), 'utf8');
const FIBER_SRC = fs.readFileSync(path.join(CAND_EXT, 'fiber.js'), 'utf8');

type Choice = {
  bucket: number;
  id: string;
  label: string;
  familyId: string;
  familyLabel: string;
  effort: string;
  available: boolean;
};

type VersionEntry = {
  id: string;
  label: string;
  submenu?: boolean;
  unreadable?: boolean;
  choices: Choice[];
};

function makeLiveChatGptMenu(options: { familyMerged?: boolean; unreadableAstra?: boolean; unreadable56?: boolean } = {}): VersionEntry[] {
  const solFamily = options.familyMerged === false ? null : 'gpt-6-2';
  return [
    {
      id: '6.3 Astra',
      label: 'GPT-6.3 Astra',
      choices: [
        { bucket: 0, id: 'gpt-6.3-astra-wm', label: 'GPT-6.3 Astra', familyId: 'gpt-6.3-astra-wm', familyLabel: 'GPT-6.3 Astra', effort: 'low', available: true },
        { bucket: 1, id: 'gpt-6.3-astra-wm', label: 'GPT-6.3 Astra', familyId: 'gpt-6.3-astra-wm', familyLabel: 'GPT-6.3 Astra', effort: 'medium', available: true },
        { bucket: 2, id: 'gpt-6.3-astra-wm', label: 'GPT-6.3 Astra', familyId: 'gpt-6.3-astra-wm', familyLabel: 'GPT-6.3 Astra', effort: 'high', available: true },
        { bucket: 3, id: 'gpt-6.3-astra-wm', label: 'GPT-6.3 Astra', familyId: 'gpt-6.3-astra-wm', familyLabel: 'GPT-6.3 Astra', effort: 'xhigh', available: true }
      ]
    },
    {
      id: '6.2 Sol',
      label: 'GPT-6.2 Sol',
      choices: [
        { bucket: 0, id: 'gpt-6-2', label: 'GPT-6.2 Sol', familyId: solFamily || 'gpt-6-2', familyLabel: 'GPT-6.2 Sol', effort: 'none', available: true },
        { bucket: 1, id: 'gpt-6-2-instant', label: 'GPT-6.2 Sol', familyId: solFamily || 'gpt-6-2-instant', familyLabel: 'GPT-6.2 Sol', effort: 'none', available: true },
        { bucket: 2, id: 'gpt-6-2-thinking-wm', label: 'GPT-6.2 Sol', familyId: solFamily || 'gpt-6-2-thinking-wm', familyLabel: 'GPT-6.2 Sol', effort: 'medium', available: true },
        { bucket: 3, id: 'gpt-6-2-thinking-wm', label: 'GPT-6.2 Sol', familyId: solFamily || 'gpt-6-2-thinking-wm', familyLabel: 'GPT-6.2 Sol', effort: 'high', available: true },
        { bucket: 4, id: 'gpt-6-2-thinking-wm', label: 'GPT-6.2 Sol', familyId: solFamily || 'gpt-6-2-thinking-wm', familyLabel: 'GPT-6.2 Sol', effort: 'xhigh', available: true }
      ]
    },
    {
      id: '6.1 Terra',
      label: 'GPT-6.1 Terra',
      choices: [
        { bucket: 0, id: 'gpt-6.1-terra-wm', label: 'GPT-6.1 Terra', familyId: 'gpt-6.1-terra-wm', familyLabel: 'GPT-6.1 Terra', effort: 'low', available: true },
        { bucket: 1, id: 'gpt-6.1-terra-wm', label: 'GPT-6.1 Terra', familyId: 'gpt-6.1-terra-wm', familyLabel: 'GPT-6.1 Terra', effort: 'medium', available: true },
        { bucket: 2, id: 'gpt-6.1-terra-wm', label: 'GPT-6.1 Terra', familyId: 'gpt-6.1-terra-wm', familyLabel: 'GPT-6.1 Terra', effort: 'high', available: true },
        { bucket: 3, id: 'gpt-6.1-terra-wm', label: 'GPT-6.1 Terra', familyId: 'gpt-6.1-terra-wm', familyLabel: 'GPT-6.1 Terra', effort: 'xhigh', available: true }
      ]
    },
    {
      id: '6 Luna',
      label: 'GPT-6 Luna',
      choices: [
        { bucket: 0, id: 'gpt-6-luna-wm', label: 'GPT-6 Luna', familyId: 'gpt-6-luna-wm', familyLabel: 'GPT-6 Luna', effort: 'low', available: true },
        { bucket: 1, id: 'gpt-6-luna-wm', label: 'GPT-6 Luna', familyId: 'gpt-6-luna-wm', familyLabel: 'GPT-6 Luna', effort: 'medium', available: true },
        { bucket: 2, id: 'gpt-6-luna-wm', label: 'GPT-6 Luna', familyId: 'gpt-6-luna-wm', familyLabel: 'GPT-6 Luna', effort: 'high', available: true },
        { bucket: 3, id: 'gpt-6-luna-wm', label: 'GPT-6 Luna', familyId: 'gpt-6-luna-wm', familyLabel: 'GPT-6 Luna', effort: 'xhigh', available: true }
      ]
    },
    {
      id: '6.2 Astra',
      label: 'GPT-6.2 Astra',
      submenu: true,
      unreadable: options.unreadableAstra === true,
      choices: [
        { bucket: 0, id: 'gpt-6.2-astra-wm', label: 'GPT-6.2 Astra', familyId: 'gpt-6.2-astra-wm', familyLabel: 'GPT-6.2 Astra', effort: 'medium', available: true },
        { bucket: 1, id: 'gpt-6.2-astra-wm', label: 'GPT-6.2 Astra', familyId: 'gpt-6.2-astra-wm', familyLabel: 'GPT-6.2 Astra', effort: 'high', available: true },
        { bucket: 2, id: 'gpt-6.2-astra-wm', label: 'GPT-6.2 Astra', familyId: 'gpt-6.2-astra-wm', familyLabel: 'GPT-6.2 Astra', effort: 'xhigh', available: true }
      ]
    },
    {
      id: '5.6 Luna',
      label: 'GPT-5.6 Luna',
      submenu: true,
      unreadable: options.unreadable56 === true,
      choices: [
        { bucket: 0, id: 'gpt-5.6-luna-wm', label: 'GPT-5.6 Luna', familyId: 'gpt-5.6-luna-wm', familyLabel: 'GPT-5.6 Luna', effort: 'medium', available: true }
      ]
    }
  ];
}

function createPickerHarness(versions: VersionEntry[], initialVersionId = '6.3 Astra', initialBucket = 3) {
  const dom = new JSDOM('<!doctype html><html><body><form><div id="prompt-textarea" contenteditable="true"></div><button id="picker-trigger" type="button" aria-haspopup="menu" data-composer-navigation-target="reasoning">6.3 Astra Extra High</button></form></body></html>', {
    url: 'https://chatgpt.com/'
  });
  const win = dom.window as any;
  const doc = win.document as Document;
  if (!win.PointerEvent) win.PointerEvent = win.MouseEvent;

  // Give all connected elements non-empty bounding rects unless hidden/closed
  const origRects = win.HTMLElement.prototype.getClientRects;
  win.HTMLElement.prototype.getClientRects = function () {
    if (!this.isConnected || this.closest('[hidden],[aria-hidden="true"],[inert],[data-state="closed"]')) return [];
    return [{ left: 10, top: 10, width: 120, height: 32 }];
  };

  let currentVersionId = initialVersionId;
  let currentBucket = initialBucket;
  let pickerOpen = false;
  let viewMode: 'slider' | 'versions' = 'slider';
  let submenuOpen = false;
  let submenuOpenCount = 0;

  const trigger = doc.getElementById('picker-trigger')!;
  const getCurVersion = () => versions.find(v => v.id === currentVersionId)!;
  const getCurChoice = () => getCurVersion().choices.find(c => c.bucket === currentBucket) || getCurVersion().choices[0];

  function syncTriggerAttrs() {
    const ch = getCurChoice();
    trigger.setAttribute('data-clf-picker-route', '/');
    trigger.setAttribute('data-clf-selected-route', '/');
    trigger.setAttribute('data-clf-selected-model', ch.id);
    trigger.setAttribute('data-clf-selected-effort', ch.effort);
    trigger.setAttribute('data-selected-reasoning-effort', ch.effort === 'xhigh' ? 'max' : ch.effort);
  }
  syncTriggerAttrs();

  function clearPortals() {
    doc.querySelectorAll('[data-test-portal]').forEach(n => n.remove());
  }

  function renderPicker() {
    clearPortals();
    if (!pickerOpen) return;
    const menu = doc.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('data-state', 'open');
    menu.setAttribute('data-test-portal', 'main');
    const view = doc.createElement('div');
    view.setAttribute('data-model-picker-view', viewMode);
    view.setAttribute('data-clf-selected-route', '/');
    const ch = getCurChoice();
    view.setAttribute('data-clf-selected-model', ch.id);
    view.setAttribute('data-clf-selected-effort', ch.effort);
    menu.appendChild(view);

    if (viewMode === 'slider') {
      const toggle = doc.createElement('div');
      toggle.setAttribute('role', 'menuitem');
      toggle.setAttribute('data-model-picker-view-toggle', 'true');
      toggle.setAttribute('aria-expanded', 'false');
      toggle.textContent = getCurVersion().label;
      toggle.addEventListener('click', () => {
        viewMode = 'versions';
        submenuOpen = false;
        renderPicker();
      });
      view.appendChild(toggle);

      const slider = doc.createElement('div');
      slider.setAttribute('role', 'menuitem');
      slider.setAttribute('aria-keyshortcuts', 'ArrowLeft ArrowRight');
      slider.setAttribute('data-reasoning-slider', 'true');
      slider.tabIndex = 0;
      slider.addEventListener('keydown', (e: any) => {
        const cur = getCurVersion();
        const idx = cur.choices.findIndex(c => c.bucket === currentBucket);
        if (e.key === 'ArrowRight' && idx < cur.choices.length - 1) {
          currentBucket = cur.choices[idx + 1].bucket;
          syncTriggerAttrs();
          renderPicker();
        } else if (e.key === 'ArrowLeft' && idx > 0) {
          currentBucket = cur.choices[idx - 1].bucket;
          syncTriggerAttrs();
          renderPicker();
        } else if (e.key === 'Enter') {
          pickerOpen = false;
          submenuOpen = false;
          syncTriggerAttrs();
          renderPicker();
        } else if (e.key === 'Escape') {
          pickerOpen = false;
          submenuOpen = false;
          renderPicker();
        }
      });
      view.appendChild(slider);
    } else {
      // Top-level versions
      for (const v of versions.filter(x => !x.submenu)) {
        const row = doc.createElement('div');
        row.setAttribute('role', 'menuitemradio');
        row.setAttribute('aria-checked', String(v.id === currentVersionId));
        row.tabIndex = 0;
        row.textContent = v.label;
        row.addEventListener('keydown', (e: any) => {
          if (e.key === 'Enter') {
            currentVersionId = v.id;
            currentBucket = v.choices[0].bucket;
            viewMode = 'slider';
            submenuOpen = false;
            syncTriggerAttrs();
            renderPicker();
          }
        });
        view.appendChild(row);
      }
      // Older models > submenu trigger
      const subItems = versions.filter(x => x.submenu);
      if (subItems.length > 0) {
        const subTrig = doc.createElement('div');
        subTrig.setAttribute('role', 'menuitem');
        subTrig.setAttribute('aria-haspopup', 'menu');
        subTrig.setAttribute('aria-expanded', String(submenuOpen));
        subTrig.setAttribute('aria-controls', 'older-models-submenu');
        subTrig.tabIndex = 0;
        subTrig.textContent = 'Older models';
        const openSub = () => {
          if (!submenuOpen) {
            submenuOpen = true;
            submenuOpenCount += 1;
            renderPicker();
          }
        };
        subTrig.addEventListener('pointerenter', openSub);
        subTrig.addEventListener('click', openSub);
        subTrig.addEventListener('keydown', (e: any) => {
          if (e.key === 'ArrowRight' || e.key === 'Enter') openSub();
        });
        view.appendChild(subTrig);
      }
    }

    menu.addEventListener('keydown', (e: any) => {
      if (e.key === 'Escape') {
        pickerOpen = false;
        submenuOpen = false;
        renderPicker();
      }
    });
    doc.body.appendChild(menu);

    // Sibling Radix portal for Older models submenu!
    if (viewMode === 'versions' && submenuOpen) {
      const subMenu = doc.createElement('div');
      subMenu.id = 'older-models-submenu';
      subMenu.setAttribute('role', 'menu');
      subMenu.setAttribute('data-state', 'open');
      subMenu.setAttribute('data-radix-menu-content', '');
      subMenu.setAttribute('data-test-portal', 'submenu');
      for (const v of versions.filter(x => x.submenu)) {
        const row = doc.createElement('div');
        row.setAttribute('role', 'menuitemradio');
        row.setAttribute('aria-checked', String(v.id === currentVersionId));
        if (v.unreadable) row.setAttribute('aria-disabled', 'true');
        row.tabIndex = 0;
        row.textContent = v.label;
        row.addEventListener('keydown', (e: any) => {
          if (e.key === 'Enter' && !v.unreadable) {
            currentVersionId = v.id;
            currentBucket = v.choices[0].bucket;
            viewMode = 'slider';
            submenuOpen = false;
            syncTriggerAttrs();
            renderPicker();
          } else if (e.key === 'ArrowLeft') {
            submenuOpen = false;
            renderPicker();
          }
        });
        subMenu.appendChild(row);
      }
      doc.body.appendChild(subMenu);
    }
  }

  trigger.addEventListener('keydown', (e: any) => {
    if (e.key === 'Enter') {
      pickerOpen = true;
      viewMode = 'slider';
      submenuOpen = false;
      renderPicker();
    }
  });
  trigger.addEventListener('click', () => {
    pickerOpen = !pickerOpen;
    viewMode = 'slider';
    submenuOpen = false;
    renderPicker();
  });

  // Wire MAIN-world clf-picker-ask -> clf-picker-reply postMessage bridge
  win.addEventListener('message', (event: any) => {
    const data = event.data;
    if (data?.source === 'clf-picker-ask') {
      const cur = getCurVersion();
      const snapshot = {
        version: cur.id,
        currentBucket,
        versions: versions.map(v => ({ id: v.id, label: v.label })),
        choices: cur.choices.map(c => ({ ...c })),
        lanes: cur.choices.map(c => c.bucket),
        committed: true
      };
      syncTriggerAttrs();
      queueMicrotask(() => {
        win.dispatchEvent(new win.MessageEvent('message', {
          data: { source: 'clf-picker-reply', nonce: data.nonce, v: 1, picker: snapshot },
          origin: win.location.origin,
          source: win
        }));
      });
    }
  });

  const sandbox: any = {
    window: win,
    document: doc,
    location: win.location,
    Node: win.Node,
    Element: win.Element,
    HTMLElement: win.HTMLElement,
    Event: win.Event,
    MouseEvent: win.MouseEvent,
    PointerEvent: win.PointerEvent,
    KeyboardEvent: win.KeyboardEvent,
    InputEvent: win.InputEvent || win.Event,
    MutationObserver: win.MutationObserver,
    URL: win.URL,
    crypto: globalThis.crypto,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    console: globalThis.console,
    self: win
  };
  vm.createContext(sandbox);
  vm.runInContext(CHATGPT_DOM_SRC, sandbox, { filename: 'chatgpt-dom.js' });

  return {
    domApi: sandbox.CLF_DOM,
    getState: () => ({ currentVersionId, currentBucket, choice: getCurChoice(), pickerOpen, submenuOpenCount }),
    cleanup: () => { win.HTMLElement.prototype.getClientRects = origRects; dom.window.close(); }
  };
}

function runReadShellPickerSnapshot(powerSelections: any[], selectedPowerSelection: any, options: any[]) {
  const start = FIBER_SRC.indexOf('function shellProExecutionModel(');
  const end = FIBER_SRC.indexOf('const PLUGIN_SCHEMA_READ_BYTES');
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const snippet = `
    const MAX_CLIMB = 20;
    function fiberOf(node) { return node.__fiber; }
    ${FIBER_SRC.slice(start, end)}
    readShellPickerSnapshot;
  `;
  const fn = vm.runInNewContext(snippet, {});
  const fakeNode = {
    __fiber: {
      memoizedProps: {
        powerSelections,
        selectedPowerSelection,
        modelListConfig: { options }
      },
      return: null
    }
  };
  return fn(fakeNode);
}

describe('ChatGPT modern named model picker & Older models submenu', () => {
  it('Test 1 (fiber.js): merges GPT-6.2 Sol 5 lanes (Auto + Instant + Thinking medium/high/xhigh) into familyId gpt-6-2 without merging mixed groups', () => {
    const solPowerSelections = [
      { powerSettingIndex: 0, model: 'gpt-6-2', modelLabel: 'GPT-6.2 Sol', labels: { effort: 'Instant' }, reasoningEffort: 'none' },
      { powerSettingIndex: 1, model: 'gpt-6-2-instant', modelLabel: 'GPT-6.2 Sol', labels: { effort: 'Instant' }, reasoningEffort: 'none' },
      { powerSettingIndex: 2, model: 'gpt-6-2-thinking-wm', modelLabel: 'GPT-6.2 Sol', labels: { effort: 'Medium' }, reasoningEffort: 'medium' },
      { powerSettingIndex: 3, model: 'gpt-6-2-thinking-wm', modelLabel: 'GPT-6.2 Sol', labels: { effort: 'High' }, reasoningEffort: 'high' },
      { powerSettingIndex: 4, model: 'gpt-6-2-thinking-wm', modelLabel: 'GPT-6.2 Sol', labels: { effort: 'Extra High' }, reasoningEffort: 'max' }
    ];
    const snap = runReadShellPickerSnapshot(
      solPowerSelections,
      solPowerSelections[2],
      [{ id: '6.2 Sol', label: 'GPT-6.2 Sol', selected: true }]
    );
    expect(snap).not.toBeNull();
    expect(snap.choices).toHaveLength(5);
    for (const c of snap.choices) {
      expect(c.familyId).toBe('gpt-6-2');
    }
    expect(snap.choices.find((c: any) => c.effort === 'medium')?.id).toBe('gpt-6-2-thinking-wm');
    expect(snap.choices.find((c: any) => c.effort === 'xhigh')?.id).toBe('gpt-6-2-thinking-wm');

    // Negative control: mixed Latest group with TWO different models at same thinking effort MUST NOT merge!
    const mixedPower = [
      { powerSettingIndex: 0, model: 'gpt-6-thinking', modelLabel: 'Latest', labels: { effort: 'High' }, reasoningEffort: 'high' },
      { powerSettingIndex: 1, model: 'gpt-5.6-thinking', modelLabel: 'Latest', labels: { effort: 'High' }, reasoningEffort: 'high' }
    ];
    const mixedSnap = runReadShellPickerSnapshot(
      mixedPower,
      mixedPower[0],
      [{ id: 'Latest', label: 'Latest', selected: true }]
    );
    expect(mixedSnap).not.toBeNull();
    expect(mixedSnap.choices[0].familyId).toBe('gpt-6-thinking');
    expect(mixedSnap.choices[1].familyId).toBe('gpt-5.6-thinking');
  });

  it('Test 2 (chatgpt-dom.js): selects GPT-6.2 Sol medium cleanly when Older models submenu contains 6.2 Astra without aborting', async () => {
    const h = createPickerHarness(makeLiveChatGptMenu({ familyMerged: true, unreadableAstra: true }), '6.3 Astra', 3);
    try {
      const diag: any[] = [];
      const ok = await h.domApi.selectModelSettings('gpt-6-2', 'medium', () => true, (t: any) => diag.push(t));
      expect(ok).toBe(true);
      const st = h.getState();
      expect(st.currentVersionId).toBe('6.2 Sol');
      expect(st.choice.id).toBe('gpt-6-2-thinking-wm');
      expect(st.choice.effort).toBe('medium');
      expect(st.pickerOpen).toBe(false);
      // Top-level exact match should NOT even waste time opening Older models submenu!
      expect(st.submenuOpenCount).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  it('Test 3 (chatgpt-dom.js): resolves gpt-6-2 xhigh, gpt-6-2 none (unambiguous over instant), and gpt-6-2-sol medium cleanly', async () => {
    // 3a: gpt-6-2 + xhigh
    const h1 = createPickerHarness(makeLiveChatGptMenu({ familyMerged: true }), '6.3 Astra', 3);
    try {
      const ok = await h1.domApi.selectModelSettings('gpt-6-2', 'xhigh', () => true);
      expect(ok).toBe(true);
      expect(h1.getState().choice).toMatchObject({ id: 'gpt-6-2-thinking-wm', effort: 'xhigh' });
    } finally {
      h1.cleanup();
    }

    // 3b: gpt-6-2 + none prefers exact id gpt-6-2 over family sibling gpt-6-2-instant (not ambiguous-choice)
    const h2 = createPickerHarness(makeLiveChatGptMenu({ familyMerged: true }), '6.3 Astra', 3);
    try {
      const ok = await h2.domApi.selectModelSettings('gpt-6-2', 'none', () => true);
      expect(ok).toBe(true);
      expect(h2.getState().choice).toMatchObject({ id: 'gpt-6-2', effort: 'none' });
    } finally {
      h2.cleanup();
    }

    // 3c: display slug gpt-6-2-sol + medium resolves via normalized label GPT-6.2 Sol
    const h3 = createPickerHarness(makeLiveChatGptMenu({ familyMerged: true }), '6.3 Astra', 3);
    try {
      const ok = await h3.domApi.selectModelSettings('gpt-6-2-sol', 'medium', () => true);
      expect(ok).toBe(true);
      expect(h3.getState().choice).toMatchObject({ id: 'gpt-6-2-thinking-wm', effort: 'medium' });
    } finally {
      h3.cleanup();
    }
  });

  it('Test 4 (chatgpt-dom.js): opens Older models submenu portal to select GPT-6.2 Astra xhigh when explicitly requested', async () => {
    const h = createPickerHarness(makeLiveChatGptMenu({ familyMerged: true, unreadableAstra: false }), '6.3 Astra', 3);
    try {
      const ok = await h.domApi.selectModelSettings('gpt-6.2-astra-wm', 'xhigh', () => true);
      expect(ok).toBe(true);
      const st = h.getState();
      expect(st.currentVersionId).toBe('6.2 Astra');
      expect(st.choice).toMatchObject({ id: 'gpt-6.2-astra-wm', effort: 'xhigh' });
      expect(st.submenuOpenCount).toBeGreaterThanOrEqual(1);
      expect(st.pickerOpen).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it('Test 5 (chatgpt-dom.js): inspectModelSettings discovers top-level + readable submenu models despite one disabled leaving item, and missing model still fails closed', async () => {
    const h = createPickerHarness(makeLiveChatGptMenu({ familyMerged: true, unreadableAstra: false, unreadable56: true }), '6.3 Astra', 3);
    try {
      const failures: string[] = [];
      const catalog = await h.domApi.inspectModelSettings(() => true, (f: string) => failures.push(f));
      expect(failures).toEqual([]);
      expect(catalog).not.toBeNull();
      const ids = catalog.map((m: any) => m.id);
      expect(ids).toContain('gpt-6.3-astra-wm');
      expect(ids).toContain('gpt-6-2');
      expect(ids).toContain('gpt-6.1-terra-wm');
      expect(ids).toContain('gpt-6-luna-wm');
      expect(ids).toContain('gpt-6.2-astra-wm');
      // Restored cleanly back to 6.3 Astra xhigh
      expect(h.getState().currentVersionId).toBe('6.3 Astra');
      expect(h.getState().choice.effort).toBe('xhigh');
      expect(h.getState().pickerOpen).toBe(false);

      // Missing model MUST still fail closed and restore original selection
      const missingOk = await h.domApi.selectModelSettings('gpt-9-9', 'high', () => true);
      expect(missingOk).toBe(false);
      expect(h.getState().currentVersionId).toBe('6.3 Astra');
      expect(h.getState().choice.effort).toBe('xhigh');
      expect(h.getState().pickerOpen).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it('Test 6 (Section IV xhigh lock): NEVER silently downgrades xhigh to high/medium when xhigh is unavailable, while still supporting xhigh->max equivalence', async () => {
    // 6a: GPT-6.2 Sol offers only medium + high (xhigh disabled/unavailable, no max) -> MUST fail closed!
    const noXhighMenu = makeLiveChatGptMenu({ familyMerged: true });
    const sol = noXhighMenu.find(v => v.id === '6.2 Sol')!;
    sol.choices = sol.choices.map(c => c.effort === 'xhigh' ? { ...c, available: false } : c);

    const h1 = createPickerHarness(noXhighMenu, '6.3 Astra', 3);
    try {
      const ok = await h1.domApi.selectModelSettings('gpt-6-2', 'xhigh', () => true);
      expect(ok).toBe(false);
      // Must NOT silently select high or medium; restores cleanly to 6.3 Astra xhigh
      expect(h1.getState().currentVersionId).toBe('6.3 Astra');
      expect(h1.getState().choice.effort).toBe('xhigh');
      expect(h1.getState().pickerOpen).toBe(false);
    } finally {
      h1.cleanup();
    }

    // 6b: Model renamed xhigh -> max -> upward equivalence still succeeds!
    const maxEquivMenu = makeLiveChatGptMenu({ familyMerged: true });
    const solMax = maxEquivMenu.find(v => v.id === '6.2 Sol')!;
    solMax.choices = solMax.choices.map(c => c.effort === 'xhigh' ? { ...c, effort: 'max' } : c);
    const h2 = createPickerHarness(maxEquivMenu, '6.3 Astra', 3);
    try {
      const ok = await h2.domApi.selectModelSettings('gpt-6-2', 'xhigh', () => true);
      expect(ok).toBe(true);
      expect(h2.getState().currentVersionId).toBe('6.2 Sol');
      expect(h2.getState().choice.effort).toBe('max');
    } finally {
      h2.cleanup();
    }
  });

  it('Test 7 (Section IV non-confusion): distinguishes GPT-6.2 Sol medium/high/xhigh, never confuses GPT-6.2 Astra / GPT-6.2 Sol Work / GPT-6.3 Astra or fuzzy names', async () => {
    const menu = makeLiveChatGptMenu({ familyMerged: true, unreadableAstra: false });
    // Add GPT-6.2 Sol Work under Older models (matches live ChatGPT screenshot!)
    menu.push({
      id: '6.2 Sol Work',
      label: 'GPT-6.2 Sol Work',
      submenu: true,
      choices: [
        { bucket: 0, id: 'gpt-6-2-sol-work', label: 'GPT-6.2 Sol Work', familyId: 'gpt-6-2-sol-work', familyLabel: 'GPT-6.2 Sol Work', effort: 'medium', available: true },
        { bucket: 1, id: 'gpt-6-2-sol-work', label: 'GPT-6.2 Sol Work', familyId: 'gpt-6-2-sol-work', familyLabel: 'GPT-6.2 Sol Work', effort: 'high', available: true },
        { bucket: 2, id: 'gpt-6-2-sol-work', label: 'GPT-6.2 Sol Work', familyId: 'gpt-6-2-sol-work', familyLabel: 'GPT-6.2 Sol Work', effort: 'xhigh', available: true }
      ]
    });

    for (const effort of ['medium', 'high', 'xhigh'] as const) {
      const h = createPickerHarness(menu, '6.3 Astra', 3);
      try {
        const ok = await h.domApi.selectModelSettings('gpt-6-2', effort, () => true);
        expect(ok).toBe(true);
        expect(h.getState().currentVersionId).toBe('6.2 Sol');
        expect(h.getState().choice).toMatchObject({ id: 'gpt-6-2-thinking-wm', effort });
        expect(h.getState().submenuOpenCount).toBe(0);
      } finally {
        h.cleanup();
      }
    }

    // Fuzzy/similar model name MUST NOT match GPT-6.2 Sol or Astra
    const hFuzzy = createPickerHarness(menu, '6.3 Astra', 3);
    try {
      const ok = await hFuzzy.domApi.selectModelSettings('gpt-6-2-sol-pro', 'xhigh', () => true);
      expect(ok).toBe(false);
      expect(hFuzzy.getState().currentVersionId).toBe('6.3 Astra');
    } finally {
      hFuzzy.cleanup();
    }

    // fiber.js lane merging: GPT-6.2 Sol Work with non-base slugs must NOT steal familyId='gpt-6-2'
    const workPower = [
      { powerSettingIndex: 0, model: 'gpt-6-2-work', modelLabel: 'GPT-6.2 Sol Work', labels: { effort: 'Auto' }, reasoningEffort: 'none' },
      { powerSettingIndex: 1, model: 'gpt-6-2-thinking-work', modelLabel: 'GPT-6.2 Sol Work', labels: { effort: 'High' }, reasoningEffort: 'high' }
    ];
    const workSnap = runReadShellPickerSnapshot(
      workPower,
      workPower[1],
      [{ id: '6.2 Sol Work', label: 'GPT-6.2 Sol Work', selected: true }]
    );
    expect(workSnap).not.toBeNull();
    expect(workSnap.choices.every((c: any) => c.familyId !== 'gpt-6-2')).toBe(true);
  });

  it('Test 8 (fiber.js live Sol Instant discovery): refines abbreviated "6.2" under "GPT-6.2 Sol" to "GPT-6.2 Sol" and "6.2 Sol" under "GPT-6.2 Sol Work" to "GPT-6.2 Sol Work" without hardcoded aliases', () => {
    const liveSolPower = [
      { powerSettingIndex: 0, model: 'gpt-6-2-instant', modelLabel: '6.2', labels: { effort: 'Instant' }, reasoningEffort: 'none' },
      { powerSettingIndex: 1, model: 'gpt-6-2-thinking-wm', modelLabel: '6.2', labels: { effort: 'Medium' }, reasoningEffort: 'medium' },
      { powerSettingIndex: 2, model: 'gpt-6-2-thinking-wm', modelLabel: '6.2', labels: { effort: 'High' }, reasoningEffort: 'high' },
      { powerSettingIndex: 3, model: 'gpt-6-2-thinking-wm', modelLabel: '6.2', labels: { effort: 'Extra High' }, reasoningEffort: 'max' }
    ];
    const solSnap = runReadShellPickerSnapshot(
      liveSolPower,
      liveSolPower[0],
      [{ id: '6.2 Sol', label: 'GPT-6.2 Sol', selected: true }]
    );
    expect(solSnap).not.toBeNull();
    expect(solSnap.choices).toHaveLength(4);
    expect(solSnap.choices[0]).toMatchObject({ id: 'gpt-6-2-instant', effort: 'none', familyLabel: 'GPT-6.2 Sol' });
    expect(solSnap.choices[3]).toMatchObject({ id: 'gpt-6-2-thinking-wm', effort: 'xhigh', familyLabel: 'GPT-6.2 Sol' });

    const liveSolWorkPower = [
      { powerSettingIndex: 0, model: 'gpt-6.2-sol-wm', modelLabel: '6.2 Sol', labels: { effort: 'Light' }, reasoningEffort: 'low' },
      { powerSettingIndex: 1, model: 'gpt-6.2-sol-wm', modelLabel: '6.2 Sol', labels: { effort: 'Medium' }, reasoningEffort: 'medium' }
    ];
    const solWorkSnap = runReadShellPickerSnapshot(
      liveSolWorkPower,
      liveSolWorkPower[0],
      [{ id: '6.2 Sol Work', label: 'GPT-6.2 Sol Work', selected: true }]
    );
    expect(solWorkSnap).not.toBeNull();
    expect(solWorkSnap.choices[0]).toMatchObject({ id: 'gpt-6.2-sol-wm', effort: 'low', familyLabel: 'GPT-6.2 Sol Work' });

    // Negative control: Default/Latest generic version MUST NOT rename lane labels
    const defaultSnap = runReadShellPickerSnapshot(
      liveSolPower,
      liveSolPower[0],
      [{ id: 'default', label: 'Default', selected: true }]
    );
    expect(defaultSnap).not.toBeNull();
    expect(defaultSnap.choices[0].familyLabel).toBe('GPT-6.2');
  });

  it('Test 9 (chatgpt-dom.js fail-closed Instant): NEVER silently rounds Instant (none) upward to Light (low) or Medium when model lacks Instant', async () => {
    const menu = makeLiveChatGptMenu({ familyMerged: true });
    menu.push({
      id: '6.2 Sol Work',
      label: 'GPT-6.2 Sol Work',
      submenu: true,
      choices: [
        { bucket: 0, id: 'gpt-6.2-sol-wm', label: 'GPT-6.2 Sol Work', familyId: 'gpt-6.2-sol-wm', familyLabel: 'GPT-6.2 Sol Work', effort: 'low', available: true },
        { bucket: 1, id: 'gpt-6.2-sol-wm', label: 'GPT-6.2 Sol Work', familyId: 'gpt-6.2-sol-wm', familyLabel: 'GPT-6.2 Sol Work', effort: 'medium', available: true }
      ]
    });
    const h = createPickerHarness(menu, '6.3 Astra', 3);
    try {
      const ok = await h.domApi.selectModelSettings('gpt-6.2-sol-wm', 'none', () => true);
      expect(ok).toBe(false);
      // Restored cleanly without silently rounding up to low (Light) or medium!
      expect(h.getState().currentVersionId).toBe('6.3 Astra');
      expect(h.getState().choice.effort).toBe('xhigh');
      expect(h.getState().pickerOpen).toBe(false);
    } finally {
      h.cleanup();
    }
  });
});
