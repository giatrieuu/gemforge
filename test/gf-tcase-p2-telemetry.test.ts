/**
 * GEMFORGE OMEGA — Phase 2 Observation-Only Quota & Task-Yield Telemetry Tests.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';
import { initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import {
  INTERVAL_CENSORED_ROUNDING_ERROR_PCT,
  MAX_LATENCY_SAMPLES,
  MAX_QUOTA_SLOTS,
  MAX_RETENTION_MS,
  MAX_TELEMETRY_BYTES,
  MAX_TELEMETRY_EVENTS,
  TCASE_TELEMETRY_STATE,
  TELEMETRY_SCHEMA_VERSION,
  flushTelemetryObserver,
  hashTelemetryId,
  recordInvocationObservation,
  recordPassiveQuotaObservation,
  recordTaskYieldObservation,
  resetTelemetryObserverForTests,
  restoreTelemetryObserver,
  telemetrySnapshot,
  telemetrySummary
} from '../src/main/session/telemetry-observer.js';

const BASE_TIME = 1_765_000_000_000;

describe('Phase 2 — Observation-Only Quota & Task-Yield Telemetry Observer', () => {
  let tempDir = '';

  beforeEach(async () => {
    resetTelemetryObserverForTests();
    resetDurableForTests();
    tempDir = await makeTempDir('gf-tcase-p2-telemetry-');
    initDurableStore(tempDir);
  });

  afterEach(async () => {
    resetTelemetryObserverForTests();
    resetDurableForTests();
    if (tempDir) {
      await removeTempDir(tempDir);
      tempDir = '';
    }
  });

  it('accumulates all invocation, local volume, lifecycle, and completion latency counters accurately with epistemic metadata', () => {
    // Invocation counters across all roles + retries + status polling
    expect(recordInvocationObservation({
      role: 'prime',
      provider: 'gemini',
      tier: 'ultra',
      slotId: 'slot-ultra-main',
      sessionId: 'sess-1',
      contextBytes: 12_000,
      estimatedInputTokens: 3_000,
      estimatedOutputTokens: 750,
      toolRoundTrips: 2,
      observedAt: BASE_TIME
    }, BASE_TIME)).not.toBeNull();

    expect(recordInvocationObservation({
      role: 'prime',
      isRetry: true,
      observedAt: BASE_TIME + 1_000
    }, BASE_TIME + 1_000)).not.toBeNull();

    expect(recordInvocationObservation({
      role: 'gemini_worker',
      provider: 'gemini',
      tier: 'pro',
      slotId: 'slot-pro-1',
      workerId: 'worker-g-1',
      observedAt: BASE_TIME + 2_000
    }, BASE_TIME + 2_000)).not.toBeNull();

    expect(recordInvocationObservation({
      role: 'gemini_worker',
      isRetry: true,
      isStatusPolling: true,
      observedAt: BASE_TIME + 2_500
    }, BASE_TIME + 2_500)).not.toBeNull();

    expect(recordInvocationObservation({
      role: 'gpt_worker',
      provider: 'chatgpt',
      tier: 'chatgpt_pro',
      workerId: 'worker-gpt-1',
      observedAt: BASE_TIME + 3_000
    }, BASE_TIME + 3_000)).not.toBeNull();

    expect(recordInvocationObservation({
      role: 'gpt_worker',
      isRetry: true,
      observedAt: BASE_TIME + 3_500
    }, BASE_TIME + 3_500)).not.toBeNull();

    expect(recordInvocationObservation({
      role: 'goal_judge',
      observedAt: BASE_TIME + 4_000
    }, BASE_TIME + 4_000)).not.toBeNull();

    expect(recordInvocationObservation({
      role: 'reviewer',
      observedAt: BASE_TIME + 4_500
    }, BASE_TIME + 4_500)).not.toBeNull();

    // Standalone status polling (with isStatusPolling: true must NOT double-count)
    expect(recordInvocationObservation({
      role: 'status_polling',
      isStatusPolling: true,
      observedAt: BASE_TIME + 5_000
    }, BASE_TIME + 5_000)).not.toBeNull();

    expect(recordInvocationObservation({
      role: 'status_polling',
      observedAt: BASE_TIME + 5_500
    }, BASE_TIME + 5_500)).not.toBeNull();

    // Task yield, local volume, lifecycle, and completion latencies (including 0 ms edge case)
    const latencies = [0, 100, 200, 300, 400, 500, 600, 700, 800, 900, 1_000, 2_000, 3_000, 4_000, 5_000, 6_000, 7_000, 8_000, 9_000, 10_000];
    for (let i = 0; i < latencies.length; i++) {
      expect(recordTaskYieldObservation({
        sessionId: 'sess-1',
        taskId: `task-${i}`,
        contextBytes: 1_000,
        estimatedInputTokens: 250,
        estimatedOutputTokens: 100,
        workerActivations: i % 2 === 0 ? 1 : 0,
        toolRoundTrips: 3,
        verifiedTaskCompletions: 1,
        reworkCount: i < 4 ? 1 : 0,
        humanInterventions: i === 0 || i === 1 ? 1 : 0,
        completionLatencyMs: latencies[i],
        observedAt: BASE_TIME + 10_000 + i * 100
      }, BASE_TIME + 20_000)).not.toBeNull();
    }

    const summary = telemetrySummary(BASE_TIME + 20_000);

    // Explicit epistemic metadata (both top-level and nested epistemic block)
    expect(summary.version).toBe(TELEMETRY_SCHEMA_VERSION);
    expect(summary.basis).toBe('observation_only');
    expect(summary.liveQuotaSavingsClaim).toBe('NOT_RUN');
    expect(summary.automaticControlCoupled).toBe(false);
    expect(summary.epistemic).toEqual({
      basis: 'observation_only',
      liveQuotaSavingsClaim: 'NOT_RUN',
      automaticControlCoupled: false
    });

    // Invocation counters
    expect(summary.invocations).toEqual({
      primeInvocations: 2,
      geminiWorkerInvocations: 2,
      gptWorkerInvocations: 2,
      goalJudgeInvocations: 1,
      reviewerInvocations: 1,
      retries: 3,
      statusPollingInvocations: 3 // 1 from gemini_worker+isStatusPolling + 2 from role='status_polling'
    });

    // Local volume counters
    expect(summary.localVolume).toEqual({
      contextBytes: 12_000 + 20 * 1_000,
      estimatedInputTokens: 3_000 + 20 * 250,
      estimatedOutputTokens: 750 + 20 * 100,
      workerActivations: 10,
      toolRoundTrips: 2 + 20 * 3
    });

    // Lifecycle counters
    expect(summary.lifecycle).toEqual({
      verifiedTaskCompletions: 20,
      reworkCount: 4,
      humanInterventions: 2
    });

    // Completion latency stats (20 samples: sorted [0, 100..900, 1000..10000])
    const expectedSum = latencies.reduce((acc, v) => acc + v, 0);
    expect(summary.completionLatencyMs.count).toBe(20);
    expect(summary.completionLatencyMs.sumMs).toBe(expectedSum);
    expect(summary.completionLatencyMs.samples).toEqual(latencies);
    expect(summary.completionLatencyMs.minMs).toBe(0);
    expect(summary.completionLatencyMs.maxMs).toBe(10_000);
    // Even count 20 -> average of index 9 (900) and index 10 (1000) = 950
    expect(summary.completionLatencyMs.medianMs).toBe(950);
    // Nearest-rank p95 for 20 items -> ceil(19) - 1 = index 18 -> 9000
    expect(summary.completionLatencyMs.p95Ms).toBe(9_000);
  });

  it('bounds completionLatencyMs sample array to MAX_LATENCY_SAMPLES while preserving full retained sum and count', () => {
    const total = MAX_LATENCY_SAMPLES + 120;
    for (let i = 1; i <= total; i++) {
      expect(recordTaskYieldObservation({
        completionLatencyMs: i,
        observedAt: BASE_TIME + i
      }, BASE_TIME + total)).not.toBeNull();
    }

    const summary = telemetrySummary(BASE_TIME + total);
    expect(summary.completionLatencyMs.count).toBe(total);
    expect(summary.completionLatencyMs.sumMs).toBe((total * (total + 1)) / 2);
    expect(summary.completionLatencyMs.samples).toHaveLength(MAX_LATENCY_SAMPLES);
    // Most recent MAX_LATENCY_SAMPLES values: [121 .. 632]
    expect(summary.completionLatencyMs.samples[0]).toBe(121);
    expect(summary.completionLatencyMs.samples[MAX_LATENCY_SAMPLES - 1]).toBe(total);
    expect(summary.completionLatencyMs.minMs).toBe(121);
    expect(summary.completionLatencyMs.maxMs).toBe(total);
    expect(summary.completionLatencyMs.medianMs).toBe((121 + total) / 2);
  });

  it('keeps fiveHour and weekly passive quota windows strictly independent per slotId + tier', () => {
    const slotProA = 'slot-pro-alpha';
    const slotProB = 'slot-pro-beta';

    // 1. Observe only fiveHour for slotProA / pro
    const ev1 = recordPassiveQuotaObservation({
      slotId: slotProA,
      tier: 'pro',
      fiveHour: { usedPercent: 35, resetAt: BASE_TIME + 18_000_000, observedAt: BASE_TIME + 1_000 }
    }, BASE_TIME + 1_000);
    expect(ev1).not.toBeNull();
    expect(ev1!.intervalCensoredRoundingErrorPct).toBe(INTERVAL_CENSORED_ROUNDING_ERROR_PCT);

    // 2. Observe only weekly for slotProA / pro -> must NOT touch fiveHour
    const ev2 = recordPassiveQuotaObservation({
      slotId: slotProA,
      tier: 'pro',
      weekly: { usedPercent: 12, resetAt: BASE_TIME + 604_800_000, observedAt: BASE_TIME + 2_000 },
      contaminatedByExternalActivity: true
    }, BASE_TIME + 2_000);
    expect(ev2).not.toBeNull();

    // 3. Observe newer fiveHour + STALE weekly in the same call:
    //    fiveHour must update; stale weekly must NOT regress!
    expect(recordPassiveQuotaObservation({
      slotId: slotProA,
      tier: 'pro',
      fiveHour: { remainingPercent: 40, resetAt: BASE_TIME + 18_000_000, observedAt: BASE_TIME + 5_000 },
      weekly: { usedPercent: 99, resetAt: BASE_TIME + 604_800_000, observedAt: BASE_TIME + 500 }
    }, BASE_TIME + 5_000)).not.toBeNull();

    // 4. Same slotId with a DIFFERENT tier ('ultra') stays strictly independent
    expect(recordPassiveQuotaObservation({
      slotId: slotProA,
      tier: 'ultra',
      fiveHour: { usedPercent: 0, remainingPercent: 100, resetAt: null, observedAt: BASE_TIME + 6_000 },
      contaminatedByExternalActivity: false
    }, BASE_TIME + 6_000)).not.toBeNull();

    // 5. Different slotId with same tier ('pro') stays strictly independent
    expect(recordPassiveQuotaObservation({
      slotId: slotProB,
      tier: 'pro',
      weekly: { usedPercent: 80, resetAt: BASE_TIME + 500_000_000, observedAt: BASE_TIME + 7_000 }
    }, BASE_TIME + 7_000)).not.toBeNull();

    const summary = telemetrySummary(BASE_TIME + 7_000);
    expect(summary.quotaSlots).toHaveLength(3);

    const proAHash = hashTelemetryId('slot', slotProA);
    const proBHash = hashTelemetryId('slot', slotProB);

    const proASlot = summary.quotaSlots.find(s => s.slotIdHash === proAHash && s.tier === 'pro');
    expect(proASlot).toBeDefined();
    expect(proASlot!.fiveHour).toEqual({
      usedPercent: 60,
      remainingPercent: 40,
      resetAt: BASE_TIME + 18_000_000,
      observedAt: BASE_TIME + 5_000
    });
    expect(proASlot!.weekly).toEqual({
      usedPercent: 12,
      remainingPercent: 88,
      resetAt: BASE_TIME + 604_800_000,
      observedAt: BASE_TIME + 2_000,
      contaminatedByExternalActivity: true
    });
    expect(proASlot!.intervalCensoredRoundingErrorPct).toBe(1);
    expect(proASlot!.contaminatedByExternalActivity).toBe(true);

    const ultraASlot = summary.quotaSlots.find(s => s.slotIdHash === proAHash && s.tier === 'ultra');
    expect(ultraASlot).toBeDefined();
    expect(ultraASlot!.fiveHour).toEqual({
      usedPercent: 0,
      remainingPercent: 100,
      resetAt: null,
      observedAt: BASE_TIME + 6_000,
      contaminatedByExternalActivity: false
    });
    expect(ultraASlot!.weekly).toBeNull();
    expect(ultraASlot!.intervalCensoredRoundingErrorPct).toBe(1);
    expect(ultraASlot!.contaminatedByExternalActivity).toBe(false);

    const proBSlot = summary.quotaSlots.find(s => s.slotIdHash === proBHash && s.tier === 'pro');
    expect(proBSlot).toBeDefined();
    expect(proBSlot!.fiveHour).toBeNull();
    expect(proBSlot!.weekly).toEqual({
      usedPercent: 80,
      remainingPercent: 20,
      resetAt: BASE_TIME + 500_000_000,
      observedAt: BASE_TIME + 7_000
    });
    expect(proBSlot!.contaminatedByExternalActivity).toBeUndefined();

    // 6. Clean fiveHour update (contaminatedByExternalActivity: false) MUST NOT erase weekly.contaminatedByExternalActivity: true!
    expect(recordPassiveQuotaObservation({
      slotId: slotProA,
      tier: 'pro',
      fiveHour: { remainingPercent: 55, resetAt: BASE_TIME + 18_000_000, observedAt: BASE_TIME + 8_000 },
      contaminatedByExternalActivity: false
    }, BASE_TIME + 8_000)).not.toBeNull();

    const summaryAfterCleanFiveHour = telemetrySummary(BASE_TIME + 8_000);
    const proASlotAfter = summaryAfterCleanFiveHour.quotaSlots.find(s => s.slotIdHash === proAHash && s.tier === 'pro');
    expect(proASlotAfter).toBeDefined();
    expect(proASlotAfter!.fiveHour).toEqual({
      usedPercent: 45,
      remainingPercent: 55,
      resetAt: BASE_TIME + 18_000_000,
      observedAt: BASE_TIME + 8_000,
      contaminatedByExternalActivity: false
    });
    expect(proASlotAfter!.weekly).toEqual({
      usedPercent: 12,
      remainingPercent: 88,
      resetAt: BASE_TIME + 604_800_000,
      observedAt: BASE_TIME + 2_000,
      contaminatedByExternalActivity: true
    });
    expect(proASlotAfter!.contaminatedByExternalActivity).toBe(true);
  });

  it('enforces bounded retention: MAX_TELEMETRY_EVENTS cap, MAX_TELEMETRY_BYTES cap, and 14-day TTL pruning', async () => {
    // Part A: Event count cap (MAX_TELEMETRY_EVENTS = 2_000) with compact events
    const totalCompact = MAX_TELEMETRY_EVENTS + 350;
    for (let i = 0; i < totalCompact; i++) {
      recordInvocationObservation({
        role: 'prime',
        observedAt: BASE_TIME + i
      }, BASE_TIME + totalCompact);
    }

    const snapAfterCountCap = telemetrySnapshot(BASE_TIME + totalCompact);
    expect(snapAfterCountCap.events).toHaveLength(MAX_TELEMETRY_EVENTS);
    expect(snapAfterCountCap.events[0]!.observedAt).toBe(BASE_TIME + 350);
    expect(snapAfterCountCap.events[MAX_TELEMETRY_EVENTS - 1]!.observedAt).toBe(BASE_TIME + totalCompact - 1);
    expect(snapAfterCountCap.estimatedSerializedBytes).toBeLessThanOrEqual(MAX_TELEMETRY_BYTES);

    // Part B: Byte cap (MAX_TELEMETRY_BYTES = 512 * 1024) with dense multi-field events (~390 bytes each)
    resetTelemetryObserverForTests();
    for (let i = 0; i < MAX_TELEMETRY_EVENTS; i++) {
      recordTaskYieldObservation({
        provider: 'gemini',
        tier: 'ultra',
        slotId: `slot-heavy-${i}`,
        sessionId: `session-heavy-${i}`,
        taskId: `task-heavy-${i}`,
        workerId: `worker-heavy-${i}`,
        contextBytes: 1_234_567 + i,
        estimatedInputTokens: 234_567 + i,
        estimatedOutputTokens: 123_456 + i,
        workerActivations: 12,
        toolRoundTrips: 34,
        verifiedTaskCompletions: 1,
        reworkCount: 2,
        humanInterventions: 1,
        completionLatencyMs: 98_765.432,
        observedAt: BASE_TIME + i
      }, BASE_TIME + MAX_TELEMETRY_EVENTS);
    }

    await flushTelemetryObserver(BASE_TIME + MAX_TELEMETRY_EVENTS);
    const persistedPath = path.join(tempDir, 'state', `${TCASE_TELEMETRY_STATE}.json`);
    const rawDisk = await fs.readFile(persistedPath, 'utf8');
    const diskBytes = Buffer.byteLength(rawDisk, 'utf8');

    const snapAfterByteCap = telemetrySnapshot(BASE_TIME + MAX_TELEMETRY_EVENTS);
    expect(diskBytes).toBeLessThanOrEqual(MAX_TELEMETRY_BYTES);
    expect(snapAfterByteCap.estimatedSerializedBytes).toBeLessThanOrEqual(MAX_TELEMETRY_BYTES);
    // Dense events exceed 512 KiB before reaching 2,000 events, proving byte cap actively trimmed oldest events
    expect(snapAfterByteCap.events.length).toBeLessThan(MAX_TELEMETRY_EVENTS);
    expect(snapAfterByteCap.events.length).toBeGreaterThan(500);
    // Newest event is retained
    expect(snapAfterByteCap.events[snapAfterByteCap.events.length - 1]!.observedAt).toBe(
      BASE_TIME + MAX_TELEMETRY_EVENTS - 1
    );

    // Part C: 14-day TTL pruning (MAX_RETENTION_MS = 14 * 86_400_000) for events AND independent quota windows
    resetTelemetryObserverForTests();
    const tOld = BASE_TIME;
    const tFresh = BASE_TIME + MAX_RETENTION_MS + 60_000; // 14 days + 1 minute later
    const tBoundary = tFresh - MAX_RETENTION_MS; // exact 14-day boundary (still retained)

    recordInvocationObservation({ role: 'prime', observedAt: tOld }, tOld);
    recordInvocationObservation({ role: 'reviewer', observedAt: tBoundary }, tBoundary);
    recordPassiveQuotaObservation({
      slotId: 'slot-ttl-1',
      tier: 'pro',
      fiveHour: { usedPercent: 55, observedAt: tOld }
    }, tOld);
    recordPassiveQuotaObservation({
      slotId: 'slot-ttl-1',
      tier: 'pro',
      weekly: { usedPercent: 22, observedAt: tFresh - 3_600_000 }
    }, tFresh - 3_600_000);
    recordPassiveQuotaObservation({
      slotId: 'slot-ttl-expired-both',
      tier: 'ultra',
      fiveHour: { usedPercent: 80, observedAt: tOld },
      weekly: { usedPercent: 70, observedAt: tOld }
    }, tOld);

    const ttlSummary = telemetrySummary(tFresh);
    // Old prime invocation is pruned; boundary reviewer invocation stays
    expect(ttlSummary.invocations.primeInvocations).toBe(0);
    expect(ttlSummary.invocations.reviewerInvocations).toBe(1);

    // slot-ttl-expired-both is completely evicted; slot-ttl-1 retains ONLY fresh weekly window
    expect(ttlSummary.quotaSlots).toHaveLength(1);
    const survivingSlot = ttlSummary.quotaSlots[0]!;
    expect(survivingSlot.slotIdHash).toBe(hashTelemetryId('slot', 'slot-ttl-1'));
    expect(survivingSlot.fiveHour).toBeNull();
    expect(survivingSlot.weekly).toEqual({
      usedPercent: 22,
      remainingPercent: 78,
      resetAt: null,
      observedAt: tFresh - 3_600_000
    });
  });

  it('structurally strips/rejects canary secrets, cookies, prompts, bearer tokens, and file paths from memory and disk', async () => {
    const canaries = [
      'CANARY_PROMPT_USER_SECRET_ALPHA',
      'CANARY_FILE_CONTENTS_PRIVATE_KEY_BETA',
      'C:\\Users\\SecretOwner\\Desktop\\private.env',
      '/home/alice/.ssh/id_rsa_CANARY_PATH',
      'SID=CANARY_COOKIE_SESSION_GAMMA; HSID=9999',
      'Bearer sk-CANARY-TOKEN-DELTA-987654321',
      'CANARY_CREDENTIAL_PASSWORD_EPSILON',
      'CANARY_NESTED_WINDOW_SECRET_ZETA',
      'CANARY_SLOT_ID_RAW_EMAIL@example.com',
      'CANARY_SESSION_ID_RAW_TEXT',
      'CANARY_TASK_ID_RAW_TEXT',
      'CANARY_WORKER_ID_RAW_TEXT',
      'CANARY_DISK_INJECTED_PROMPT',
      'CANARY_DISK_BAD_HASH_VALUE'
    ];

    // 1. Extra unexpected properties on valid observations must be stripped completely
    const inv = recordInvocationObservation({
      role: 'prime',
      provider: 'gemini',
      tier: 'pro',
      slotId: 'CANARY_SLOT_ID_RAW_EMAIL@example.com',
      sessionId: 'CANARY_SESSION_ID_RAW_TEXT',
      taskId: 'CANARY_TASK_ID_RAW_TEXT',
      workerId: 'CANARY_WORKER_ID_RAW_TEXT',
      contextBytes: 2048,
      observedAt: BASE_TIME,
      // Hostile extra fields
      prompt: 'CANARY_PROMPT_USER_SECRET_ALPHA',
      fileContents: 'CANARY_FILE_CONTENTS_PRIVATE_KEY_BETA',
      filePath: 'C:\\Users\\SecretOwner\\Desktop\\private.env',
      cookie: 'SID=CANARY_COOKIE_SESSION_GAMMA; HSID=9999',
      authorization: 'Bearer sk-CANARY-TOKEN-DELTA-987654321',
      credentials: { password: 'CANARY_CREDENTIAL_PASSWORD_EPSILON' }
    } as unknown as Parameters<typeof recordInvocationObservation>[0], BASE_TIME);
    expect(inv).not.toBeNull();
    expect(inv!.slotIdHash).toMatch(/^[a-f0-9]{24}$/);
    expect(inv!.sessionIdHash).toMatch(/^[a-f0-9]{24}$/);
    expect(inv!.taskIdHash).toMatch(/^[a-f0-9]{24}$/);
    expect(inv!.workerIdHash).toMatch(/^[a-f0-9]{24}$/);

    const yld = recordTaskYieldObservation({
      verifiedTaskCompletions: 1,
      completionLatencyMs: 500,
      observedAt: BASE_TIME + 1_000,
      prompt: 'CANARY_PROMPT_USER_SECRET_ALPHA',
      path: '/home/alice/.ssh/id_rsa_CANARY_PATH',
      bearerToken: 'Bearer sk-CANARY-TOKEN-DELTA-987654321'
    } as unknown as Parameters<typeof recordTaskYieldObservation>[0], BASE_TIME + 1_000);
    expect(yld).not.toBeNull();

    const qta = recordPassiveQuotaObservation({
      slotId: 'CANARY_SLOT_ID_RAW_EMAIL@example.com',
      tier: 'pro',
      fiveHour: {
        usedPercent: 40,
        observedAt: BASE_TIME + 2_000,
        rawHtml: 'CANARY_NESTED_WINDOW_SECRET_ZETA',
        cookie: 'SID=CANARY_COOKIE_SESSION_GAMMA; HSID=9999'
      } as unknown as NonNullable<Parameters<typeof recordPassiveQuotaObservation>[0]['fiveHour']>,
      secret: 'CANARY_CREDENTIAL_PASSWORD_EPSILON'
    } as unknown as Parameters<typeof recordPassiveQuotaObservation>[0], BASE_TIME + 2_000);
    expect(qta).not.toBeNull();

    // 2. Invalid enum / numeric / boolean payloads carrying secrets must be structurally rejected
    expect(recordInvocationObservation({
      role: 'CANARY_PROMPT_USER_SECRET_ALPHA' as never,
      observedAt: BASE_TIME + 3_000
    }, BASE_TIME + 3_000)).toBeNull();

    expect(recordTaskYieldObservation({
      prompt: 'CANARY_PROMPT_USER_SECRET_ALPHA',
      filePath: 'C:\\Users\\SecretOwner\\Desktop\\private.env'
    } as never, BASE_TIME + 3_000)).toBeNull();

    expect(recordTaskYieldObservation({
      contextBytes: 'CANARY_FILE_CONTENTS_PRIVATE_KEY_BETA' as never,
      observedAt: BASE_TIME + 3_000
    }, BASE_TIME + 3_000)).toBeNull();

    expect(recordTaskYieldObservation({
      contextBytes: -10,
      verifiedTaskCompletions: 1,
      observedAt: BASE_TIME + 3_000
    }, BASE_TIME + 3_000)).toBeNull();

    expect(recordPassiveQuotaObservation({
      slotId: 'slot-bad',
      tier: 'CANARY_CREDENTIAL_PASSWORD_EPSILON' as never,
      fiveHour: { usedPercent: 10 }
    }, BASE_TIME + 3_000)).toBeNull();

    expect(recordPassiveQuotaObservation({
      slotId: 'slot-bad',
      tier: 'pro',
      fiveHour: { usedPercent: 150 }
    }, BASE_TIME + 3_000)).toBeNull();

    expect(recordPassiveQuotaObservation({
      slotId: 'slot-bad',
      tier: 'pro',
      intervalCensoredRoundingErrorPct: 0 as never,
      fiveHour: { usedPercent: 10 }
    }, BASE_TIME + 3_000)).toBeNull();

    await flushTelemetryObserver(BASE_TIME + 3_000);

    const persistedPath = path.join(tempDir, 'state', `${TCASE_TELEMETRY_STATE}.json`);
    const serializedDisk = await fs.readFile(persistedPath, 'utf8');
    const serializedSnapshot = JSON.stringify(telemetrySnapshot(BASE_TIME + 3_000));
    const serializedSummary = JSON.stringify(telemetrySummary(BASE_TIME + 3_000));

    for (const canary of canaries) {
      expect(serializedDisk).not.toContain(canary);
      expect(serializedSnapshot).not.toContain(canary);
      expect(serializedSummary).not.toContain(canary);
    }

    // 3. Tampered durable file on disk with injected secrets / invalid hash must be stripped/rejected on restore
    const tampered = JSON.parse(serializedDisk) as Record<string, unknown>;
    tampered.prompt = 'CANARY_DISK_INJECTED_PROMPT';
    (tampered.events as Record<string, unknown>[]).push(
      {
        kind: 'invocation',
        observedAt: BASE_TIME + 4_000,
        role: 'reviewer',
        secret: 'CANARY_DISK_INJECTED_PROMPT'
      },
      {
        kind: 'invocation',
        observedAt: BASE_TIME + 4_500,
        role: 'prime',
        slotIdHash: 'CANARY_DISK_BAD_HASH_VALUE'
      }
    );
    await fs.writeFile(persistedPath, JSON.stringify(tampered), 'utf8');

    resetTelemetryObserverForTests();
    const restoredSnap = await restoreTelemetryObserver(BASE_TIME + 5_000);
    await flushTelemetryObserver(BASE_TIME + 5_000);

    const cleanedDisk = await fs.readFile(persistedPath, 'utf8');
    expect(cleanedDisk).not.toContain('CANARY_DISK_INJECTED_PROMPT');
    expect(cleanedDisk).not.toContain('CANARY_DISK_BAD_HASH_VALUE');
    expect(JSON.stringify(restoredSnap)).not.toContain('CANARY_DISK_INJECTED_PROMPT');
    expect(JSON.stringify(restoredSnap)).not.toContain('CANARY_DISK_BAD_HASH_VALUE');

    // Valid reviewer event (stripped of `secret`) restored; malformed `slotIdHash` event rejected
    const restoredSummary = telemetrySummary(BASE_TIME + 5_000);
    expect(restoredSummary.invocations.reviewerInvocations).toBe(1);
    expect(restoredSummary.invocations.primeInvocations).toBe(1);
  });

  it('persists and restores cleanly across restart (flush -> reset -> restore) and is idempotent on repeat restore', async () => {
    recordInvocationObservation({
      role: 'prime',
      provider: 'gemini',
      tier: 'ultra',
      slotId: 'slot-restart-ultra',
      sessionId: 'sess-restart',
      contextBytes: 8_192,
      estimatedInputTokens: 2_048,
      estimatedOutputTokens: 512,
      observedAt: BASE_TIME
    }, BASE_TIME);
    recordInvocationObservation({
      role: 'gpt_worker',
      provider: 'chatgpt',
      tier: 'chatgpt_pro',
      isRetry: true,
      observedAt: BASE_TIME + 1_000
    }, BASE_TIME + 1_000);
    recordTaskYieldObservation({
      workerActivations: 2,
      toolRoundTrips: 7,
      verifiedTaskCompletions: 1,
      reworkCount: 1,
      humanInterventions: 1,
      completionLatencyMs: 1_500,
      observedAt: BASE_TIME + 2_000
    }, BASE_TIME + 2_000);
    recordTaskYieldObservation({
      verifiedTaskCompletions: 1,
      completionLatencyMs: 3_500,
      observedAt: BASE_TIME + 3_000
    }, BASE_TIME + 3_000);
    recordPassiveQuotaObservation({
      slotId: 'slot-restart-ultra',
      tier: 'ultra',
      fiveHour: { usedPercent: 25, resetAt: BASE_TIME + 18_000_000, observedAt: BASE_TIME + 4_000 },
      weekly: { usedPercent: 10, resetAt: BASE_TIME + 604_800_000, observedAt: BASE_TIME + 4_000 },
      contaminatedByExternalActivity: true
    }, BASE_TIME + 4_000);

    const beforeSummary = telemetrySummary(BASE_TIME + 5_000);
    expect(beforeSummary.durability.restored).toBe(false);
    expect(beforeSummary.durability.incompleteObservation).toBe(true);
    expect(beforeSummary.durability.incompleteReasons).toContain('telemetry_not_restored');
    expect(beforeSummary.durability.incompleteReasons).toContain('unflushed_pending_writes');
    await flushTelemetryObserver(BASE_TIME + 5_000);

    // Simulate process restart
    resetTelemetryObserverForTests();
    const emptySummary = telemetrySummary(BASE_TIME + 5_000);
    expect(emptySummary.retainedEventCount).toBe(0);
    expect(emptySummary.invocations.primeInvocations).toBe(0);
    expect(emptySummary.quotaSlots).toHaveLength(0);
    expect(emptySummary.durability.restored).toBe(false);
    expect(emptySummary.durability.incompleteObservation).toBe(true);
    expect(emptySummary.durability.incompleteReasons).toContain('telemetry_not_restored');

    const restoredSnap = await restoreTelemetryObserver(BASE_TIME + 5_000);
    expect(restoredSnap.events).toHaveLength(5);
    expect(restoredSnap.quotaSlots).toHaveLength(1);

    const afterSummary = telemetrySummary(BASE_TIME + 5_000);
    expect(afterSummary.durability.restored).toBe(true);
    expect(afterSummary.durability.incompleteObservation).toBe(false);
    expect(afterSummary.durability.incompleteReasons).toEqual([]);
    const { durability: _beforeDurability, ...beforeRetained } = beforeSummary;
    const { durability: _afterDurability, ...afterRetained } = afterSummary;
    expect(afterRetained).toEqual(beforeRetained);

    // Repeat restore must be idempotent (zero double counting, exact equality including durability)
    await restoreTelemetryObserver(BASE_TIME + 5_000);
    expect(telemetrySummary(BASE_TIME + 5_000)).toEqual(afterSummary);

    // Defensive copy verification: mutating returned summary/snapshot cannot corrupt observer state
    afterSummary.invocations.primeInvocations = 999;
    afterSummary.quotaSlots[0]!.fiveHour!.usedPercent = 99;
    const verifiedAgain = telemetrySummary(BASE_TIME + 5_000);
    expect(verifiedAgain.invocations.primeInvocations).toBe(1);
    expect(verifiedAgain.quotaSlots[0]!.fiveHour!.usedPercent).toBe(25);
  });

  it('handles expired inputs, stale contamination guards, quota slot cap, corrupt disk recovery, and cold-boot merge', async () => {
    const tNow = BASE_TIME + MAX_RETENTION_MS + 10_000;
    const tExpired = BASE_TIME; // older than 14 days relative to tNow

    // 1. Already-expired invocation/yield/quota observations are not retained
    expect(recordInvocationObservation({ role: 'prime', observedAt: tExpired }, tNow)).toBeNull();
    expect(recordTaskYieldObservation({ verifiedTaskCompletions: 1, observedAt: tExpired }, tNow)).toBeNull();
    expect(recordPassiveQuotaObservation({
      slotId: 'slot-expired-only',
      tier: 'pro',
      fiveHour: { usedPercent: 50, observedAt: tExpired }
    }, tNow)).toBeNull();
    expect(telemetrySnapshot(tNow).events).toHaveLength(0);

    // 2. Mixed expired fiveHour + fresh weekly keeps ONLY fresh weekly in both event and slot
    const mixed = recordPassiveQuotaObservation({
      slotId: 'slot-mixed',
      tier: 'pro',
      fiveHour: { usedPercent: 90, observedAt: tExpired },
      weekly: { usedPercent: 15, observedAt: tNow - 1_000 },
      contaminatedByExternalActivity: true
    }, tNow);
    expect(mixed).not.toBeNull();
    expect(mixed!.fiveHour).toBeUndefined();
    expect(mixed!.weekly?.usedPercent).toBe(15);

    // 3. Stale quota update must NOT flip contaminatedByExternalActivity on a newer slot
    expect(recordPassiveQuotaObservation({
      slotId: 'slot-mixed',
      tier: 'pro',
      weekly: { usedPercent: 5, observedAt: tNow - 5_000 },
      contaminatedByExternalActivity: false
    }, tNow)).not.toBeNull();
    const mixedSlot = telemetrySummary(tNow).quotaSlots.find(
      s => s.slotIdHash === hashTelemetryId('slot', 'slot-mixed') && s.tier === 'pro'
    );
    expect(mixedSlot?.weekly?.usedPercent).toBe(15);
    expect(mixedSlot?.contaminatedByExternalActivity).toBe(true);

    // 4. MAX_QUOTA_SLOTS cap keeps only the newest MAX_QUOTA_SLOTS slots
    resetTelemetryObserverForTests();
    for (let i = 0; i < MAX_QUOTA_SLOTS + 5; i++) {
      recordPassiveQuotaObservation({
        slotId: `slot-cap-${i}`,
        tier: 'pro',
        fiveHour: { usedPercent: i % 100, observedAt: BASE_TIME + i * 1_000 }
      }, BASE_TIME + (MAX_QUOTA_SLOTS + 5) * 1_000);
    }
    const cappedSlots = telemetrySummary(BASE_TIME + (MAX_QUOTA_SLOTS + 5) * 1_000).quotaSlots;
    expect(cappedSlots).toHaveLength(MAX_QUOTA_SLOTS);
    expect(cappedSlots.some(s => s.slotIdHash === hashTelemetryId('slot', 'slot-cap-0'))).toBe(false);
    expect(cappedSlots.some(s => s.slotIdHash === hashTelemetryId('slot', `slot-cap-${MAX_QUOTA_SLOTS + 4}`))).toBe(true);

    // 5. Cold-boot race: persisted state merges cleanly with newer in-memory observation without clobbering
    resetTelemetryObserverForTests();
    recordInvocationObservation({ role: 'goal_judge', observedAt: BASE_TIME }, BASE_TIME);
    recordPassiveQuotaObservation({
      slotId: 'slot-merge',
      tier: 'ultra',
      fiveHour: { usedPercent: 20, observedAt: BASE_TIME + 1_000 },
      weekly: { usedPercent: 10, observedAt: BASE_TIME + 1_000 }
    }, BASE_TIME + 1_000);
    await flushTelemetryObserver(BASE_TIME + 2_000);

    resetTelemetryObserverForTests();
    // Simulate a cold-boot observation arriving BEFORE restoreTelemetryObserver runs
    recordInvocationObservation({ role: 'reviewer', observedAt: BASE_TIME + 3_000 }, BASE_TIME + 3_000);
    recordPassiveQuotaObservation({
      slotId: 'slot-merge',
      tier: 'ultra',
      fiveHour: { usedPercent: 35, observedAt: BASE_TIME + 3_000 }
    }, BASE_TIME + 3_000);

    await restoreTelemetryObserver(BASE_TIME + 4_000);
    const mergedSummary = telemetrySummary(BASE_TIME + 4_000);
    expect(mergedSummary.invocations.goalJudgeInvocations).toBe(1);
    expect(mergedSummary.invocations.reviewerInvocations).toBe(1);
    const mergedSlot = mergedSummary.quotaSlots[0]!;
    expect(mergedSlot.fiveHour?.usedPercent).toBe(35); // newer in-memory fiveHour preserved
    expect(mergedSlot.weekly?.usedPercent).toBe(10);   // persisted weekly restored independently

    // 6. Corrupt JSON on disk restores cleanly as empty without throwing
    resetTelemetryObserverForTests();
    const persistedPath = path.join(tempDir, 'state', `${TCASE_TELEMETRY_STATE}.json`);
    await fs.writeFile(persistedPath, '{not valid json!!!', 'utf8');
    const corruptSnap = await restoreTelemetryObserver(BASE_TIME + 5_000);
    expect(corruptSnap.events).toHaveLength(0);
    expect(corruptSnap.quotaSlots).toHaveLength(0);
  });
});
