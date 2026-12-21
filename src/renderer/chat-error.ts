import type { SessionEvent } from '../shared/session.js';
import type { ChatProvider } from '../shared/chat-provider.js';
import { positionOf } from '../shared/chronology.js';
import { chatErrorDisplayText, chatErrorMessageKey, CONVERSATION_DELETED } from '../shared/chat-error.js';
import { stripDisplayedMcpToolBlocks } from '../shared/user-prompt.js';
import { withoutMessageReaction } from '../shared/message-reaction.js';
import { currentLanguage, t } from './i18n.js';

type ChatError = Extract<SessionEvent, { kind: 'chat_error' }>;

// Legacy events lack a history-limit reason; recognize the exact stock EN/VI notice only.
// A deadline alone never identifies the scope or proves the message was not sent.
const HISTORY_LIMIT_NOTICE = new Set([
  "ChatGPT temporarily limited access to this conversation history. GemForge is pausing automatic recovery until the retry wait ends.",
  "ChatGPT tạm thời giới hạn quyền truy cập lịch sử cuộc trò chuyện này. GemForge tạm dừng khôi phục tự động cho đến khi hết thời gian chờ.",
]);

/** Project legacy reload duplicates without rewriting their forensic history. */
export function duplicateChatErrors(history: readonly SessionEvent[]): Set<number> {
  const duplicates = new Set<number>();
  let question: number | undefined;
  const notices = new Map<string, number>();
  for (const event of [...history].sort((a, b) => positionOf(a) - positionOf(b))) {
    if (event.kind === 'user_message') { question = positionOf(event); notices.clear(); }
    if (event.kind !== 'chat_error' || event.recoverable !== true || question === undefined) continue;
    const key = chatErrorMessageKey(event.message.text, true);
    if (notices.has(key)) duplicates.add(event.seq);
    else notices.set(key, event.seq);
  }
  return duplicates;
}

/** The retry time as a clock time, with the day when the wait ends on another day than the notice. */
function retryTime(retryAt: number, noticedAt: number): string {
  const at = new Date(retryAt), language = currentLanguage();
  const clock = at.toLocaleTimeString(language, { hour: 'numeric', minute: '2-digit' });
  return at.toDateString() === new Date(noticedAt).toDateString() ? clock
    : `${at.toLocaleDateString(language, { month: 'short', day: 'numeric' })}, ${clock}`;
}

/**
 * Notices already seen resolved. Resolution is final (the turn later completed), but the rows that
 * prove it can lie outside the loaded page: scrolling up dropped them and drew the notice red again,
 * green once they reloaded, red on the next page (2026-10-12).
 */
const resolvedNotices = new Set<string>();
const RESOLVED_NOTICES_LIMIT = 1000;
/** Provider-turn completion alone is not a user reply: a final can ask for another tool. */
export function geminiReplyVisible(event: Extract<SessionEvent, { kind: 'assistant_message' }>): boolean {
  if (!event.final || event.retracted || event.message.truncated) return false;
  const displayed = stripDisplayedMcpToolBlocks(event.message.text);
  return !displayed.stripped && !!withoutMessageReaction(displayed.text).trim();
}

