import type { AppState } from '../shared/types.js';
import { ago } from './dom.js';
import { t, ui } from './i18n.js';

type Status = AppState['status'];

/** A local listener can coexist with an offline, absent, or live remote Core. */
export function paintChatGPTConnection(status: Status, statusLabel: string): void {
  const core = status.surfaces.find(s => s.id === 'core');
  const node = document.getElementById('connectionPopoverConnector')!;
  const title = document.getElementById('connectionPopoverTitle')!;
  const row = node.parentElement!;
  const closing = status.state === 'disconnecting';
  const localOnly = status.localMcpReady === true && status.state === 'disconnected';
  const published = status.state === 'connected' && core?.available === true && core.state === 'live';
  const reached = published && core.lastRequestAt != null;
  const pending = status.state === 'starting-server' || status.state === 'connecting-tunnel' ||
    (status.state === 'connected' && core?.state === 'starting');
  row.dataset.tone = closing ? 'closing' : reached ? 'ok' : published || pending ? 'wait' : localOnly ? 'idle' : 'bad';
  const detail = (): string => closing ? t('Disconnecting…')
    : localOnly ? t('ChatGPT not connected. Only the local bridge is ready.')
    : reached ? t('Reached {0}', [ago(core.lastRequestAt)])
    : published ? t('Core published; waiting for a ChatGPT request.')
    : pending ? t('Core is still connecting.')
    : status.state === 'connected' ? t('Core has no live connection.') : t(statusLabel);
  ui(node, 'textContent', detail);
  ui(row, 'title', detail);
  ui(title, 'title', () => published && status.handshakeAt !== null
    ? t('verified {0}', [ago(status.handshakeAt)]) : detail());
}

/** Diagnostic projection only. No access grant, retry, refresh, provider call or turn-level verdict. */
export function workerPreflight(next: AppState): { local: string; browser: string; provider: string; prompt: string } {
  const { config, status, bridge } = next;
  const core = status.surfaces.find(s => s.id === 'core');
  const schema = next.connectorSchemas?.core;
  const refresh = next.connectorRefresh?.core;
  const enabled = config.multiAgent.enabled === true;
  const live = status.state === 'connected' && core?.available === true && core.state === 'live';
  const local = !enabled ? t('Sub-agents are off. Check the Sub-agents switch under Permissions.')
    : !live ? t('Core is not live for ChatGPT. Check the connection in Setup.')
    : !schema || typeof next.coreAgentsPublished !== 'boolean' ? t('Waiting for the current Core tool list.')
    : !next.coreAgentsPublished ? t('Core is not listing the agents tool. Check Permissions and Setup.')
    : t('Core lists agents locally.');
  const cos = config.ui.chatBrowser === 'cos';
  const ext = bridge.externalExtension;
  const present = bridge.running && bridge.paired && !bridge.disconnected && bridge.present &&
    (cos ? bridge.cosExtension?.present : ext?.present);
  const browser = !enabled ? '' : !present
    ? t('Browser extension not detected for the selected browser. Check Setup.')
    : !cos && ext?.chatgptAccess === false ? t('The extension reports no access to ChatGPT. Review the selected browser.')
    : !cos && ext?.signedIn === false ? t('The extension reports ChatGPT is signed out. Check the intended profile.')
    : t('Browser extension detected.');
  const provider = !enabled || !live || !schema || next.coreAgentsPublished !== true ? ''
    : next.pluginRefreshUnreadable || !refresh || refresh.schemaId !== schema
      ? t('Tool list confirmation is unavailable for this connection.')
    : refresh.state === 'current' && next.confirmedConnectorSchemas?.core === schema
      ? t('ChatGPT confirmed this Core tool list.')
    : refresh.state === 'refreshing' ? t('Waiting for ChatGPT to confirm the tool list.')
    : refresh.state === 'manual' || refresh.state === 'failed' || refresh.state === 'pending'
      ? t('Check Core under Plugins in ChatGPT. Its tool list is not confirmed.')
    : refresh.responding === true ? t('Core handled a tool call. The full tool list is unconfirmed.')
    : t('Tool list confirmation is unavailable for this connection.');
  const prompt = !enabled ? '' : config.ui.mentionPlugins === true
    ? t('Ordinary prompts prefer Plugins over Core. Check which app is attached.')
    : config.ui.mentionCore === false ? t('Core is not mentioned automatically on ordinary prompts.') : '';
  return { local, browser, provider, prompt };
}

export function paintWorkerPreflight(next: AppState): void {
  const group = document.getElementById('chatGPTWorkerChecks');
  if (!group) return;
  const labels = group.querySelectorAll<HTMLElement>('[data-worker-check]');
  const values = workerPreflight(next);
  for (const label of labels) {
    const key = label.dataset.workerCheck as keyof typeof values;
    label.hidden = !values[key];
    if (values[key]) ui(label, 'textContent', () => workerPreflight(next)[key]);
    else ui(label, 'textContent', () => '');
  }
}
