/**
 * Native Operator Recovery & Quiescence Panel (R4.3 / R4.4 / RC-13).
 *
 * Exposes a safe, explicit operator recovery workflow using existing Settings UI conventions:
 * - Shows persisted admission-pause state and unified quiescence across barriers, Goal Send intents,
 *   parent ledger admissions, pending completions, pending report consumption, and writer lanes.
 * - Lists unresolved barriers, Goal Send unknowns, and pending consumption reconciliations.
 * - Requires an explicit duplicate-risk acknowledgment checkbox before allowing any Retry action,
 *   which creates a separately authorized attempt instead of blindly replaying an old attempt.
 * - Never exposes an unsafe raw IPC toggle and never claims live downgrade/restore certification.
 */

import type { OperatorRecoverySnapshot } from '../shared/types.js';
import { el } from './dom.js';

export interface OperatorRecoveryClient {
  getRecoverySnapshot(): Promise<{ ok: boolean; data?: OperatorRecoverySnapshot; error?: string }>;
  setAdmissionsPaused(paused: boolean, reason?: string): Promise<{ ok: boolean; data?: OperatorRecoverySnapshot; error?: string }>;
  resolveUnknownBarrier(input: {
    barrierId: string;
    action: 'retry' | 'dismiss';
    userConfirmedDuplicateRisk?: boolean;
  }): Promise<{ ok: boolean; data?: { ok: boolean; reason?: string }; error?: string }>;
  resolveUnknownGoalSend(input: {
    conversationId: string;
    action: 'retry' | 'dismiss';
    userConfirmedDuplicateRisk?: boolean;
  }): Promise<{ ok: boolean; data?: { ok: boolean; reason?: string }; error?: string }>;
  reconcilePendingConsumption(): Promise<{ ok: boolean; data?: { reconciled: number; remaining: number }; error?: string }>;
}

export interface OperatorRecoveryPanelController {
  refresh: () => Promise<void>;
  render: (snapshot: OperatorRecoverySnapshot) => void;
}

function shortId(id: string): string {
  return id.length > 18 ? `${id.slice(0, 12)}…${id.slice(-4)}` : id;
}

