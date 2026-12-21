import { afterEach, expect, it, vi } from 'vitest';
import { closeGeminiContentPage, startContentPage } from './gemini-content-fixture.js';

const conversation = '4f8a9b2c1d3e5f60';
const command = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const attachmentId = '11111111-2222-4333-8444-555555555555';
afterEach(closeGeminiContentPage);

interface Call {
  name: string;
  callId?: string;
  reply?: Record<string, unknown>;
}

async function dispatch(calls: Call[], attachment = false) {
  const page = startContentPage('/app/' + conversation,
    '<user-query><div class="query-text">Summarize the files.</div></user-query>' +
    '<input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>' +
    (attachment ? '<input type="file" multiple>' : '') +
    '<button class="send-button" aria-label="Send"></button></input-area-v2>', {
      activityData: {},
      toolRows: [...new Set(calls.map(c => c.name))].map(name => ({ name, inputSchema: { type: 'object' } })),
      mcpReply: msg => ({ ok: true, status: 200, data: calls[msg.arguments.index]?.reply ??
        { ok: true, content: [{ type: 'text', text: 'fixture' }] } })
    });
  const { win } = page;
  const doc = win.document;
  const host = doc.querySelector('input-area-v2');
  const editor = doc.querySelector('.ql-editor');
  const submissions: string[] = [];
  const files: File[] = [];
  if (attachment) {
    win.DataTransfer = class {
      files: File[] = [];
      items = { add: (file: File) => this.files.push(file) };
    };
    const input = host.querySelector('input');
    Object.defineProperty(input, 'files', { get: () => files, set: value => files.splice(0, files.length, ...value) });
    input.addEventListener('change', () => {
      const tile = doc.createElement('file-preview');
      tile.setAttribute('data-file-name', files[0]!.name);
      host.append(tile);
    });
  }
  host.querySelector('button').addEventListener('click', () => {
    const submitted = editor.textContent;
    submissions.push(submitted);
    win.setTimeout(() => {
      const user = doc.createElement('user-query');
      user.innerHTML = '<div class="query-text"></div>';
      user.firstElementChild.textContent = submitted;
      if (files[0]) {
        const tile = doc.createElement('user-query-file-preview');
        tile.setAttribute('data-file-name', files[0].name);
        user.append(tile);
        host.querySelector('file-preview')?.remove();
      }
      doc.querySelector('main').append(user);
      editor.textContent = editor.innerText = '';
      editor.dispatchEvent(new win.InputEvent('input', { bubbles: true }));
    }, 0);
  });
  await vi.waitFor(() => expect(page.hook()).toBeTruthy());
  page.hook().observe();
  expect(page.hook().armGeminiPrimeMcpTurnForTest(conversation, command, win.CLF_DOM.messages()[0].id)).toBe(true);
  const assistant = doc.createElement('model-response');
  const message = doc.createElement('message-content');
  calls.forEach(({ name, callId }, index) => {
    const pre = doc.createElement('pre');
    const code = doc.createElement('code');
    code.className = 'language-json';
    code.textContent = JSON.stringify({ cos_mcp: true, surface: 'core', name, callId, arguments: { index } });
    pre.append(code);
    message.append(pre);
  });
  assistant.append(message);
  doc.querySelector('main').append(assistant);
  page.hook().observe();
  await vi.waitFor(() => expect(submissions.length).toBe(1), { timeout: 5000 });
  await page.hook().dispatchGeminiNativeMcpIfSettledForTest();
  expect(page.sent.filter(m => m.type === 'gemini_mcp_result_intent')).toHaveLength(1);
  expect(submissions).toHaveLength(1);
  const text = submissions[0]!;
  const rows = [...text.matchAll(/```cos-mcp-result\n([^\n]+)\n```/g)].map(m => JSON.parse(m[1]!));
  return { page, rows, text, files };
}

it.each(['shared-read-id', 'gmc1:shared:0123456789abcdefabcd'])('GF-01 rejects a repeated explicit ID before any dispatch (%s)', async id => {
  const { page, rows } = await dispatch([{ name: 'read' }, { name: 'read', callId: id }, { name: 'update_plan', callId: id }]);
  expect(page.bridgeCalls).toHaveLength(0);
  expect(rows).toHaveLength(3);
  for (const row of rows) expect(row).toMatchObject({ ok: false, error: 'duplicate_call_id' });
});

it('GF-02 reserves statuses and continuation for every executed call, including a later error, without a file input', async () => {
  const raw = 'START ' + 'x"😀'.repeat(9500);
  const { page, rows, text } = await dispatch([
    { name: 'read', reply: { ok: true, content: [{ type: 'text', text: raw }], overflowDocument: { attachmentId, totalChars: raw.length } } },
    { name: 'read', reply: { ok: true, content: [{ type: 'text', text: 'SECOND' }] } },
    { name: 'update_plan', reply: { ok: false, isError: true, content: [{ type: 'text', text: 'THIRD FAILED' }] } }
  ]);
  expect(page.bridgeCalls).toHaveLength(3);
  expect(text.length).toBeLessThanOrEqual(9500);
  expect(rows.map(r => r.callId)).toEqual(page.bridgeCalls.map(call => call.callId));
  expect(rows[0]).toMatchObject({ ok: true, resultIncomplete: true });
  expect(rows[0].result).toMatch(/^START /);
  expect(JSON.stringify(rows[0])).toContain(attachmentId);
  expect(rows[1]).toMatchObject({ ok: true, result: 'SECOND' });
  expect(rows[2]).toMatchObject({ ok: false, error: 'tool_error', result: 'THIRD FAILED' });
});

it.each(['archive', 'no archive', 'client cap'] as const)('GF-02 never calls a shortened TXT attachment complete (%s)', async kind => {
  const prefix = 'x'.repeat(kind === 'client cap' ? 520_000 : 200_000);
  const { page, rows, files, text } = await dispatch([{ name: 'read', reply: {
    ok: true, content: [{ type: 'text', text: prefix }],
    ...(kind === 'archive' ? { overflowDocument: { attachmentId, totalChars: 1_250_000 } } :
      kind === 'no archive' ? { resultIncomplete: true } : {})
  } }], true);
  expect(files).toHaveLength(1);
  expect(page.bridgeCalls).toHaveLength(1);
  expect(rows[0]).toMatchObject({ ok: true, resultIncomplete: true });
  expect(text).not.toContain('Complete tool output');
  expect(text).toContain('Do not rerun');
  if (kind === 'archive') {
    expect(text).toContain(attachmentId);
    expect(text).toContain('read_session_document');
  } else expect(text).not.toContain('read_session_document');
});

it('GF-02 marks omissions inline as well, when the bridge had more than 100 items', async () => {
  const { rows } = await dispatch([{ name: 'read', reply: { ok: true,
    content: Array.from({ length: 101 }, (_, i) => ({ type: 'text', text: String(i) })) } }]);
  expect(rows[0]).toMatchObject({ ok: true, resultIncomplete: true });
});

it('GF-02 refuses to serialize a partial manifest if even the required statuses do not fit', async () => {
  const page = startContentPage('/app', '');
  await vi.waitFor(() => expect(page.hook()).toBeTruthy());
  expect(page.hook().boundedGeminiMcpResult([
    { callId: 'first', name: 'read', surface: 'core', ok: true, output: 'short' },
    { callId: 'second', name: 'read', surface: 'core', ok: false, error: 'tool_error', output: 'bad' }
  ], 150)).toBeNull();
});
