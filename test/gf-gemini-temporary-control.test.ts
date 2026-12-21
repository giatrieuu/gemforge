import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';

const source = readFileSync(new URL('../extension/chatgpt-dom.js', import.meta.url), 'utf8');
const owned = { ownedHelper: true };
const off = '<button aria-label="Bật chế độ trò chuyện tạm thời" aria-pressed="false"><span>Trò chuyện tạm thời</span></button>';
let dom: JSDOM | undefined;
afterEach(() => dom?.window.close());

function page(html: string, path = '/app?temporary-chat=true&cos-input=fake') {
  dom = new JSDOM('<!doctype html><body>' + html + '</body>', {
    url: 'https://gemini.google.com' + path, runScripts: 'outside-only', pretendToBeVisual: true
  });
  const win = dom.window;
  const doc = win.document;
  Object.defineProperty(win.HTMLElement.prototype, 'getClientRects', {
    configurable: true,
    value() { return this.hidden || this.style.display === 'none' ? [] : [{ width: 40, height: 40 }]; }
  });
  const clicks: string[] = [];
  doc.addEventListener('click', e => clicks.push((e.target as HTMLElement).id || 'button'), true);
  win.eval(source);
  const api = win.CLF_DOM as {
    temporaryChatReady(): boolean;
    confirmTemporaryChatIntroduction(proof?: { ownedHelper: boolean }): string;
  };
  return { doc, clicks, win, check: api.confirmTemporaryChatIntroduction, ready: api.temporaryChatReady };
}

describe('GF Gemini Temporary Chat: helper-only native control', () => {
  it('never takes URL or page attributes for ownership, even on an empty /app', () => {
    const p = page('<main><header>' + off + '</header></main>');
    p.doc.documentElement.setAttribute('data-clf-want-temporary', '1');
    expect(p.ready()).toBe(false);
    expect(p.check()).toBe('not-owned');
    expect(p.check({ ownedHelper: false })).toBe('not-owned');
    expect(p.clicks).toEqual([]);
  });

  it('ignores label spans in main; clicks once even when the button remounts; waits for native proof', () => {
    const p = page('<main><header>' + off + '</header></main>');
    expect(p.ready()).toBe(false);
    expect(p.check(owned)).toBe('toggle-clicked');
    expect(p.ready()).toBe(false);
    p.doc.querySelector('header')!.innerHTML = off;
    p.win.Date.now = () => 2e12;
    expect(p.check(owned)).toBe('toggle-pending');
    p.win.history.replaceState({}, '', '/app');
    const button = p.doc.querySelector('button')!;
    button.setAttribute('aria-pressed', 'true');
    button.setAttribute('aria-label', 'Tắt chế độ trò chuyện tạm thời');
    expect(p.ready()).toBe(true);
    expect(p.check(owned)).toBe('mode-confirmed');
    button.setAttribute('aria-pressed', 'false');
    button.setAttribute('aria-label', 'Bật chế độ trò chuyện tạm thời');
    expect(p.ready()).toBe(false);
    expect(p.check(owned)).toBe('toggle-pending');
    expect(p.clicks).toEqual(['button']);
  });

  it.each([
    '<button title="Turn on Temporary Chat"></button>',
    '<button aria-label="Bật tính năng Trò chuyện tạm thời"></button>',
    '<button mattooltip="Bật cuộc trò chuyện tạm thời"></button>',
    '<button aria-describedby="tip"></button><span id="tip" hidden>Turn on temporary chat</span>',
    '<div role="switch" aria-checked="false" aria-label="Temporary chat"></div>',
    '<button data-test-id="temp-chat-button" aria-pressed="false"></button>'
  ])('recognizes an off control in the top bar: %s', html => {
    const p = page('<header>' + html + '</header>', '/app');
    expect(p.ready()).toBe(false);
    expect(p.check(owned)).toBe('toggle-clicked');
    expect(p.clicks).toEqual(['button']);
    expect(p.ready()).toBe(false);
  });

  it.each([
    '<button aria-label="Turn off Temporary Chat"></button>',
    '<button title="Tắt cuộc trò chuyện tạm thời"></button>',
    '<button aria-label="Temporary chat" aria-pressed="true"></button>',
    '<button data-test-id="temp-chat-close-button"></button>',
    '<temp-chat-banner></temp-chat-banner>',
    '<main><h1>Cuộc trò chuyện tạm thời</h1></main>'
  ])('does not toggle off an active mode: %s', html => {
    const p = page(html);
    expect(p.check(owned)).toBe('mode-confirmed');
    expect(p.ready()).toBe(true);
    expect(p.clicks).toEqual([]);
  });

  it.each([
    '<button aria-pressed="false" class="active" title="Temporary chat" disabled></button>',
    '<button data-test-id="temp-chat-help" aria-pressed="true"></button>',
    '<button aria-label="Temporary chat" class="not-active"></button>',
    '<button aria-label="Temporary chat" aria-pressed="true" aria-checked="false"></button>',
    '<button aria-label="Turn off temporary chat" aria-pressed="false"></button>',
    '<button hidden aria-label="Turn off Temporary chat"></button>',
    '<button aria-label="Main menu" data-test-id="side-nav-menu-button"></button>',
    '<main><div>Temporary chat</div><span>Temporary chat</span></main>',
    '<main><div role="tooltip">Temporary chat</div></main>',
    '<main><button aria-label="Turn on temporary chat" aria-pressed="false"></button><h1>Temporary chat</h1></main>',
    '<main><div class="markdown"><button title="Turn on Temporary chat"></button><h1>Temporary chat</h1></div></main>',
    '<main><rich-textarea><button title="Turn on Temporary chat"></button><h1>Temporary chat</h1></rich-textarea></main>',
    '<main><user-query>prior</user-query></main>' + off,
    '<main><rich-textarea><div class="ql-editor" contenteditable="true">draft</div></rich-textarea></main>' + off,
    '<div role="dialog"><button>OK</button></div>' + off,
    '<main><h1>Temporary chat</h1><button aria-label="Turn off temporary chat" aria-pressed="false"></button></main>',
    '<main><article><h1>Temporary chat</h1>' + off + '</article></main>',
    '<nav><conversation-item><button aria-selected="true">Temporary chat</button></conversation-item></nav>',
    off + off
  ])('does not trust or click an ambiguous or unrelated control: %s', html => {
    const p = page(html);
    expect(p.ready()).toBe(false);
    expect(['toggle-missing', 'toggle-ambiguous']).toContain(p.check(owned));
    expect(p.clicks).toEqual([]);
  });

  it('does not change an existing conversation even when it looks empty', () => {
    const p = page(off, '/app/existing?temporary-chat=true');
    expect(p.check(owned)).toBe('not-owned');
    expect(p.clicks).toEqual([]);
  });

  it('acknowledges a recognized intro once, not as proof of the mode', () => {
    const p = page('<main><div role="dialog"><h2>Cuộc trò chuyện tạm thời</h2><button>Hủy</button><button id="ok">Đã hiểu</button></div></main>');
    expect(p.check()).toBe('not-owned');
    expect(p.ready()).toBe(false);
    expect(p.check(owned)).toBe('intro-confirmed');
    expect(p.check(owned)).toBe('toggle-pending');
    expect(p.ready()).toBe(false);
    p.doc.querySelector('[role="dialog"]')!.remove();
    expect(p.ready()).toBe(false);
    p.doc.querySelector('main')!.innerHTML = '<h1>Temporary chat</h1>';
    expect(p.ready()).toBe(true);
    expect(p.clicks).toEqual(['ok']);
  });
});
