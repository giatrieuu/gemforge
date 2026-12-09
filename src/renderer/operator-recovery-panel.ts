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

import type {
  AuthoritativeStoreHealth,
  OperatorConsumptionReconciliationResult,
  OperatorRecoverySnapshot
} from '../shared/types.js';
import { el } from './dom.js';

export type OperatorConsumptionReconciliationResponse =
  | OperatorConsumptionReconciliationResult
  | (Partial<OperatorConsumptionReconciliationResult> & {
      reconciled: number;
      remaining: number;
    });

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
  reconcilePendingConsumption(): Promise<{
    ok: boolean;
    data?: OperatorConsumptionReconciliationResponse;
    error?: string;
  }>;
}

export interface OperatorRecoveryPanelController {
  refresh: () => Promise<void>;
  render: (snapshot: OperatorRecoverySnapshot) => void;
}

interface ReconcileFeedbackState {
  completed: boolean;
  reconciled: number;
  remaining: number;
  committedPendingRemaining: number;
  pendingCustodyCount?: number;
  ambiguousCustodyCount?: number;
  allAuthoritativeStoresHealthy?: boolean;
  blocker: string | null;
  prerequisites: string | null;
}

function shortId(id: string): string {
  return id.length > 18 ? `${id.slice(0, 12)}…${id.slice(-4)}` : id;
}

function extractStoreHealth(snapshot: OperatorRecoverySnapshot): AuthoritativeStoreHealth[] {
  if (Array.isArray(snapshot.storeHealth) && snapshot.storeHealth.length > 0) {
    return snapshot.storeHealth;
  }
  const byKey = snapshot.quiescence.storeHealth;
  if (byKey && typeof byKey === 'object') {
    return Object.values(byKey);
  }
  return [];
}

function isAuthoritativeStoreHealthy(store: AuthoritativeStoreHealth): boolean {
  return store.healthy === true && (store.status === 'loaded_valid' || store.status === 'absent_empty');
}

function formatQuiescenceMetricsSummary(snapshot: OperatorRecoverySnapshot): string {
  const q = snapshot.quiescence;
  const pendingCustody = q.pendingCustodyCount ?? 0;
  const ambiguousCustody = q.ambiguousCustodyCount ?? 0;
  const unknownCalls = q.unresolvedCallOutcomeUnknowns ?? 0;
  const capturedPart =
    typeof snapshot.capturedAt === 'number' && Number.isFinite(snapshot.capturedAt)
      ? ` · Captured=${new Date(snapshot.capturedAt).toISOString()}`
      : '';
  return (
    `Paused=${q.admissionsPausedDurable ? 'yes (durable)' : q.admissionsPaused ? 'pending' : 'no'} · ` +
    `Barriers(susp=${q.activeSuspended}, ready=${q.pendingDeliveries}, intent=${q.deliveryIntents}, unknown=${q.unknownBarrierOutcomes}) · ` +
    `Goal(intent=${q.goalSendInFlight}, unknown=${q.goalSendUnknownOutcomes}) · ` +
    `Parent(admitted=${q.admittedParentRecords}, pendingCommit=${q.pendingCompletionFlights}, ` +
    `pendingConsume=${q.pendingConsumptionReconciliations}, pendingCustody=${pendingCustody}, ` +
    `ambiguousCustody=${ambiguousCustody}, unknownCalls=${unknownCalls}, inFlight=${q.inFlightAuthorityOperations}) · ` +
    `LanesIdle=${q.writerLanesIdle ? 'yes' : 'no'}${capturedPart}`
  );
}