/** Presentation only: never infer send/reload authority from error prose. */
export function chatErrorPresentation(error: ChatError, history: readonly SessionEvent[] = [], provider?: ChatProvider, sessionId?: string | null) {
  const text = error.message.text.trim();
  if (text === CONVERSATION_DELETED) return { title: t('Chat deleted in ChatGPT'),
    message: t('ChatGPT no longer has this chat, so nothing more can be sent to it.'),
    next: t('Start a new chat to continue. This history stays in the app.'), resolved: false, reloaded: false };
  const stalled = text.startsWith('No visible progress for ten minutes.');
  const geminiQuota = error.reason === 'gemini_quota_exhausted';
  const agyQuota = error.reason === 'agy_quota_exhausted';
  const effectiveProvider: ChatProvider = agyQuota || error.turnId?.startsWith('agy-')
    ? 'agy'
    : geminiQuota
      ? 'gemini'
      : (provider ?? 'chatgpt');
  const key = JSON.stringify([sessionId, effectiveProvider, error.seq, error.time, error.turnId, error.message.text]);
  const thinking = effectiveProvider === 'chatgpt' && text === 'Thinking failed';
  const deadline = error.blocking === true && typeof error.retryAt === 'number' && Number.isFinite(error.retryAt) &&
    error.retryAt > error.time && error.retryAt - error.time <= 24 * 60 * 60_000 ? error.retryAt : null;
  const historyLimited = effectiveProvider === 'chatgpt' && error.reason === undefined &&
    error.recoverable === false && deadline !== null && HISTORY_LIMIT_NOTICE.has(text);
  const unresolvedDelivery = error.reason === 'stream_gone' || stalled;
  const accessLimited = !geminiQuota && !agyQuota && error.blocking === true;
  const title = geminiQuota ? t('Gemini quota reached')
    : agyQuota ? t('AGY quota reached')
    : historyLimited ? t('Chat history temporarily limited')
    : accessLimited ? t('Provider reported a block')
    : thinking ? t('Thinking failed')
    : stalled ? t('Response stalled')
    : unresolvedDelivery ? t('Delivery or response not confirmed')
    : effectiveProvider === 'agy' ? t('AGY reported a problem')
    : effectiveProvider === 'gemini' ? t('Gemini reported a problem')
    : t('ChatGPT reported a problem');
  // Older recordings described our open-turn bookkeeping as native generation.
  const message = thinking ? t('ChatGPT’s page reported a failure. This does not prove the work stopped.')
    : stalled ? t('No visible progress for ten minutes. The app could not confirm that this turn finished.') : chatErrorDisplayText(error.message.text, error.recoverable === true);
  const checkDelivery = t('Check the original chat or delivery status. Do not resend unless you can confirm your message was not sent.');
  const deliveryHint = geminiQuota || agyQuota
    ? t('Wait for the usage limit to reset. Choose another provider for new work only after confirming the previous turn never started or has finished.')
    : historyLimited && deadline !== null
      ? t('ChatGPT limited reading this chat history. This notice is not about model usage. Check the history no earlier than {0}.', [retryTime(deadline, error.time)])
      : accessLimited
        ? deadline !== null
          ? t('Check the provider notice again no earlier than {0}. The notice does not identify a model quota.', [retryTime(deadline, error.time)])
          : t('Check the provider notice before continuing. The notice does not identify a model quota.')
        : effectiveProvider === 'agy' ? t('Check the selected AGY model and settings before continuing.') : '';
  let next = deliveryHint ? `${deliveryHint} ${checkDelivery}`
    : thinking ? t('You can send a follow-up. Automatic recovery, when allowed, refreshes the page and waits five minutes before a queued continuation; new work postpones it.')
    : checkDelivery;

  // Use the existing recorded repair row, bounded by the next question/error.
  // Never borrow another turn's recovery, or treat a reload receipt as completion.
  let repair: Extract<SessionEvent, { kind: 'progress' }> | undefined;
  let continued = 0;
  let completed = 0;
  const duplicates = duplicateChatErrors(history);
  const question = history.filter(event => event.kind === 'user_message' && positionOf(event) < error.seq)
    .reduce((latest, event) => Math.max(latest, positionOf(event)), 0);
  // The error budget belongs to this question, including an earlier, different
  // transport notice. Only a confirmed app receipt can explain a spent reload.
  const earlierReload = question && error.recoverable === true ? history.find(event =>
    event.kind === 'progress' && event.source === 'app' && event.progressId?.startsWith('browser-repair:') &&
    positionOf(event) > question && event.seq < error.seq &&
    /^(?:Reloaded|Reopened) chat to recover an interrupted response\.$/.test(event.message.text)) : undefined;
  for (const event of [...history].sort((a, b) => positionOf(a) - positionOf(b))) {
    if ((event.kind === 'assistant_message' ? event.seq : positionOf(event)) <= error.seq || duplicates.has(event.seq)) continue;
    if (event.kind === 'user_message' || event.kind === 'chat_error' ||
        (!question && event.kind === 'turn_start' && event.turnId !== error.turnId)) break;
    if (effectiveProvider !== 'gemini' && error.turnId && event.turnId === error.turnId && event.kind === 'turn_end' && event.outcome === 'completed') {
      completed = Math.max(completed, event.seq);
    }
    if (event.kind === 'assistant_message' && event.final === true &&
        (question ? positionOf(event) > question : effectiveProvider === 'gemini' && !!error.turnId && event.turnId === error.turnId) &&
        (event.finalContentSeq ?? event.seq) > error.seq) {
      // Gemini's native assistant message can be final for a provider turn
      // yet contain only another tool request (or prose plus a tool request).
      // A late observation of that row must never turn an interruption green.
      if (effectiveProvider !== 'gemini' || geminiReplyVisible(event))
        completed = Math.max(completed, event.finalContentSeq ?? event.seq);
    }
    if ((question || (error.turnId && event.turnId === error.turnId)) && event.time > error.time &&
        (event.kind === 'tool_call' || (event.kind === 'turn_start' && event.source === 'app'))) {
      continued = Math.max(continued, positionOf(event));
    }
    if (event.source === 'app' && event.kind === 'progress' && event.progressId?.startsWith('browser-repair:') &&
        (question || !event.turnId || (!!error.turnId && event.turnId === error.turnId))) repair = event;
  }
  // The memory answers only when this page holds no completion of its own; a completion followed
  // by more work on this page outranks it, as it always did.
  if (completed && completed <= continued) resolvedNotices.delete(key);
  if (completed > continued || (!completed && resolvedNotices.has(key))) {
    if (resolvedNotices.size >= RESOLVED_NOTICES_LIMIT) resolvedNotices.delete(resolvedNotices.values().next().value!);
    resolvedNotices.add(key);
    return { title: t('Recovered after interruption'), message, resolved: true, reloaded: false, next: t('This turn later completed. You can continue with a new message.') };
  }
  const repairApplies = !accessLimited && !geminiQuota && !agyQuota;
  const reloaded = repairApplies && !!repair && /^(?:Reloaded|Reopened) chat\b/.test(repair.message.text);
  const errorReloaded = earlierReload || (reloaded && repair?.message.text.endsWith('an interrupted response.'));
  const reloadPolicy = errorReloaded && repairApplies
    ? t('We reload on an error only once per chat and turn. Further errors wait for tool calls to stop and the silence window before another reload.') : '';
  if (repair && repairApplies) next = `${repair.message.text} ${thinking
    ? t('You can send a follow-up. After a confirmed refresh, automatic continuation waits five minutes and checks for new work before sending.')
    : reloadPolicy || checkDelivery}`;
  else if (reloadPolicy) next = `${t('This turn already received its automatic error reload.')} ${reloadPolicy}`;
  if (continued) {
    const work = t('Work continued after this notice. Queued messages still wait until sending is safe.');
    next = repair || reloadPolicy || deliveryHint || unresolvedDelivery ? `${next} ${work}`
      : t('Work continued after this notice. Automatic continuation waits for work to settle; the failed page alone does not trigger another message.');
  } else if (reloaded && reloadPolicy) next += ` ${t('Queued messages still wait until sending is safe.')}`;
  if (unresolvedDelivery && !next.includes(checkDelivery)) next += ` ${checkDelivery}`;
  return { title: reloaded ? t('Chat automatically refreshed') : title, message, next, resolved: false, reloaded };
}
