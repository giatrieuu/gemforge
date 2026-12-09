/**
 * GemForge Final Acceptance (FA-06) — Native Operator Recovery Panel Completeness & Freshness Tests.
 *
 * Deterministically verifies `src/renderer/operator-recovery-panel.ts` in real JSDOM against:
 *   1. Verified current QUIESCENT display (all stores healthy, 0 unknowns, 0 custody, 0 watermark exhaustion).
 *   2. Unhealthy authoritative stores rendered with exact store name, status, and reason.
 *   3. `unresolvedCallOutcomeUnknowns > 0` surfaced in summary (`unknownCalls=...`) and explicit blocker row.
 *   4. Pending custody vs ambiguous custody rendered distinctly; `reconcilePendingConsumption` returning
 *      `remaining: 0` while `ambiguousCustodyCount > 0` (`completed: false`) surfaces explicit blocker &
 *      prerequisites and NEVER implies overall completion (while preserving minimal legacy mock tolerance).
 *   5. `watermarkCapacity.capacityExhausted === true` renders count/limit, reason, compaction reason, and
 *      prerequisites; zero unsafe reset-ledger / clear-history / auto-replay / auto-downgrade controls exist;
 *      explicit separate-operator-authorization note for downgrade/restore/Phase 4 is retained.
 *   6. Failed refresh after a prior QUIESCENT snapshot renders `STALE / UNAVAILABLE (refresh failed)` with
 *      `data-recovery-stale="true"` and NEVER displays `QUIESCENT` as current.
 *   7. Subsequent successful refresh clears stale state cleanly.
 */

import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AuthoritativeStoreHealth,
  OperatorConsumptionReconciliationResult,
  OperatorRecoverySnapshot,
  SystemQuiescenceStatus,
  WatermarkCapacityDiagnostics
} from '../src/shared/types.js';
import {
  mountOperatorRecoveryPanel,
  type OperatorRecoveryClient
} from '../src/renderer/operator-recovery-panel.js';

function makeHealthyStores(now = 1_760_000_000_000): AuthoritativeStoreHealth[] {
  return [
    { store: 'mcp-bridge-calls', status: 'loaded_valid', healthy: true, reason: null, updatedAt: now },
    { store: 'mcp-bridge-barriers', status: 'loaded_valid', healthy: true, reason: null, updatedAt: now },
    { store: 'swarm', status: 'absent_empty', healthy: true, reason: null, updatedAt: now },
    { store: 'goal-send-intents', status: 'loaded_valid', healthy: true, reason: null, updatedAt: now }
  ];
}

function makeWatermarkCapacity(overrides?: Partial<WatermarkCapacityDiagnostics>): WatermarkCapacityDiagnostics {
  return {
    watermarkCount: 4,
    watermarkLimit: 64,
    commandIdLimitPerWatermark: 128,
    maxCommandIdsInAnyWatermark: 12,
    capacityExhausted: false,
    exhaustedReason: null,
    compactionUnavailableReason: null,
    recoveryPrerequisites: 'Pause admissions, drain active barriers, and wait for safe watermark compaction.',
    ...overrides
  };
}