function normalizeReconcileFeedback(data: OperatorConsumptionReconciliationResponse): ReconcileFeedbackState {
  const committedPendingRemaining =
    typeof data.committedPendingRemaining === 'number' ? data.committedPendingRemaining : data.remaining;
  const pendingCustodyCount = typeof data.pendingCustodyCount === 'number' ? data.pendingCustodyCount : undefined;
  const ambiguousCustodyCount = typeof data.ambiguousCustodyCount === 'number' ? data.ambiguousCustodyCount : undefined;
  const allAuthoritativeStoresHealthy =
    typeof data.allAuthoritativeStoresHealthy === 'boolean' ? data.allAuthoritativeStoresHealthy : undefined;
  const completed =
    typeof data.completed === 'boolean'
      ? data.completed
      : data.remaining === 0 &&
        committedPendingRemaining === 0 &&
        (pendingCustodyCount ?? 0) === 0 &&
        (ambiguousCustodyCount ?? 0) === 0 &&
        allAuthoritativeStoresHealthy !== false;
  const blocker =
    typeof data.blocker === 'string' && data.blocker.trim().length > 0
      ? data.blocker
      : completed
        ? null
        : (ambiguousCustodyCount ?? 0) > 0
          ? 'ambiguous_custody_unresolved'
          : allAuthoritativeStoresHealthy === false
            ? 'authoritative_store_unhealthy'
            : (pendingCustodyCount ?? 0) > 0
              ? 'pending_custody_in_flight'
              : 'pending_consumptions_remaining';
  const prerequisites =
    typeof data.prerequisites === 'string' && data.prerequisites.trim().length > 0 ? data.prerequisites : null;

  return {
    completed,
    reconciled: data.reconciled,
    remaining: data.remaining,
    committedPendingRemaining,
    pendingCustodyCount,
    ambiguousCustodyCount,
    allAuthoritativeStoresHealthy,
    blocker,
    prerequisites
  };
}

function isValidRecoverySnapshot(value: unknown): value is OperatorRecoverySnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const s = value as Record<string, unknown>;
  const q = s['quiescence'];
  if (!q || typeof q !== 'object' || Array.isArray(q)) return false;
  const qRec = q as Record<string, unknown>;
  return (
    typeof qRec['quiescent'] === 'boolean' &&
    typeof qRec['admissionsPaused'] === 'boolean' &&
    typeof qRec['admissionsPausedDurable'] === 'boolean' &&
    Array.isArray(s['barriers']) &&
    Array.isArray(s['goalSends']) &&
    Array.isArray(s['pendingConsumptions'])
  );
}

