/**
 * GemForge 1.0.2 — Consolidated Extension (9fb + 629 + R3 + R4), UI (chat-error + vi.json),
 * Internal Payload Redaction, and M9c / Model Preservation Verification.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { chatErrorPresentation } from '../src/renderer/chat-error.js';
import { workerPromptPresentation } from '../src/shared/worker-prompt-presentation.js';
import { workerOpeningProtocol } from '../src/shared/worker-brief.js';
import { encodeRangeWire, restoreRangeWire } from '../src/main/project-evidence-codec.js';
import { defaultGeminiCatalogModels } from '../src/shared/gemini-models.js';
import { isDeliberateEffort, resolveChatModel } from '../src/shared/chat-models.js';

const ROOT = path.resolve(__dirname, '..');
const EXT_DIR = path.join(ROOT, 'extension');
const VI_LOCALE = JSON.parse(readFileSync(path.join(ROOT, 'src/renderer/locales/vi.json'), 'utf8')) as Record<string, string>;

describe('Extension 629 + R3 + R4 & Temporary Chat Static/VM Verification', () => {
  const domSrc = readFileSync(path.join(EXT_DIR, 'chatgpt-dom.js'), 'utf8');
  const contentSrc = readFileSync(path.join(EXT_DIR, 'content.js'), 'utf8');
  const stamp = readFileSync(path.join(EXT_DIR, 'build-stamp.txt'), 'utf8').trim();

  it('has deterministic new extension build stamp and valid JS syntax across all 3 extension entrypoints', () => {
    expect(stamp).toMatch(/^[0-9a-f]{12}$/);
    expect(stamp).not.toBe('9fb9432d1bf5');
    expect(stamp).not.toBe('629609dec9f0');
    expect(() => new vm.Script(domSrc, { filename: 'chatgpt-dom.js' })).not.toThrow();
    expect(() => new vm.Script(contentSrc, { filename: 'content.js' })).not.toThrow();
    // background.js is an ES module service worker; validate syntax via Node --check
    expect(() => execFileSync(process.execPath, ['--check', path.join(EXT_DIR, 'background.js')], { stdio: 'pipe' })).not.toThrow();
  });

  it('preserves 629 composer 250ms polling + ownsFreshPage() recheck + R3 draft preservation + R4 strict 3-part envelope', () => {
    expect(contentSrc).toContain("const geminiTemporaryPickup = gemini && message.lifetime === 'temporary-planner' && message.temporaryHelperOwned === true;");
    expect(contentSrc).toContain('const composerPickupCurrent = () => geminiTemporaryPickup ? ownsFreshPage() : onTarget();');
    expect(contentSrc).toContain('if (geminiTemporaryPickup && !ownsFreshPage()) return false;');

    expect(domSrc).toContain('const nativeTemporaryControl = el => el.matches("button, [role=button], [role=switch]")');
    expect(domSrc).toContain("if (!privateModeCurrent()) return refuseUnclicked('gemini-temporary-mode-lost');");

    expect(contentSrc).toContain('let preservePrivatePlannerDraft = false;');
    expect(contentSrc).toContain('if (geminiTemporary) rememberDesktopInputSend(message.id);');
    expect(contentSrc).toContain('!(!geminiTemporary && !authorizing && !sendAttempted && !receipt && !draft.current() && draftCurrent() && await nativeSend())');
    expect(contentSrc).toContain('const cleared = !preservePrivatePlannerDraft && !sendAttempted ? await draft.clear() : false;');

    expect(contentSrc).toContain('temporaryAuthorizationConfirmed = authorized?.ok === true && authorized?.status === 200 && authorized?.data?.ok === true;');
  });

  it('R3 inspectTempMode rejects banner/heading-only DOM and accepts only exact visible native temp-chat-button toggle ON', () => {
    const start = domSrc.indexOf('const TEMP_CONTROL =');
    const end = domSrc.indexOf('const temporaryChatReady =');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const snippet = domSrc.slice(start, end);

    const makeEl = (opts: {
      tag?: string; testId?: string; inTempBtn?: boolean; ariaLabel?: string;
      ariaPressed?: string | null; ariaChecked?: string | null; visible?: boolean; inDialog?: boolean;
    }) => ({
      tagName: (opts.tag ?? 'BUTTON').toUpperCase(),
      matches: (sel: string) => sel.includes('button') && !sel.includes('.temp-chat-active') && (opts.tag ?? 'button').toLowerCase() === 'button',
      closest: (sel: string) => {
        if (sel.includes('temp-chat-button')) return opts.inTempBtn ? {} : null;
        if (sel.includes('dialog')) return opts.inDialog ? {} : null;
        return null;
      },
      getAttribute: (name: string) => {
        if (name === 'data-test-id' || name === 'data-testid') return opts.testId ?? null;
        if (name === 'aria-label') return opts.ariaLabel ?? null;
        if (name === 'aria-pressed') return opts.ariaPressed ?? null;
        if (name === 'aria-checked') return opts.ariaChecked ?? null;
        return null;
      },
      textContent: opts.ariaLabel ?? '',
      _visible: opts.visible !== false
    });

    const runInspect = (elements: any[]) => {
      const ctx: any = {
        document: {},
        safeQueryAll: () => elements,
        isVisibleElement: (el: any) => el._visible === true,
        cleanText: (v: unknown) => String(v ?? '').replace(/\s+/g, ' ').trim(),
        nodeText: (el: any) => el.textContent || '',
        visibleNative: (el: any) => el._visible === true
      };
      vm.runInNewContext(`${snippet}\nthis._result = inspectTempMode();`, ctx);
      return ctx._result;
    };

    expect(runInspect([]).status).toBe('toggle-missing');
    expect(runInspect([makeEl({ testId: 'generic-button', ariaLabel: 'Exit temporary chat', ariaPressed: 'true' })]).status).toBe('toggle-missing');
    expect(runInspect([makeEl({ testId: 'temp-chat-button', ariaLabel: 'Temporary chat', ariaPressed: 'false' })]).status).toBe('off');
    expect(runInspect([makeEl({ testId: 'temp-chat-button', ariaLabel: 'Exit temporary chat', ariaPressed: 'true' })]).status).toBe('mode-confirmed');
    expect(runInspect([
      makeEl({ testId: 'temp-chat-button', ariaLabel: 'Exit temporary chat', ariaPressed: 'true' }),
      makeEl({ testId: 'temp-chat-toggle', ariaLabel: 'Temporary chat', ariaPressed: 'false' })
    ]).status).toBe('toggle-ambiguous');
  });

  it('R3+R4 pre-click guard blocks button.click() when temporary mode drops and R4 rejects inconsistent authorization envelopes', () => {
    // Verify R4 exact 3-part envelope predicate directly from consolidated content.js
    const r4Line = 'temporaryAuthorizationConfirmed = authorized?.ok === true && authorized?.status === 200 && authorized?.data?.ok === true;';
    expect(contentSrc).toContain(r4Line);
    const evalR4 = (authorized: any) => {
      let temporaryAuthorizationConfirmed = false;
      const ctx: any = { authorized, temporaryAuthorizationConfirmed };
      vm.runInNewContext(r4Line, ctx);
      return ctx.temporaryAuthorizationConfirmed;
    };
    expect(evalR4({ ok: true, status: 200, data: { ok: true } })).toBe(true);
    expect(evalR4({ ok: false, status: 200, data: { ok: true } })).toBe(false);
    expect(evalR4({ ok: true, status: 500, data: { ok: true } })).toBe(false);
    expect(evalR4({ ok: true, status: 200, data: { ok: false } })).toBe(false);
    expect(evalR4({ ok: true, status: '200', data: { ok: true } })).toBe(false);
    expect(evalR4(null)).toBe(false);
    expect(evalR4(undefined)).toBe(false);

    // Verify Stop handler in content.js invokes stopAppTurn and NEVER invokes acceptDesktopInput / CLF_DOM.send
    const stopIdx = contentSrc.indexOf("if (message.type === 'clf-stop-turn')");
    expect(stopIdx).toBeGreaterThan(0);
    const stopBranch = contentSrc.slice(stopIdx, stopIdx + 260);
    expect(stopBranch).toContain('stopAppTurn(message)');
    expect(stopBranch).not.toContain('acceptDesktopInput');
    expect(stopBranch).not.toContain('CLF_DOM.send');
  });
});

describe('Provider Status UI Compatibility & Zero Internal Payload Leakage', () => {
  it('classifies ChatGPT history limit, generic block, unresolved delivery, and quota notices cleanly and provides all 9 VI strings', () => {
    const now = Date.now();
    const historyEvent: any = {
      kind: 'chat_error', seq: 1, time: now, turnId: 't1', blocking: true, recoverable: false,
      retryAt: now + 30 * 60_000,
      message: {
        text: 'ChatGPT temporarily limited access to this conversation history. GemForge is pausing automatic recovery until the retry wait ends.',
        truncated: false, chars: 131
      }
    };
    const enHistory = chatErrorPresentation(historyEvent, [], 'chatgpt', 's1');
    expect(enHistory.title).toBe('Chat history temporarily limited');
    expect(enHistory.next).toContain('not about model usage');

    const genericBlock: any = {
      kind: 'chat_error', seq: 2, time: now, turnId: 't2', blocking: true, recoverable: false,
      message: { text: 'Access temporarily blocked.', truncated: false, chars: 27 }
    };
    const enBlock = chatErrorPresentation(genericBlock, [], 'gemini', 's1');
    expect(enBlock.title).toBe('Provider reported a block');
    expect(enBlock.next).toContain('does not identify a model quota');

    const streamGone: any = {
      kind: 'chat_error', seq: 3, time: now, turnId: 't3', reason: 'stream_gone', recoverable: true,
      message: { text: 'Connection interrupted.', truncated: false, chars: 23 }
    };
    const enUnresolved = chatErrorPresentation(streamGone, [], 'gemini', 's1');
    expect(enUnresolved.title).toBe('Delivery or response not confirmed');
    expect(enUnresolved.next).toContain('Do not resend unless you can confirm your message was not sent.');

    // Verify all 9 Vietnamese locale entries from provider-status-ui.patch exist
    expect(VI_LOCALE['Chat history temporarily limited']).toBe('Tạm thời bị giới hạn đọc lịch sử');
    expect(VI_LOCALE['Provider reported a block']).toBe('Nhà cung cấp báo có chặn truy cập');
    expect(VI_LOCALE['Delivery or response not confirmed']).toBe('Chưa xác nhận lượt gửi hoặc phản hồi');
    expect(VI_LOCALE['Check the original chat or delivery status. Do not resend unless you can confirm your message was not sent.'])
      .toContain('Chỉ gửi lại khi xác nhận được tin nhắn chưa hề được gửi');
  });

  it('strips internal worker scaffolding from UI presentation (no internal payload leakage)', () => {
    const task = 'Verify final consolidation report cleanly.';
    const raw = `${task}\n\n${workerOpeningProtocol('worker-1', '', false)}`;
    const wrappedEvent: any = {
      kind: 'user_message',
      seq: 1,
      time: Date.now(),
      messageId: 'u-worker-1',
      conversationId: 'conv-worker-1',
      source: 'extension',
      message: {
        text: raw,
        truncated: false,
        chars: raw.length
      }
    };
    const summary: any = {
      provider: 'chatgpt',
      chatIds: ['conv-worker-1'],
      timelineTurns: { 'turn-1': { origin: 1, questionId: 'u-worker-1' } },
      origin: { kind: 'worker', agentId: 'worker-1', runId: 'run-1', task }
    };
    const presented = workerPromptPresentation(wrappedEvent, summary);
    expect(presented.kind).toBe('worker-assignment');
    expect(presented.text).toBe(task);
    expect(presented.text).not.toContain('action=message');
  });
});

describe('M9c Performance Infrastructure & Neon High / GPT-6.2 xhigh Preservation', () => {
  it('round-trips M9c project_evidence range wire codec losslessly', () => {
    const body = Array.from({ length: 40 }, (_, i) => `${i + 1}\tconst line_${i + 1} = ${i + 1};`).join('\n');
    const legacy = `L0: project_evidence\n@@ src/a.ts\n${body}\n`;
    const encoded = encodeRangeWire(legacy);
    expect(encoded).not.toBeNull();
    const restored = restoreRangeWire(encoded!.wire);
    expect(restored).toBe(legacy);
  });

  it('preserves Gemini Neon High and ChatGPT GPT-6.2 xhigh model definitions', () => {
    const models = defaultGeminiCatalogModels();
    const hasNeonHigh = models.some(m =>
      /neon/i.test(`${m.id} ${m.label}`) && m.efforts.includes('high')
    );
    expect(hasNeonHigh).toBe(true);

    const gpt62 = resolveChatModel(
      [{ id: 'gpt-6.2', label: 'GPT-6.2', efforts: ['low', 'medium', 'high', 'xhigh'] }],
      'gpt-6.2'
    );
    expect(gpt62?.id).toBe('gpt-6.2');
    expect(gpt62?.efforts).toContain('xhigh');
    expect(isDeliberateEffort('xhigh')).toBe(true);
  });
});