function makeQuiescentSnapshot(overrides?: {
  quiescence?: Partial<SystemQuiescenceStatus>;
  snapshot?: Partial<Omit<OperatorRecoverySnapshot, 'quiescence'>>;
}): OperatorRecoverySnapshot {
  const now = 1_760_000_000_000;
  const stores = overrides?.snapshot?.storeHealth ?? makeHealthyStores(now);
  const storeHealthMap = Object.fromEntries(stores.map((s) => [s.store, s]));
  return {
    quiescence: {
      quiescent: true,
      admissionsPaused: true,
      admissionsPausedDurable: true,
      allAuthoritativeStoresHealthy: stores.every(
        (s) => s.healthy && (s.status === 'loaded_valid' || s.status === 'absent_empty')
      ),
      unresolvedCallOutcomeUnknowns: 0,
      storeHealth: storeHealthMap,
      activeSuspended: 0,
      pendingDeliveries: 0,
      deliveryIntents: 0,
      unknownBarrierOutcomes: 0,
      unresolvedGoalSendIntents: 0,
      goalSendInFlight: 0,
      goalSendUnknownOutcomes: 0,
      admittedParentRecords: 0,
      pendingCompletionFlights: 0,
      pendingConsumptionReconciliations: 0,
      pendingCustodyCount: 0,
      ambiguousCustodyCount: 0,
      inFlightAuthorityOperations: 0,
      writerLanesIdle: true,
      pinnedPriorKeys: 0,
      totalBarrierBytes: 0,
      ...overrides?.quiescence
    },
    barriers: [],
    goalSends: [],
    pendingConsumptions: [],
    storeHealth: stores,
    watermarkCapacity: makeWatermarkCapacity(),
    capturedAt: now,
    ...overrides?.snapshot
  };
}

function makeMockClient(
  overrides?: Partial<OperatorRecoveryClient>
): OperatorRecoveryClient {
  return {
    getRecoverySnapshot: vi.fn(async () => ({ ok: true, data: makeQuiescentSnapshot() })),
    setAdmissionsPaused: vi.fn(async (paused: boolean) => ({
      ok: true,
      data: makeQuiescentSnapshot({
        quiescence: {
          admissionsPaused: paused,
          admissionsPausedDurable: paused,
          quiescent: paused
        }
      })
    })),
    resolveUnknownBarrier: vi.fn(async () => ({ ok: true, data: { ok: true } })),
    resolveUnknownGoalSend: vi.fn(async () => ({ ok: true, data: { ok: true } })),
    reconcilePendingConsumption: vi.fn(async () => ({
      ok: true,
      data: {
        reconciled: 0,
        remaining: 0,
        committedPendingRemaining: 0,
        pendingCustodyCount: 0,
        ambiguousCustodyCount: 0,
        allAuthoritativeStoresHealthy: true,
        completed: true,
        blocker: null,
        prerequisites: null
      } satisfies OperatorConsumptionReconciliationResult
    })),
    ...overrides
  };
}