export function mountOperatorRecoveryPanel(
  host: HTMLElement,
  client: OperatorRecoveryClient
): OperatorRecoveryPanelController {
  let busy = false;
  let lastError: string | null = null;
  let lastSnapshot: OperatorRecoverySnapshot | null = null;
  let snapshotStale = false;
  let staleReason: 'refresh_failed' | 'mutation_pending' | 'mutation_outcome_unknown' | null = null;
  let lastReconcileFeedback: ReconcileFeedbackState | null = null;

  const setBusy = (next: boolean): void => {
    busy = next;
    host.dataset.busy = next ? 'true' : 'false';
  };

  const makeReconcileButton = (): HTMLButtonElement => {
    const reconcileBtn = el('button', 'btn') as HTMLButtonElement;
    reconcileBtn.type = 'button';
    reconcileBtn.dataset.action = 'reconcile-consumption';
    reconcileBtn.textContent = 'Reconcile now';
    reconcileBtn.disabled = busy;
    reconcileBtn.addEventListener('click', () => {
      void runAction(async () => {
        lastReconcileFeedback = null;
        const res = await client.reconcilePendingConsumption();
        if (!res || !res.ok) throw new Error(res?.error || 'Consumption reconciliation failed');
        if (res.data) {
          lastReconcileFeedback = normalizeReconcileFeedback(res.data);
        }
        await refreshUnlocked();
      }, { mutating: true });
    });
    return reconcileBtn;
  };

  const renderFooterNote = (): void => {
    const note = el('p', 'hint');
    note.dataset.recoveryKind = 'authorization-note';
    note.textContent =
      'Safe version-change checklist: (1) Pause new admissions, (2) Wait until rollback quiescence is verified current with healthy authoritative stores and resolve any Unknown items explicitly, ' +
      '(3) Back up your GemForge state folder before changing versions. This panel does not execute ledger reset, history clearing, auto-replay, binary downgrade, restore, or Phase 4 actions — those require separate operator authorization.';
    host.append(note);
  };

  const renderReconcileFeedback = (): void => {
    if (!lastReconcileFeedback) return;
    const fb = lastReconcileFeedback;
    const row = el('div', 'setting');
    row.dataset.recoveryKind = 'reconcile-feedback';
    row.dataset.reconcileCompleted = fb.completed ? 'true' : 'false';
    if (!fb.completed) {
      row.dataset.recoveryBlocker = 'true';
    }
    const text = el('span', 'setting-text');
    const b = el('b');
    const em = el('em');
    if (fb.completed) {
      b.textContent = `Reconciliation completed (${fb.reconciled} reconciled, 0 remaining)`;
      em.textContent =
        `committedRemaining=${fb.committedPendingRemaining}` +
        (fb.pendingCustodyCount !== undefined ? ` · pendingCustody=${fb.pendingCustodyCount}` : '') +
        (fb.ambiguousCustodyCount !== undefined ? ` · ambiguousCustody=${fb.ambiguousCustodyCount}` : '') +
        (fb.allAuthoritativeStoresHealthy !== undefined
          ? ` · storesHealthy=${fb.allAuthoritativeStoresHealthy ? 'yes' : 'no'}`
          : '');
    } else {
      row.setAttribute('role', 'alert');
      b.textContent =
        `Reconciliation INCOMPLETE (reconciled=${fb.reconciled}, remaining=${fb.remaining}, ` +
        `committedRemaining=${fb.committedPendingRemaining})`;
      const parts: string[] = [];
      if (fb.pendingCustodyCount !== undefined) parts.push(`pendingCustody=${fb.pendingCustodyCount}`);
      if (fb.ambiguousCustodyCount !== undefined) parts.push(`ambiguousCustody=${fb.ambiguousCustodyCount}`);
      if (fb.allAuthoritativeStoresHealthy !== undefined) {
        parts.push(`storesHealthy=${fb.allAuthoritativeStoresHealthy ? 'yes' : 'no'}`);
      }
      parts.push(`Blocker: ${fb.blocker ?? 'reconciliation_incomplete'}`);
      if (fb.prerequisites) {
        parts.push(`Prerequisites: ${fb.prerequisites}`);
      }
      em.textContent = parts.join(' · ');
    }
    text.append(b, em);
    row.append(text);
    host.append(row);
  };

  const renderView = (): void => {
    host.replaceChildren();
    host.dataset.recoveryStale = snapshotStale ? 'true' : 'false';

    if (snapshotStale && (staleReason !== 'mutation_pending' || !lastSnapshot)) {
      const statusBar = el('div', 'setting');
      statusBar.dataset.recoveryKind = 'status';
      statusBar.dataset.recoveryStale = 'true';
      statusBar.dataset.quiescenceState = 'stale';

      const statusText = el('span', 'setting-text');
      const title = el('b');
      title.textContent =
        staleReason === 'mutation_pending'
          ? 'Rollback Quiescence: STALE / UNAVAILABLE (mutation pending — verifying current state)'
          : staleReason === 'mutation_outcome_unknown'
            ? 'Rollback Quiescence: STALE / UNAVAILABLE (mutation outcome unknown — refresh required)'
            : 'Rollback Quiescence: STALE / UNAVAILABLE (refresh failed)';
      const summary = el('em');
      summary.textContent = lastSnapshot
        ? `Last cached snapshot (stale — refresh required before relying on quiescence) · ${formatQuiescenceMetricsSummary(lastSnapshot)}`
        : 'Last cached snapshot (stale — refresh required before relying on quiescence) · No cached snapshot available.';
      statusText.append(title, summary);

      const actionsWrap = el('div', 'step-actions');
      const refreshBtn = el('button', 'btn') as HTMLButtonElement;
      refreshBtn.type = 'button';
      refreshBtn.dataset.action = 'refresh-recovery';
      refreshBtn.textContent = 'Refresh';
      refreshBtn.disabled = busy;
      refreshBtn.addEventListener('click', () => {
        void refresh();
      });
      actionsWrap.append(refreshBtn);
      statusBar.append(statusText, actionsWrap);
      host.append(statusBar);

      if (lastError) {
        const errNode = el('p', 'hint');
        errNode.setAttribute('role', 'alert');
        errNode.textContent = `Recovery error: ${lastError}`;
        host.append(errNode);
      }

      renderReconcileFeedback();
      renderFooterNote();
      return;
    }

    if (!lastSnapshot) return;

    const snapshot = lastSnapshot;
    const mutationPendingStale = snapshotStale && staleReason === 'mutation_pending';
    const q = snapshot.quiescence;
    const stores = extractStoreHealth(snapshot);
    const unhealthyStores = stores.filter((s) => !isAuthoritativeStoreHealthy(s));
    const storesUnhealthy = unhealthyStores.length > 0 || q.allAuthoritativeStoresHealthy === false;
    const unknownCalls = q.unresolvedCallOutcomeUnknowns ?? 0;
    const pendingCustody = q.pendingCustodyCount ?? 0;
    const ambiguousCustody = q.ambiguousCustodyCount ?? 0;
    const wc = snapshot.watermarkCapacity;
    const watermarkExhausted = wc?.capacityExhausted === true;

    const hasExplicitBlocker =
      storesUnhealthy ||
      unknownCalls > 0 ||
      ambiguousCustody > 0 ||
      pendingCustody > 0 ||
      watermarkExhausted ||
      snapshot.barriers.length > 0 ||
      snapshot.goalSends.length > 0 ||
      snapshot.pendingConsumptions.length > 0;
    const verifiedCurrentQuiescent =
      !mutationPendingStale && q.quiescent === true && q.admissionsPausedDurable === true && !hasExplicitBlocker;

    const statusBar = el('div', 'setting');
    statusBar.dataset.recoveryKind = 'status';
    statusBar.dataset.recoveryStale = mutationPendingStale ? 'true' : 'false';
    statusBar.dataset.quiescenceState = mutationPendingStale
      ? 'stale'
      : verifiedCurrentQuiescent
        ? 'quiescent'
        : !q.admissionsPausedDurable
          ? 'active'
          : hasExplicitBlocker
            ? 'blocked'
            : 'draining';

    const statusText = el('span', 'setting-text');
    const title = el('b');
    title.textContent = mutationPendingStale
      ? 'Rollback Quiescence: STALE / UNAVAILABLE (mutation pending — verifying current state)'
      : verifiedCurrentQuiescent
        ? 'Rollback Quiescence: QUIESCENT (verified current · admissions paused durably)'
        : q.admissionsPausedDurable
          ? hasExplicitBlocker
            ? 'Rollback Quiescence: DRAINING / BLOCKED (unresolved blockers remain)'
            : 'Rollback Quiescence: DRAINING / UNRESOLVED ITEMS REMAIN'
          : 'Rollback Quiescence: NOT QUIESCENT (admissions active)';
    const summary = el('em');
    summary.textContent = mutationPendingStale
      ? `Mutation in flight — cached snapshot invalidated until fresh refresh completes · ${formatQuiescenceMetricsSummary(snapshot)}`
      : formatQuiescenceMetricsSummary(snapshot);
    statusText.append(title, summary);

    const actionsWrap = el('div', 'step-actions');
    const pauseBtn = el('button', 'btn') as HTMLButtonElement;
    pauseBtn.type = 'button';
    pauseBtn.dataset.action = q.admissionsPaused ? 'resume-admissions' : 'pause-admissions';
    pauseBtn.textContent = q.admissionsPaused ? 'Resume admissions' : 'Pause new admissions';
    pauseBtn.disabled = busy;
    pauseBtn.addEventListener('click', () => {
      void runAction(async () => {
        lastReconcileFeedback = null;
        const res = await client.setAdmissionsPaused(!q.admissionsPaused, 'operator_recovery_panel');
        if (!res || !res.ok) throw new Error(res?.error || 'Failed to update admission fence');
        if (isValidRecoverySnapshot(res.data)) {
          lastSnapshot = res.data;
          snapshotStale = false;
          staleReason = null;
        } else {
          await refreshUnlocked();
        }
      }, { mutating: true });
    });

    const refreshBtn = el('button', 'btn') as HTMLButtonElement;
    refreshBtn.type = 'button';
    refreshBtn.dataset.action = 'refresh-recovery';
    refreshBtn.textContent = 'Refresh';
    refreshBtn.disabled = busy;
    refreshBtn.addEventListener('click', () => {
      void refresh();
    });

    actionsWrap.append(pauseBtn, refreshBtn);
    statusBar.append(statusText, actionsWrap);
    host.append(statusBar);

    if (lastError) {
      const errNode = el('p', 'hint');
      errNode.setAttribute('role', 'alert');
      errNode.textContent = `Recovery error: ${lastError}`;
      host.append(errNode);
    }

    renderReconcileFeedback();

    // Authoritative Store Health diagnostics
    if (stores.length > 0 || q.allAuthoritativeStoresHealthy === false) {
      const row = el('div', 'setting');
      row.dataset.recoveryKind = 'store-health';
      row.dataset.allStoresHealthy = storesUnhealthy ? 'false' : 'true';
      row.dataset.unhealthyStores = unhealthyStores.map((s) => s.store).join(',');
      if (storesUnhealthy) {
        row.dataset.recoveryBlocker = 'true';
      }
      const text = el('span', 'setting-text');
      const b = el('b');
      const em = el('em');
      if (storesUnhealthy) {
        b.textContent = `Authoritative Store Health: UNHEALTHY (${unhealthyStores.length || 1} store(s) blocking quiescence)`;
        em.textContent =
          unhealthyStores.length > 0
            ? unhealthyStores
                .map((s) => `${s.store} [${s.status}]: ${s.reason ?? 'no reason provided'}`)
                .join(' · ')
            : 'allAuthoritativeStoresHealthy=false (unhealthy store details unavailable — inspect state folder)';
      } else {
        b.textContent = `Authoritative Store Health: HEALTHY (${stores.length} store(s))`;
        em.textContent = stores.map((s) => `${s.store}=${s.status}`).join(' · ');
      }
      text.append(b, em);
      row.append(text);
      host.append(row);
    }

    // Unresolved Parent Call Outcome Unknowns blocker
    if (unknownCalls > 0) {
      const row = el('div', 'setting');
      row.dataset.recoveryKind = 'call-outcome-unknowns';
      row.dataset.recoveryBlocker = 'true';
      row.dataset.unknownCalls = String(unknownCalls);
      const text = el('span', 'setting-text');
      const b = el('b');
      b.textContent = `Unresolved Parent Call Outcomes (${unknownCalls}) — blocks quiescence`;
      const em = el('em');
      em.textContent =
        `${unknownCalls} parent MCP bridge call outcome(s) remain unresolved (unknownCalls=${unknownCalls}). ` +
        'Verify external tool side effects and resolve before relying on rollback quiescence.';
      text.append(b, em);
      row.append(text);
      host.append(row);
    }

    // Provisional / In-Flight Delivery Custody (distinct from committed pendingConsumptions and ambiguousCustody)
    if (pendingCustody > 0) {
      const row = el('div', 'setting');
      row.dataset.recoveryKind = 'pending-custody';
      row.dataset.recoveryBlocker = 'true';
      row.dataset.pendingCustodyCount = String(pendingCustody);
      const text = el('span', 'setting-text');
      const b = el('b');
      b.textContent = `Provisional / In-Flight Delivery Custody (${pendingCustody})`;
      const em = el('em');
      em.textContent =
        `${pendingCustody} uncommitted provisional/in-flight delivery custody witness(es) awaiting durable commit ` +
        `(separate from committed pendingConsumptions=${snapshot.pendingConsumptions.length}, ambiguousCustody=${ambiguousCustody}).`;
      text.append(b, em);
      row.append(text);
      host.append(row);
    }

    // Ambiguous Delivery Custody Overlays blocker (blocks quiescence even if committed pendingConsumptions is 0)
    if (ambiguousCustody > 0) {
      const row = el('div', 'setting');
      row.dataset.recoveryKind = 'ambiguous-custody';
      row.dataset.recoveryBlocker = 'true';
      row.dataset.ambiguousCustodyCount = String(ambiguousCustody);
      const text = el('span', 'setting-text');
      const b = el('b');
      b.textContent = `Ambiguous Delivery Custody Overlays (${ambiguousCustody}) — blocks quiescence`;
      const em = el('em');
      em.textContent =
        `${ambiguousCustody} ambiguous write overlay(s) block rollback quiescence even when committed pendingConsumptions is 0 ` +
        `(provisional pendingCustody=${pendingCustody}, committed pendingConsumptions=${snapshot.pendingConsumptions.length}).`;
      text.append(b, em);
      row.append(text);
      if (snapshot.pendingConsumptions.length === 0) {
        row.append(makeReconcileButton());
      }
      host.append(row);
    }

    // Watermark Capacity Diagnostics
    if (wc) {
      const row = el('div', 'setting');
      row.dataset.recoveryKind = 'watermark-capacity';
      row.dataset.capacityExhausted = wc.capacityExhausted ? 'true' : 'false';
      if (wc.capacityExhausted) {
        row.dataset.recoveryBlocker = 'true';
      }
      const text = el('span', 'setting-text');
      const b = el('b');
      b.textContent = wc.capacityExhausted
        ? 'Watermark Capacity: EXHAUSTED — blocks admissions / quiescence'
        : 'Watermark Capacity: WITHIN LIMITS';
      const parts = [
        `watermarks=${wc.watermarkCount}/${wc.watermarkLimit}`,
        `maxCommandIdsPerWatermark=${wc.maxCommandIdsInAnyWatermark}/${wc.commandIdLimitPerWatermark}`,
        `capacityExhausted=${wc.capacityExhausted ? 'true' : 'false'}`
      ];
      if (wc.exhaustedReason) parts.push(`exhaustedReason=${wc.exhaustedReason}`);
      if (wc.compactionUnavailableReason) parts.push(`compactionUnavailable=${wc.compactionUnavailableReason}`);
      if (wc.capacityExhausted && wc.recoveryPrerequisites) {
        parts.push(`prerequisites=${wc.recoveryPrerequisites}`);
      }
      const em = el('em');
      em.textContent = parts.join(' · ');
      text.append(b, em);
      row.append(text);
      host.append(row);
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
              lastReconcileFeedback = null;
              const res = await client.resolveUnknownBarrier({
                barrierId: item.barrierId,
                action: 'retry',
                userConfirmedDuplicateRisk: true
              });
              if (!res || !res.ok || !res.data?.ok) {
                throw new Error(res?.data?.reason || res?.error || 'Barrier retry failed');
              }
              await refreshUnlocked();
            }, { mutating: true });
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
            lastReconcileFeedback = null;
            const res = await client.resolveUnknownBarrier({
              barrierId: item.barrierId,
              action: 'dismiss'
            });
            if (!res || !res.ok || !res.data?.ok) {
              throw new Error(res?.data?.reason || res?.error || 'Barrier dismiss failed');
            }
            await refreshUnlocked();
          }, { mutating: true });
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
            lastReconcileFeedback = null;
            const res = await client.resolveUnknownGoalSend({
              conversationId: item.conversationId,
              action: 'retry',
              userConfirmedDuplicateRisk: true
            });
            if (!res || !res.ok || !res.data?.ok) {
              throw new Error(res?.data?.reason || res?.error || 'Goal retry failed');
            }
            await refreshUnlocked();
          }, { mutating: true });
        });

        const dismissBtn = el('button', 'btn') as HTMLButtonElement;
        dismissBtn.type = 'button';
        dismissBtn.dataset.action = 'dismiss-goal';
        dismissBtn.textContent = 'Dismiss';
        dismissBtn.disabled = busy;
        dismissBtn.addEventListener('click', () => {
          void runAction(async () => {
            lastReconcileFeedback = null;
            const res = await client.resolveUnknownGoalSend({
              conversationId: item.conversationId,
              action: 'dismiss'
            });
            if (!res || !res.ok || !res.data?.ok) {
              throw new Error(res?.data?.reason || res?.error || 'Goal dismiss failed');
            }
            await refreshUnlocked();
          }, { mutating: true });
        });

        controls.append(confirmLabel, retryBtn, dismissBtn);
        row.append(controls);
      }
      host.append(row);
    }

    // Committed pending report-consumption reconciliations
    if (snapshot.pendingConsumptions.length > 0) {
      const row = el('div', 'setting');
      row.dataset.recoveryKind = 'consumption';
      const text = el('span', 'setting-text');
      const b = el('b');
      b.textContent = `Committed Pending Report Consumption (${snapshot.pendingConsumptions.length})`;
      const em = el('em');
      em.textContent = snapshot.pendingConsumptions
        .map(c => `${shortId(c.barrierId)}: ${c.pendingReportIds.length} report(s)${c.unresolvedReason ? ` (${c.unresolvedReason})` : ''}`)
        .join(' · ');
      text.append(b, em);

      row.append(text, makeReconcileButton());
      host.append(row);
    }

    renderFooterNote();
  };

  const render = (snapshot: OperatorRecoverySnapshot): void => {
    lastSnapshot = snapshot;
    snapshotStale = false;
    staleReason = null;
    lastError = null;
    lastReconcileFeedback = null;
    renderView();
  };

  const refreshUnlocked = async (): Promise<void> => {
    let res: { ok: boolean; data?: OperatorRecoverySnapshot; error?: string };
    try {
      res = await client.getRecoverySnapshot();
    } catch (err) {
      snapshotStale = true;
      staleReason = 'refresh_failed';
      throw err;
    }
    if (!res || !res.ok || !isValidRecoverySnapshot(res.data)) {
      snapshotStale = true;
      staleReason = 'refresh_failed';
      throw new Error(res?.error || 'Could not load recovery status');
    }
    lastSnapshot = res.data;
    snapshotStale = false;
    staleReason = null;
  };

  const runAction = async (fn: () => Promise<void>, options?: { mutating?: boolean }): Promise<void> => {
    if (busy) return;
    const isMutating = options?.mutating === true;
    setBusy(true);
    lastError = null;
    // PR-06: Invalidate previously verified QUIESCENT status BEFORE starting any mutating IPC,
    // and never restore verified quiescence until a fresh authoritative snapshot succeeds.
    if (isMutating) {
      snapshotStale = true;
      staleReason = 'mutation_pending';
    }
    if (lastSnapshot || snapshotStale) renderView();
    try {
      await fn();
    } catch (err) {
      if (isMutating) {
        snapshotStale = true;
        if (staleReason === 'mutation_pending') {
          staleReason = 'mutation_outcome_unknown';
        }
      }
      lastError = err instanceof Error ? err.message : String(err);
    } finally {
      setBusy(false);
      if (lastSnapshot || snapshotStale || lastError) renderView();
    }
  };

  const refresh = async (): Promise<void> => {
    await runAction(async () => {
      lastReconcileFeedback = null;
      await refreshUnlocked();
    });
  };

  return { refresh, render };
}