export function mountOperatorRecoveryPanel(
  host: HTMLElement,
  client: OperatorRecoveryClient
): OperatorRecoveryPanelController {
  let busy = false;
  let lastError: string | null = null;
  let lastSnapshot: OperatorRecoverySnapshot | null = null;

  const setBusy = (next: boolean): void => {
    busy = next;
    host.dataset.busy = next ? 'true' : 'false';
  };

  const render = (snapshot: OperatorRecoverySnapshot): void => {
    lastSnapshot = snapshot;
    const q = snapshot.quiescence;
    host.replaceChildren();

    const statusBar = el('div', 'setting');
    const statusText = el('span', 'setting-text');
    const title = el('b');
    title.textContent = q.quiescent
      ? 'Rollback Quiescence: QUIESCENT (admissions paused durably)'
      : q.admissionsPausedDurable
        ? 'Rollback Quiescence: DRAINING / UNRESOLVED ITEMS REMAIN'
        : 'Rollback Quiescence: NOT QUIESCENT (admissions active)';
    const summary = el('em');
    summary.textContent =
      `Paused=${q.admissionsPausedDurable ? 'yes (durable)' : q.admissionsPaused ? 'pending' : 'no'} · ` +
      `Barriers(susp=${q.activeSuspended}, ready=${q.pendingDeliveries}, intent=${q.deliveryIntents}, unknown=${q.unknownBarrierOutcomes}) · ` +
      `Goal(intent=${q.goalSendInFlight}, unknown=${q.goalSendUnknownOutcomes}) · ` +
      `Parent(admitted=${q.admittedParentRecords}, pendingCommit=${q.pendingCompletionFlights}, pendingConsume=${q.pendingConsumptionReconciliations}, inFlight=${q.inFlightAuthorityOperations}) · ` +
      `LanesIdle=${q.writerLanesIdle ? 'yes' : 'no'}`;
    statusText.append(title, summary);

    const actionsWrap = el('div', 'step-actions');
    const pauseBtn = el('button', 'btn') as HTMLButtonElement;
    pauseBtn.type = 'button';
    pauseBtn.dataset.action = q.admissionsPaused ? 'resume-admissions' : 'pause-admissions';
    pauseBtn.textContent = q.admissionsPaused ? 'Resume admissions' : 'Pause new admissions';
    pauseBtn.disabled = busy;
    pauseBtn.addEventListener('click', () => {
      void runAction(async () => {
        const res = await client.setAdmissionsPaused(!q.admissionsPaused, 'operator_recovery_panel');
        if (!res.ok) throw new Error(res.error || 'Failed to update admission fence');
        if (res.data) {
          lastSnapshot = res.data;
        } else {
          await refreshUnlocked();
        }
      });
    });

    const refreshBtn = el('button', 'btn') as HTMLButtonElement;
    refreshBtn.type = 'button';
    refreshBtn.dataset.action = 'refresh-recovery';
    refreshBtn.textContent = 'Refresh';
    refreshBtn.disabled = busy;
    refreshBtn.addEventListener('click', () => { void refresh(); });

    actionsWrap.append(pauseBtn, refreshBtn);
    statusBar.append(statusText, actionsWrap);
    host.append(statusBar);

    if (lastError) {
      const errNode = el('p', 'hint');
      errNode.setAttribute('role', 'alert');
      errNode.textContent = `Recovery error: ${lastError}`;
      host.append(errNode);
    }

    // Unresolved barriers (especially delivery_unknown)
    for (const item of snapshot.barriers) {
      const row = el('div', 'setting');
      row.dataset.recoveryKind = 'barrier';
      row.dataset.barrierId = item.barrierId;
      const text = el('span', 'setting-text');
      const b = el('b');
      b.textContent = `Barrier ${shortId(item.barrierId)} · ${item.phase}`;
      const em = el('em');
      em.textContent =
        `Conversation ${shortId(item.conversationId)} · ` +
        `Reason: ${item.unknownReason ?? 'active'} · ` +
        `Reports preserved: ${item.preservedReportCount}`;
      text.append(b, em);
      row.append(text);

      if (item.phase === 'delivery_unknown') {
        const controls = el('div', 'step-actions');
        const canRetry = item.canRetryWithDuplicateRisk !== false;
        if (canRetry) {
          const confirmLabel = el('label', 'hint');
          const checkbox = el('input') as HTMLInputElement;
          checkbox.type = 'checkbox';
          checkbox.dataset.duplicateConfirm = `barrier:${item.barrierId}`;
          confirmLabel.append(checkbox, document.createTextNode(' I understand retrying may send a duplicate message'));

          const retryBtn = el('button', 'btn') as HTMLButtonElement;
          retryBtn.type = 'button';
          retryBtn.dataset.action = 'retry-barrier';
          retryBtn.textContent = 'Retry (new attempt)';
          retryBtn.disabled = true;
          checkbox.addEventListener('change', () => {
            retryBtn.disabled = busy || !checkbox.checked;
          });
          retryBtn.addEventListener('click', () => {
            if (!checkbox.checked) return;
            void runAction(async () => {
              const res = await client.resolveUnknownBarrier({
                barrierId: item.barrierId,
                action: 'retry',
                userConfirmedDuplicateRisk: true
              });
              if (!res.ok || !res.data?.ok) {
                throw new Error(res.data?.reason || res.error || 'Barrier retry failed');
              }
              await refreshUnlocked();
            });
          });
          controls.append(confirmLabel, retryBtn);
        } else {
          const blockedNote = el('span', 'hint');
          blockedNote.dataset.retryBlocked = 'true';
          blockedNote.textContent = 'Retry blocked: cancel outcome ambiguous';
          controls.append(blockedNote);
        }

        const dismissBtn = el('button', 'btn') as HTMLButtonElement;
        dismissBtn.type = 'button';
        dismissBtn.dataset.action = 'dismiss-barrier';
        dismissBtn.textContent = 'Dismiss';
        dismissBtn.disabled = busy;
        dismissBtn.addEventListener('click', () => {
          void runAction(async () => {
            const res = await client.resolveUnknownBarrier({
              barrierId: item.barrierId,
              action: 'dismiss'
            });
            if (!res.ok || !res.data?.ok) {
              throw new Error(res.data?.reason || res.error || 'Barrier dismiss failed');
            }
            await refreshUnlocked();
          });
        });

        controls.append(dismissBtn);
        row.append(controls);
      }
      host.append(row);
    }

    // Unresolved Goal Send intents / unknowns
    for (const item of snapshot.goalSends) {
      const row = el('div', 'setting');
      row.dataset.recoveryKind = 'goal';
      row.dataset.conversationId = item.conversationId;
      const text = el('span', 'setting-text');
      const b = el('b');
      b.textContent = `Goal Send ${shortId(item.conversationId)} · ${item.state}`;
      const em = el('em');
      em.textContent =
        `Attempt ${shortId(item.sendAttemptId)} · ` +
        `Reason: ${item.unknownReason ?? 'in_flight'}`;
      text.append(b, em);
      row.append(text);

      if (item.state === 'unknown_outcome') {
        const controls = el('div', 'step-actions');
        const confirmLabel = el('label', 'hint');
        const checkbox = el('input') as HTMLInputElement;
        checkbox.type = 'checkbox';
        checkbox.dataset.duplicateConfirm = `goal:${item.conversationId}`;
        confirmLabel.append(checkbox, document.createTextNode(' I understand retrying may send a duplicate Goal reply'));

        const retryBtn = el('button', 'btn') as HTMLButtonElement;
        retryBtn.type = 'button';
        retryBtn.dataset.action = 'retry-goal';
        retryBtn.textContent = 'Retry (new draft)';
        retryBtn.disabled = true;
        checkbox.addEventListener('change', () => {
          retryBtn.disabled = busy || !checkbox.checked;
        });
        retryBtn.addEventListener('click', () => {
          if (!checkbox.checked) return;
          void runAction(async () => {
            const res = await client.resolveUnknownGoalSend({
              conversationId: item.conversationId,
              action: 'retry',
              userConfirmedDuplicateRisk: true
            });
            if (!res.ok || !res.data?.ok) {
              throw new Error(res.data?.reason || res.error || 'Goal retry failed');
            }
            await refreshUnlocked();
          });
        });

        const dismissBtn = el('button', 'btn') as HTMLButtonElement;
        dismissBtn.type = 'button';
        dismissBtn.dataset.action = 'dismiss-goal';
        dismissBtn.textContent = 'Dismiss';
        dismissBtn.disabled = busy;
        dismissBtn.addEventListener('click', () => {
          void runAction(async () => {
            const res = await client.resolveUnknownGoalSend({
              conversationId: item.conversationId,
              action: 'dismiss'
            });
            if (!res.ok || !res.data?.ok) {
              throw new Error(res.data?.reason || res.error || 'Goal dismiss failed');
            }
            await refreshUnlocked();
          });
        });

        controls.append(confirmLabel, retryBtn, dismissBtn);
        row.append(controls);
      }
      host.append(row);
    }

    // Pending report-consumption reconciliations
    if (snapshot.pendingConsumptions.length > 0) {
      const row = el('div', 'setting');
      row.dataset.recoveryKind = 'consumption';
      const text = el('span', 'setting-text');
      const b = el('b');
      b.textContent = `Pending Report Consumption (${snapshot.pendingConsumptions.length})`;
      const em = el('em');
      em.textContent = snapshot.pendingConsumptions
        .map(c => `${shortId(c.barrierId)}: ${c.pendingReportIds.length} report(s)${c.unresolvedReason ? ` (${c.unresolvedReason})` : ''}`)
        .join(' · ');
      text.append(b, em);

      const reconcileBtn = el('button', 'btn') as HTMLButtonElement;
      reconcileBtn.type = 'button';
      reconcileBtn.dataset.action = 'reconcile-consumption';
      reconcileBtn.textContent = 'Reconcile now';
      reconcileBtn.disabled = busy;
      reconcileBtn.addEventListener('click', () => {
        void runAction(async () => {
          const res = await client.reconcilePendingConsumption();
          if (!res.ok) throw new Error(res.error || 'Consumption reconciliation failed');
          await refreshUnlocked();
        });
      });

      row.append(text, reconcileBtn);
      host.append(row);
    }

    const note = el('p', 'hint');
    note.textContent =
      'Safe version-change checklist: (1) Pause new admissions, (2) Wait until Quiescent and resolve any Unknown items explicitly, ' +
      '(3) Back up your GemForge state folder before changing versions. This panel does not execute binary downgrade or restore.';
    host.append(note);
  };

  const refreshUnlocked = async (): Promise<void> => {
    const res = await client.getRecoverySnapshot();
    if (!res.ok || !res.data) {
      throw new Error(res.error || 'Could not load recovery status');
    }
    lastSnapshot = res.data;
  };

  const runAction = async (fn: () => Promise<void>): Promise<void> => {
    if (busy) return;
    setBusy(true);
    lastError = null;
    if (lastSnapshot) render(lastSnapshot);
    try {
      await fn();
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    } finally {
      setBusy(false);
      if (lastSnapshot) render(lastSnapshot);
    }
  };

  const refresh = async (): Promise<void> => {
    await runAction(refreshUnlocked);
  };

  return { refresh, render };
}