describe('FA-06 — Operator Recovery Panel Completeness & Freshness', () => {
  let dom: JSDOM | null = null;

  function setupDom(): HTMLElement {
    dom = new JSDOM(readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8'), {
      url: 'https://local.test/'
    });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    const host = dom.window.document.getElementById('operatorRecoveryPanel');
    expect(host).not.toBeNull();
    return host!;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    dom?.window.close();
    dom = null;
  });

  it('1. renders verified current QUIESCENT status when all stores are healthy and zero blockers exist', async () => {
    const host = setupDom();
    const client = makeMockClient();
    const panel = mountOperatorRecoveryPanel(host, client);
    await panel.refresh();

    expect(host.dataset.recoveryStale).toBe('false');
    const statusRow = host.querySelector<HTMLElement>('[data-recovery-kind="status"]')!;
    expect(statusRow).not.toBeNull();
    expect(statusRow.dataset.recoveryStale).toBe('false');
    expect(statusRow.dataset.quiescenceState).toBe('quiescent');
    expect(statusRow.querySelector('b')!.textContent).toContain('Rollback Quiescence: QUIESCENT');
    expect(statusRow.querySelector('em')!.textContent).toContain('unknownCalls=0');
    expect(statusRow.querySelector('em')!.textContent).toContain('pendingCustody=0');
    expect(statusRow.querySelector('em')!.textContent).toContain('ambiguousCustody=0');

    const storeRow = host.querySelector<HTMLElement>('[data-recovery-kind="store-health"]')!;
    expect(storeRow).not.toBeNull();
    expect(storeRow.dataset.allStoresHealthy).toBe('true');
    expect(storeRow.dataset.unhealthyStores).toBe('');
    expect(storeRow.textContent).toContain('HEALTHY');

    const wcRow = host.querySelector<HTMLElement>('[data-recovery-kind="watermark-capacity"]')!;
    expect(wcRow).not.toBeNull();
    expect(wcRow.dataset.capacityExhausted).toBe('false');
    expect(wcRow.textContent).toContain('4/64');
    expect(wcRow.textContent).toContain('12/128');

    expect(host.querySelector('[data-recovery-blocker="true"]')).toBeNull();
  });

  it('2. renders unhealthy authoritative stores with exact store name, status, and reason and blocks QUIESCENT claim', async () => {
    const host = setupDom();
    const now = 1_760_000_000_000;
    const mixedStores: AuthoritativeStoreHealth[] = [
      { store: 'mcp-bridge-calls', status: 'loaded_valid', healthy: true, reason: null, updatedAt: now },
      {
        store: 'mcp-bridge-barriers',
        status: 'malformed',
        healthy: false,
        reason: 'json_parse_error_truncated_eof',
        updatedAt: now
      },
      {
        store: 'swarm',
        status: 'persistence_ambiguous',
        healthy: false,
        reason: 'fsync_rename_interrupted',
        updatedAt: now
      }
    ];
    const snapshot = makeQuiescentSnapshot({
      quiescence: {
        quiescent: false,
        allAuthoritativeStoresHealthy: false
      },
      snapshot: {
        storeHealth: mixedStores
      }
    });
    const client = makeMockClient({
      getRecoverySnapshot: vi.fn(async () => ({ ok: true, data: snapshot }))
    });
    const panel = mountOperatorRecoveryPanel(host, client);
    await panel.refresh();

    const statusRow = host.querySelector<HTMLElement>('[data-recovery-kind="status"]')!;
    expect(statusRow.dataset.quiescenceState).toBe('blocked');
    expect(statusRow.querySelector('b')!.textContent).not.toContain('QUIESCENT');

    const storeRow = host.querySelector<HTMLElement>('[data-recovery-kind="store-health"]')!;
    expect(storeRow).not.toBeNull();
    expect(storeRow.dataset.allStoresHealthy).toBe('false');
    expect(storeRow.dataset.recoveryBlocker).toBe('true');
    expect(storeRow.dataset.unhealthyStores).toBe('mcp-bridge-barriers,swarm');
    expect(storeRow.textContent).toContain('mcp-bridge-barriers');
    expect(storeRow.textContent).toContain('malformed');
    expect(storeRow.textContent).toContain('json_parse_error_truncated_eof');
    expect(storeRow.textContent).toContain('swarm');
    expect(storeRow.textContent).toContain('persistence_ambiguous');
    expect(storeRow.textContent).toContain('fsync_rename_interrupted');
  });

  it('3. displays unresolvedCallOutcomeUnknowns > 0 in summary and as an explicit blocker row', async () => {
    const host = setupDom();
    const snapshot = makeQuiescentSnapshot({
      quiescence: {
        quiescent: false,
        unresolvedCallOutcomeUnknowns: 3
      }
    });
    const client = makeMockClient({
      getRecoverySnapshot: vi.fn(async () => ({ ok: true, data: snapshot }))
    });
    const panel = mountOperatorRecoveryPanel(host, client);
    await panel.refresh();

    const statusRow = host.querySelector<HTMLElement>('[data-recovery-kind="status"]')!;
    expect(statusRow.dataset.quiescenceState).toBe('blocked');
    expect(statusRow.querySelector('em')!.textContent).toContain('unknownCalls=3');

    const unknownRow = host.querySelector<HTMLElement>('[data-recovery-kind="call-outcome-unknowns"]')!;
    expect(unknownRow).not.toBeNull();
    expect(unknownRow.dataset.recoveryBlocker).toBe('true');
    expect(unknownRow.dataset.unknownCalls).toBe('3');
    expect(unknownRow.textContent).toContain('Unresolved Parent Call Outcomes (3)');
    expect(unknownRow.textContent).toContain('blocks quiescence');
  });

  it('4. distinguishes pendingCustody vs ambiguousCustody and surfaces incomplete reconcile blocker/prerequisites even when remaining === 0', async () => {
    const host = setupDom();
    const snapshot = makeQuiescentSnapshot({
      quiescence: {
        quiescent: false,
        pendingConsumptionReconciliations: 0,
        pendingCustodyCount: 1,
        ambiguousCustodyCount: 2
      },
      snapshot: {
        pendingConsumptions: []
      }
    });
    const incompleteReconcile: OperatorConsumptionReconciliationResult = {
      reconciled: 0,
      remaining: 0,
      committedPendingRemaining: 0,
      pendingCustodyCount: 1,
      ambiguousCustodyCount: 2,
      allAuthoritativeStoresHealthy: true,
      completed: false,
      blocker: 'ambiguous_custody_overlays_block_completion',
      prerequisites: 'Inspect ambiguous write overlays in mcp-bridge-calls and confirm worker state before resuming.'
    };
    const client = makeMockClient({
      getRecoverySnapshot: vi.fn(async () => ({ ok: true, data: structuredClone(snapshot) })),
      reconcilePendingConsumption: vi.fn(async () => ({ ok: true, data: incompleteReconcile }))
    });
    const panel = mountOperatorRecoveryPanel(host, client);
    await panel.refresh();

    const statusRow = host.querySelector<HTMLElement>('[data-recovery-kind="status"]')!;
    expect(statusRow.querySelector('em')!.textContent).toContain('pendingConsume=0');
    expect(statusRow.querySelector('em')!.textContent).toContain('pendingCustody=1');
    expect(statusRow.querySelector('em')!.textContent).toContain('ambiguousCustody=2');

    // Pending custody and ambiguous custody rendered as distinct diagnostic rows
    const pendingCustodyRow = host.querySelector<HTMLElement>('[data-recovery-kind="pending-custody"]')!;
    const ambiguousCustodyRow = host.querySelector<HTMLElement>('[data-recovery-kind="ambiguous-custody"]')!;
    expect(pendingCustodyRow).not.toBeNull();
    expect(pendingCustodyRow.dataset.pendingCustodyCount).toBe('1');
    expect(ambiguousCustodyRow).not.toBeNull();
    expect(ambiguousCustodyRow.dataset.ambiguousCustodyCount).toBe('2');
    expect(ambiguousCustodyRow.dataset.recoveryBlocker).toBe('true');
    expect(ambiguousCustodyRow.textContent).toContain('even when committed pendingConsumptions is 0');
    expect(host.querySelector('[data-recovery-kind="consumption"]')).toBeNull();

    // Reconcile button is available and surfaces blocker + prerequisites when completed === false (despite remaining === 0!)
    const reconcileBtn = host.querySelector<HTMLButtonElement>('button[data-action="reconcile-consumption"]')!;
    expect(reconcileBtn).not.toBeNull();
    reconcileBtn.click();

    await vi.waitFor(() => {
      expect(client.reconcilePendingConsumption).toHaveBeenCalledTimes(1);
      const feedbackRow = host.querySelector<HTMLElement>('[data-recovery-kind="reconcile-feedback"]');
      expect(feedbackRow).not.toBeNull();
      expect(feedbackRow!.dataset.reconcileCompleted).toBe('false');
      expect(feedbackRow!.dataset.recoveryBlocker).toBe('true');
      expect(feedbackRow!.textContent).toContain('INCOMPLETE');
      expect(feedbackRow!.textContent).not.toContain('Reconciliation completed');
      expect(feedbackRow!.textContent).toContain('ambiguous_custody_overlays_block_completion');
      expect(feedbackRow!.textContent).toContain(
        'Inspect ambiguous write overlays in mcp-bridge-calls and confirm worker state before resuming.'
      );
      expect(feedbackRow!.textContent).toContain('ambiguousCustody=2');
    });
  });

  it('5. renders exhausted watermarkCapacity diagnostics with zero unsafe controls and retains separate authorization note', async () => {
    const host = setupDom();
    const snapshot = makeQuiescentSnapshot({
      quiescence: {
        quiescent: false
      },
      snapshot: {
        watermarkCapacity: makeWatermarkCapacity({
          watermarkCount: 64,
          watermarkLimit: 64,
          maxCommandIdsInAnyWatermark: 128,
          commandIdLimitPerWatermark: 128,
          capacityExhausted: true,
          exhaustedReason: 'watermark_table_limit_reached',
          compactionUnavailableReason: 'active_unretired_session_fence',
          recoveryPrerequisites: 'Drain all active sessions, pause admissions, and perform authorized offline archive.'
        })
      }
    });
    const client = makeMockClient({
      getRecoverySnapshot: vi.fn(async () => ({ ok: true, data: snapshot }))
    });
    const panel = mountOperatorRecoveryPanel(host, client);
    await panel.refresh();

    const wcRow = host.querySelector<HTMLElement>('[data-recovery-kind="watermark-capacity"]')!;
    expect(wcRow).not.toBeNull();
    expect(wcRow.dataset.capacityExhausted).toBe('true');
    expect(wcRow.dataset.recoveryBlocker).toBe('true');
    expect(wcRow.textContent).toContain('EXHAUSTED');
    expect(wcRow.textContent).toContain('64/64');
    expect(wcRow.textContent).toContain('128/128');
    expect(wcRow.textContent).toContain('watermark_table_limit_reached');
    expect(wcRow.textContent).toContain('active_unretired_session_fence');
    expect(wcRow.textContent).toContain('Drain all active sessions, pause admissions, and perform authorized offline archive.');

    // Verify ZERO unsafe buttons exist (no ledger-reset, clear-history, auto-replay, auto-downgrade)
    const buttons = [...host.querySelectorAll('button')];
    for (const btn of buttons) {
      const action = (btn.dataset.action ?? '').toLowerCase();
      const label = (btn.textContent ?? '').toLowerCase();
      expect(action).not.toMatch(/reset|clear|replay|downgrade|restore|phase4/);
      expect(label).not.toMatch(/reset ledger|clear history|auto-replay|downgrade|restore/);
    }

    // Retain explicit separate operator authorization note for version downgrade / restore / Phase 4
    const note = host.querySelector<HTMLElement>('[data-recovery-kind="authorization-note"]')!;
    expect(note).not.toBeNull();
    expect(note.textContent).toContain('downgrade');
    expect(note.textContent).toContain('restore');
    expect(note.textContent).toContain('Phase 4');
    expect(note.textContent).toContain('separate operator authorization');
  });

  it('6 & 7. marks panel STALE / UNAVAILABLE on failed refresh after prior QUIESCENT snapshot (never showing QUIESCENT as current), then clears cleanly on subsequent successful refresh', async () => {
    const host = setupDom();
    const freshQuiescent = makeQuiescentSnapshot();
    const getRecoverySnapshot = vi
      .fn<OperatorRecoveryClient['getRecoverySnapshot']>()
      .mockResolvedValueOnce({ ok: true, data: structuredClone(freshQuiescent) })
      .mockResolvedValueOnce({ ok: false, error: 'ipc_bridge_timeout' })
      .mockRejectedValueOnce(new Error('main_process_unreachable'))
      .mockResolvedValueOnce({ ok: true, data: structuredClone(freshQuiescent) });

    const client = makeMockClient({ getRecoverySnapshot });
    const panel = mountOperatorRecoveryPanel(host, client);

    // Step A: Initial fresh QUIESCENT snapshot succeeds
    await panel.refresh();
    expect(host.dataset.recoveryStale).toBe('false');
    expect(host.querySelector('[data-recovery-kind="status"] b')!.textContent).toContain(
      'Rollback Quiescence: QUIESCENT'
    );

    // Step B: Second refresh returns { ok: false, error } -> MUST turn STALE and NEVER claim QUIESCENT
    await panel.refresh();
    expect(host.dataset.recoveryStale).toBe('true');
    const staleStatus = host.querySelector<HTMLElement>('[data-recovery-stale="true"]')!;
    expect(staleStatus).not.toBeNull();
    expect(staleStatus.dataset.quiescenceState).toBe('stale');
    expect(staleStatus.querySelector('b')!.textContent).toBe(
      'Rollback Quiescence: STALE / UNAVAILABLE (refresh failed)'
    );
    expect(staleStatus.querySelector('em')!.textContent).toContain(
      'Last cached snapshot (stale — refresh required before relying on quiescence)'
    );
    expect(host.textContent).not.toContain('QUIESCENT');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('ipc_bridge_timeout');

    // Step C: Third refresh throws an exception -> STILL STALE and NEVER claims QUIESCENT
    const refreshBtn = host.querySelector<HTMLButtonElement>('button[data-action="refresh-recovery"]')!;
    expect(refreshBtn).not.toBeNull();
    expect(refreshBtn.disabled).toBe(false);
    refreshBtn.click();
    await vi.waitFor(() => {
      expect(getRecoverySnapshot).toHaveBeenCalledTimes(3);
      expect(host.querySelector('[role="alert"]')?.textContent).toContain('main_process_unreachable');
    });
    expect(host.dataset.recoveryStale).toBe('true');
    expect(host.textContent).not.toContain('QUIESCENT');

    // Step D: Fourth refresh succeeds -> clears stale state cleanly and restores verified current QUIESCENT
    host.querySelector<HTMLButtonElement>('button[data-action="refresh-recovery"]')!.click();
    await vi.waitFor(() => {
      expect(getRecoverySnapshot).toHaveBeenCalledTimes(4);
      expect(host.dataset.recoveryStale).toBe('false');
    });
    const recoveredStatus = host.querySelector<HTMLElement>('[data-recovery-kind="status"]')!;
    expect(recoveredStatus.dataset.recoveryStale).toBe('false');
    expect(recoveredStatus.dataset.quiescenceState).toBe('quiescent');
    expect(recoveredStatus.querySelector('b')!.textContent).toContain('Rollback Quiescence: QUIESCENT');
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('8. handles initial failed refresh with no prior snapshot and quiescence.storeHealth Record fallback', async () => {
    const host = setupDom();
    const now = 1_760_000_000_000;
    const unhealthyRecordSnapshot = makeQuiescentSnapshot({
      quiescence: {
        quiescent: false,
        allAuthoritativeStoresHealthy: false,
        storeHealth: {
          'goal-send-intents': {
            store: 'goal-send-intents',
            status: 'unreadable',
            healthy: false,
            reason: 'eacces_permission_denied',
            updatedAt: now
          }
        }
      },
      snapshot: {
        storeHealth: undefined
      }
    });
    const getRecoverySnapshot = vi
      .fn<OperatorRecoveryClient['getRecoverySnapshot']>()
      .mockResolvedValueOnce({ ok: false, error: 'initial_ipc_failure' })
      .mockResolvedValueOnce({ ok: true, data: unhealthyRecordSnapshot });

    const client = makeMockClient({ getRecoverySnapshot });
    const panel = mountOperatorRecoveryPanel(host, client);

    // Initial refresh fails with no prior snapshot -> must still render STALE / UNAVAILABLE + Refresh button
    await panel.refresh();
    expect(host.dataset.recoveryStale).toBe('true');
    expect(host.querySelector('[data-recovery-stale="true"] b')!.textContent).toBe(
      'Rollback Quiescence: STALE / UNAVAILABLE (refresh failed)'
    );
    expect(host.textContent).not.toContain('QUIESCENT');
    expect(host.querySelector<HTMLButtonElement>('button[data-action="refresh-recovery"]')!.disabled).toBe(false);

    // Subsequent refresh succeeds with storeHealth only on quiescence.storeHealth -> must surface unhealthy store!
    await panel.refresh();
    expect(host.dataset.recoveryStale).toBe('false');
    const storeRow = host.querySelector<HTMLElement>('[data-recovery-kind="store-health"]')!;
    expect(storeRow.dataset.unhealthyStores).toBe('goal-send-intents');
    expect(storeRow.textContent).toContain('goal-send-intents');
    expect(storeRow.textContent).toContain('unreadable');
    expect(storeRow.textContent).toContain('eacces_permission_denied');
  });

  it('9. surfaces blocker when reconcilePendingConsumption reports remaining === 0 with unhealthy stores, and tolerates legacy { reconciled, remaining } mocks', async () => {
    const host = setupDom();
    const now = 1_760_000_000_000;
    const withPendingConsumption = makeQuiescentSnapshot({
      quiescence: {
        quiescent: false,
        pendingConsumptionReconciliations: 1,
        allAuthoritativeStoresHealthy: false
      },
      snapshot: {
        pendingConsumptions: [
          {
            parentKey: 'pk-fa06-01',
            barrierId: 'bar-fa06-01',
            conversationId: 'conv-fa06-01',
            sessionId: 'sess-fa06-01',
            pendingReportIds: ['rep-1'],
            deliveredAt: now - 1000,
            unresolvedReason: 'swarm_persist_ambiguous'
          }
        ]
      }
    });

    const reconcilePendingConsumption = vi
      .fn<OperatorRecoveryClient['reconcilePendingConsumption']>()
      .mockResolvedValueOnce({
        ok: true,
        data: {
          reconciled: 1,
          remaining: 0,
          committedPendingRemaining: 0,
          pendingCustodyCount: 0,
          ambiguousCustodyCount: 0,
          allAuthoritativeStoresHealthy: false,
          completed: false,
          blocker: 'authoritative_store_unhealthy:swarm',
          prerequisites: 'Repair or verify swarm authoritative store health before declaring quiescence.'
        } satisfies OperatorConsumptionReconciliationResult
      })
      .mockResolvedValueOnce({
        ok: true,
        data: { reconciled: 1, remaining: 0 }
      });

    const client = makeMockClient({
      getRecoverySnapshot: vi.fn(async () => ({ ok: true, data: structuredClone(withPendingConsumption) })),
      reconcilePendingConsumption
    });
    const panel = mountOperatorRecoveryPanel(host, client);
    await panel.refresh();

    // First click: remaining === 0 yet completed === false because authoritative store is unhealthy
    host.querySelector<HTMLButtonElement>('button[data-action="reconcile-consumption"]')!.click();
    await vi.waitFor(() => {
      const fb = host.querySelector<HTMLElement>('[data-recovery-kind="reconcile-feedback"]');
      expect(fb).not.toBeNull();
      expect(fb!.dataset.reconcileCompleted).toBe('false');
      expect(fb!.textContent).toContain('authoritative_store_unhealthy:swarm');
      expect(fb!.textContent).toContain('Repair or verify swarm authoritative store health');
    });

    // Second click: legacy minimal { reconciled: 1, remaining: 0 } payload works without throwing
    host.querySelector<HTMLButtonElement>('button[data-action="reconcile-consumption"]')!.click();
    await vi.waitFor(() => {
      expect(reconcilePendingConsumption).toHaveBeenCalledTimes(2);
      const fb = host.querySelector<HTMLElement>('[data-recovery-kind="reconcile-feedback"]');
      expect(fb).not.toBeNull();
      expect(fb!.dataset.reconcileCompleted).toBe('true');
      expect(fb!.textContent).toContain('1 reconciled, 0 remaining');
    });
  });
});
