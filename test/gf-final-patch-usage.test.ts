import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionEvent, SessionSummary } from '../src/shared/session.js';
import type { UsageWindowBoundaryBounds } from '../src/shared/types.js';
import type { UsageWindowKey, UsageWindowTotals } from '../src/shared/usage.js';

const store = vi.hoisted(() => ({
  listUsageSessions: vi.fn(),
  readEvents: vi.fn()
}));
vi.mock('../src/main/session/store.js', () => store);

const catalog = vi.hoisted(() => ({ getChatModels: vi.fn() }));
vi.mock('../src/main/chat-models.js', () => catalog);

const durable = vi.hoisted(() => ({
  readDurable: vi.fn(),
  writeDurableSoon: vi.fn()
}));
vi.mock('../src/main/durable.js', () => durable);

const logger = vi.hoisted(() => ({ logInfo: vi.fn() }));
vi.mock('../src/main/logger.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  logInfo: logger.logInfo
}));

const HOUR_MS = 3_600_000;

let usage: typeof import('../src/main/session/usage.js');
let now: number;

function makeUserEvent(params: {
  time: number;
  messageId: string;
  tokens: number;
  model?: string;
  reasoningEffort?: string;
  conversationId?: string;
  slotId?: string;
}): SessionEvent {
  return {
    kind: 'user_message',
    time: params.time,
    source: 'extension',
    messageId: params.messageId,
    ...(params.conversationId ? { conversationId: params.conversationId } : {}),
    ...(params.model ? { model: params.model } : {}),
    ...(params.reasoningEffort ? { reasoningEffort: params.reasoningEffort } : {}),
    ...(params.slotId ? { slotId: params.slotId } : {}),
    message: { text: 'msg', truncated: true, chars: params.tokens * 4 }
  } as SessionEvent;
}

function makeAssistantEvent(params: {
  time: number;
  messageId: string;
  tokens: number;
  resolvedModel?: string;
  conversationId?: string;
  slotId?: string;
}): SessionEvent {
  return {
    kind: 'assistant_message',
    time: params.time,
    source: 'extension',
    final: true,
    messageId: params.messageId,
    ...(params.conversationId ? { conversationId: params.conversationId } : {}),
    ...(params.resolvedModel ? { resolvedModel: params.resolvedModel } : {}),
    ...(params.slotId ? { slotId: params.slotId } : {}),
    message: { text: 'reply', truncated: true, chars: params.tokens * 4 }
  } as SessionEvent;
}

function makeBaseIntel(
  overrides: Partial<import('../src/main/session/usage.js').CachedSessionIntelligence> = {}
): import('../src/main/session/usage.js').CachedSessionIntelligence {
  return {
    intelVersion: usage.INTEL_CACHE_VERSION,
    inputTokensEst: 0,
    outputTokensEst: 0,
    unbucketedTokensEst: 0,
    unattributedSlotTokensEst: 0,
    accountingStatus: 'hourly_compacted',
    rawTailOverflow: false,
    hourlyBucketsTruncated: false,
    truncatedHourlyTokensEst: 0,
    truncatedHourlyRequests: 0,
    truncatedHourlyMinHourTs: null,
    truncatedHourlyMaxHourTs: null,
    contextPeakTokens: 0,
    contextReplayTokensEst: 0,
    aiRequests: 0,
    toolCalls: 0,
    toolFailures: 0,
    hasObservedModel: true,
    turns: { completed: 0, failed: 0, stopped: 0, stalled: 0, abandoned: 0 },
    models: [],
    slots: [],
    strings: { slots: [], roles: [], models: [], efforts: [] },
    rawTail: [],
    buckets: [],
    waste: {
      repeatedReadsCount: 0,
      repeatedReadsChars: 0,
      redundantStatusPolls: 0,
      failedRetryLoops: 0,
      abandonedOrNoProgressTurns: 0,
      oversizedCount: 0,
      oversizedTokens: 0,
      oversizedExec: 0,
      oversizedRead: 0,
      oversizedAgents: 0,
      oversizedOther: 0
    },
    ...overrides
  };
}

function emptyRollingWindows(): Record<Exclude<UsageWindowKey, 'all'>, UsageWindowTotals> {
  const zero = (): UsageWindowTotals => ({
    requests: 0,
    toolCalls: 0,
    toolFailures: 0,
    localEstimatedTokens: 0,
    replayTokensEst: 0,
    completedTurns: 0,
    failedTurns: 0
  });
  return { '5h': zero(), '24h': zero(), '7d': zero(), '30d': zero() };
}

function emptyRollingBounds(): Record<Exclude<UsageWindowKey, 'all'>, UsageWindowBoundaryBounds> {
  const zero = (): UsageWindowBoundaryBounds => ({
    lowerBoundTokensEst: 0,
    upperBoundTokensEst: 0,
    lowerBoundRequests: 0,
    upperBoundRequests: 0,
    approximateEdge: false,
    rawTailOverflow: false,
    finiteBoundsAvailable: true,
    unavailableReason: null,
    truncatedTokensIncludedEst: 0,
    truncatedRequestsIncluded: 0
  });
  return { '5h': zero(), '24h': zero(), '7d': zero(), '30d': zero() };
}

beforeEach(async () => {
  vi.resetModules();
  catalog.getChatModels.mockReset().mockReturnValue({ models: [] });
  durable.readDurable.mockReset().mockResolvedValue(null);
  durable.writeDurableSoon.mockReset();
  store.listUsageSessions.mockReset().mockResolvedValue([]);
  store.readEvents.mockReset().mockResolvedValue([]);
  now = Date.parse('2026-12-09T12:30:00.000Z');
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  usage = await import('../src/main/session/usage.js');
  usage.resetGeminiUsageForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('FP-E3: Mathematically Valid Usage Bounds & Cache Versioning', () => {
  it('computes valid conservative token AND request upper bounds when >2,048 hourly rows fall inside a rolling window (including 5h via raw-tail overflow)', async () => {
    // 5h window at 12:30Z covers [07:30Z, 12:30Z].
    // Create 2,250 distinct hourly bucket rows inside [08:00Z, 12:00Z) via 30 slots x 15 models across 5 hours
    // plus 1,024 newer events in rawTail at 12:10Z..12:27Z (so all 2,250 earlier events overflow into hourly buckets,
    // yielding 2,250 > MAX_HOURLY_BUCKET_ROWS=2,048 rows -> 202 oldest rows dropped inside [08:00Z, 09:00Z)!).
    const events: SessionEvent[] = [];
    const convSlots: Record<string, string> = {};
    const slotCount = 30;
    const modelCount = 15;
    const hourStarts = [
      Date.parse('2026-12-09T08:00:00.000Z'),
      Date.parse('2026-12-09T09:00:00.000Z'),
      Date.parse('2026-12-09T10:00:00.000Z'),
      Date.parse('2026-12-09T11:00:00.000Z'),
      Date.parse('2026-12-09T12:00:00.000Z')
    ];

    let expectedActual5hTokens = 0;
    let expectedActual5hRequests = 0;

    // 2,250 events (each 100 input tokens + 50 output tokens on companion assistant reply = 150 tokens, 1 request)
    // Wait: to keep exact 1 event per bucket row inside rawTail overflow cleanly, emit 2,250 user messages
    // (100 tokens, 1 request each) at 08:05..12:05, plus 1,024 newest user messages at 12:10..12:27 (200 tokens, 1 req each).
    for (let h = 0; h < hourStarts.length; h++) {
      const base = hourStarts[h]! + 60_000;
      let offset = 0;
      for (let s = 0; s < slotCount; s++) {
        const slotId = `slot-5h-${String(s).padStart(2, '0')}`;
        const convId = `conv-5h-${s}`;
        convSlots[convId] = slotId;
        for (let m = 0; m < modelCount; m++) {
          const ts = base + offset++;
          events.push(
            makeUserEvent({
              time: ts,
              messageId: `u-h${h}-s${s}-m${m}`,
              tokens: 100,
              model: `gem-model-${m}`,
              reasoningEffort: 'high',
              conversationId: convId,
              slotId
            })
          );
          expectedActual5hTokens += 100;
          expectedActual5hRequests += 1;
        }
      }
    }

    const tailBase = Date.parse('2026-12-09T12:10:00.000Z');
    for (let i = 0; i < usage.MAX_RAW_TAIL_EVENTS; i++) {
      events.push(
        makeUserEvent({
          time: tailBase + i * 500,
          messageId: `u-tail-${i}`,
          tokens: 200,
          model: 'gem-model-0',
          reasoningEffort: 'high',
          conversationId: 'conv-5h-0',
          slotId: 'slot-5h-00'
        })
      );
      expectedActual5hTokens += 200;
      expectedActual5hRequests += 1;
    }

    const session: Partial<SessionSummary> = {
      id: 'sess-5h-trunc',
      provider: 'gemini',
      conversationId: 'conv-5h-0',
      chatIds: Object.keys(convSlots),
      geminiConversationSlots: convSlots,
      updatedAt: now,
      events: events.length,
      userMessages: events.length,
      toolCalls: 0,
      estimatedTokens: expectedActual5hTokens
    };
    store.listUsageSessions.mockResolvedValue([session]);
    store.readEvents.mockResolvedValue(events);

    const overview = await usage.usageOverview();
    const intel = overview.intelligence!;
    const expectedDroppedRows = 2250 - usage.MAX_HOURLY_BUCKET_ROWS; // 202 rows
    const expectedDroppedTokens = expectedDroppedRows * 100;
    const expectedDroppedRequests = expectedDroppedRows * 1;

    expect(intel.hourlyBucketsTruncated).toBe(true);
    expect(intel.localEstimated.hourlyBucketsTruncated).toBe(true);
    expect(intel.unknown.hourlyBucketsTruncatedSessionsCount).toBe(1);

    // Every rolling window intersects [08:00Z, 09:00Z), so all 4 windows conservatively include dropped totals.
    for (const key of ['5h', '24h', '7d', '30d'] as const) {
      const bounds = intel.windowBounds![key]!;
      expect(bounds.finiteBoundsAvailable).toBe(true);
      expect(bounds.unavailableReason).toBeNull();
      expect(bounds.approximateEdge).toBe(true);
      expect(bounds.rawTailOverflow).toBe(true);
      expect(bounds.truncatedTokensIncludedEst).toBe(expectedDroppedTokens);
      expect(bounds.truncatedRequestsIncluded).toBe(expectedDroppedRequests);
      expect(bounds.lowerBoundTokensEst).toBeLessThanOrEqual(expectedActual5hTokens);
      expect(bounds.upperBoundTokensEst).not.toBeNull();
      expect(bounds.upperBoundTokensEst!).toBeGreaterThanOrEqual(expectedActual5hTokens);
      expect(bounds.upperBoundTokensEst!).toBe(expectedActual5hTokens);
      expect(bounds.lowerBoundRequests).toBeLessThanOrEqual(expectedActual5hRequests);
      expect(bounds.upperBoundRequests).not.toBeNull();
      expect(bounds.upperBoundRequests!).toBeGreaterThanOrEqual(expectedActual5hRequests);
      expect(bounds.upperBoundRequests!).toBe(expectedActual5hRequests);
    }

    // Verify persisted CachedSessionIntelligence carries full FP-E3 truncation evidence & schema version.
    const persisted = durable.writeDurableSoon.mock.calls.at(-1)![1] as {
      version: number;
      rows: Array<{ intel?: import('../src/main/session/usage.js').CachedSessionIntelligence }>;
    };
    const cachedIntel = persisted.rows[0]!.intel!;
    expect(cachedIntel.intelVersion).toBe(usage.INTEL_CACHE_VERSION);
    expect(cachedIntel.hourlyBucketsTruncated).toBe(true);
    expect(cachedIntel.truncatedHourlyTokensEst).toBe(expectedDroppedTokens);
    expect(cachedIntel.truncatedHourlyRequests).toBe(expectedDroppedRequests);
    expect(cachedIntel.truncatedHourlyMinHourTs).toBe(hourStarts[0]);
    expect(cachedIntel.truncatedHourlyMaxHourTs).toBe(hourStarts[0]);
  });

  it('excludes dropped hourly ranges strictly outside the 5h window from 5h bounds while conservatively including them in intersecting wider windows (7d / 30d)', async () => {
    // At now = 2026-12-09T12:30:00Z:
    // - 5h cutoff  = 2026-12-09T07:30:00Z
    // - 24h cutoff = 2026-12-08T12:30:00Z
    // - 7d cutoff  = 2026-12-02T12:30:00Z
    // - 30d cutoff = 2026-11-09T12:30:00Z
    // Create 2,200 hourly rows spread across hours 48h..157h ago (2d..6.5d ago, strictly inside 7d/30d,
    // strictly OUTSIDE 5h and 24h!): 110 hours x 20 distinct models = 2,200 rows -> 152 oldest rows dropped!
    // Plus 3 exact recent events inside 5h (at 11:00Z, 11:30Z, 12:00Z; 500 tokens each, 1 req each).
    const events: SessionEvent[] = [];
    const hoursCount = 110;
    const modelCount = 20;
    const latestOldHour = Math.floor((now - 48 * HOUR_MS) / HOUR_MS) * HOUR_MS; // ~2 days ago
    const earliestOldHour = latestOldHour - (hoursCount - 1) * HOUR_MS; // ~6.5 days ago

    let oldTotalTokens = 0;
    let oldTotalRequests = 0;

    for (let h = 0; h < hoursCount; h++) {
      const hourTs = earliestOldHour + h * HOUR_MS;
      for (let m = 0; m < modelCount; m++) {
        // 1 request with 300 input tokens + assistant reply with 100 output tokens => 400 tokens, 1 request per bucket row.
        events.push(
          makeUserEvent({
            time: hourTs + m * 10_000 + 1_000,
            messageId: `u-old-h${h}-m${m}`,
            tokens: 300,
            model: `neon-v${m}`,
            reasoningEffort: 'high',
            conversationId: 'conv-wide',
            slotId: 'slot-wide-1'
          })
        );
        events.push(
          makeAssistantEvent({
            time: hourTs + m * 10_000 + 2_000,
            messageId: `a-old-h${h}-m${m}`,
            tokens: 100,
            resolvedModel: `neon-v${m}`,
            conversationId: 'conv-wide',
            slotId: 'slot-wide-1'
          })
        );
        oldTotalTokens += 400;
        oldTotalRequests += 1;
      }
    }

    // 3 exact events strictly inside 5h
    const recentTokens = 3 * 500;
    const recentRequests = 3;
    for (let i = 0; i < 3; i++) {
      events.push(
        makeUserEvent({
          time: now - (90 - i * 20) * 60_000,
          messageId: `u-recent-${i}`,
          tokens: 500,
          model: 'neon-v0',
          reasoningEffort: 'high',
          conversationId: 'conv-wide',
          slotId: 'slot-wide-1'
        })
      );
    }

    store.listUsageSessions.mockResolvedValue([
      {
        id: 'sess-outside-5h',
        provider: 'gemini',
        conversationId: 'conv-wide',
        chatIds: ['conv-wide'],
        geminiConversationSlots: { 'conv-wide': 'slot-wide-1' },
        updatedAt: now,
        events: events.length,
        userMessages: hoursCount * modelCount + recentRequests,
        toolCalls: 0,
        estimatedTokens: oldTotalTokens + recentTokens
      }
    ]);
    store.readEvents.mockResolvedValue(events);

    const overview = await usage.usageOverview();
    const intel = overview.intelligence!;
    const expectedDroppedRows = hoursCount * modelCount - usage.MAX_HOURLY_BUCKET_ROWS; // 2200 - 2048 = 152
    const expectedDroppedTokens = expectedDroppedRows * 400;
    const expectedDroppedRequests = expectedDroppedRows * 1;
    const expectedActual7dTokens = oldTotalTokens + recentTokens;
    const expectedActual7dRequests = oldTotalRequests + recentRequests;

    // 5h window: dropped range is strictly older than 5h -> ZERO inflation!
    const b5h = intel.windowBounds!['5h']!;
    expect(b5h.finiteBoundsAvailable).toBe(true);
    expect(b5h.unavailableReason).toBeNull();
    expect(b5h.approximateEdge).toBe(false);
    expect(b5h.truncatedTokensIncludedEst).toBe(0);
    expect(b5h.truncatedRequestsIncluded).toBe(0);
    expect(b5h.lowerBoundTokensEst).toBe(recentTokens);
    expect(b5h.upperBoundTokensEst).toBe(recentTokens);
    expect(b5h.lowerBoundRequests).toBe(recentRequests);
    expect(b5h.upperBoundRequests).toBe(recentRequests);

    // 24h window: dropped range is ~6.5d ago (strictly older than 24h) -> ZERO inflation!
    const b24h = intel.windowBounds!['24h']!;
    expect(b24h.finiteBoundsAvailable).toBe(true);
    expect(b24h.unavailableReason).toBeNull();
    expect(b24h.truncatedTokensIncludedEst).toBe(0);
    expect(b24h.truncatedRequestsIncluded).toBe(0);
    expect(b24h.lowerBoundTokensEst).toBe(recentTokens);
    expect(b24h.upperBoundTokensEst).toBe(recentTokens);
    expect(b24h.lowerBoundRequests).toBe(recentRequests);
    expect(b24h.upperBoundRequests).toBe(recentRequests);

    // 7d and 30d windows: dropped range intersects -> conservatively includes exact dropped tokens & requests!
    for (const key of ['7d', '30d'] as const) {
      const bounds = intel.windowBounds![key]!;
      expect(bounds.finiteBoundsAvailable).toBe(true);
      expect(bounds.unavailableReason).toBeNull();
      expect(bounds.approximateEdge).toBe(true);
      expect(bounds.truncatedTokensIncludedEst).toBe(expectedDroppedTokens);
      expect(bounds.truncatedRequestsIncluded).toBe(expectedDroppedRequests);
      expect(bounds.lowerBoundTokensEst).toBe(expectedActual7dTokens - expectedDroppedTokens);
      expect(bounds.upperBoundTokensEst).toBe(expectedActual7dTokens);
      expect(bounds.lowerBoundRequests).toBe(expectedActual7dRequests - expectedDroppedRequests);
      expect(bounds.upperBoundRequests).toBe(expectedActual7dRequests);
    }
  });

  it('tracks distinct-hour truncation (>768 hours, <=2,048 rows) with exact range/totals without inflating non-intersecting 5h/24h/7d/30d windows', async () => {
    // 780 distinct hours (> MAX_HOURLY_INTEL_BUCKETS=768), 1 row/hour (< MAX_HOURLY_BUCKET_ROWS=2048).
    // Newest hour is 7h ago (so all go into hourlyBuckets), oldest is 786h ago (~32.75d ago).
    // 12 oldest hours (786h..775h ago) are dropped; every dropped hour + 1h <= 774h ago < 720h (30d cutoff).
    const totalHours = usage.MAX_HOURLY_INTEL_BUCKETS + 12; // 780
    const newestHour = Math.floor((now - 7 * HOUR_MS) / HOUR_MS) * HOUR_MS;
    const oldestHour = newestHour - (totalHours - 1) * HOUR_MS;
    const events: SessionEvent[] = [];

    for (let h = 0; h < totalHours; h++) {
      const hourTs = oldestHour + h * HOUR_MS;
      events.push(
        makeUserEvent({
          time: hourTs + 10_000,
          messageId: `u-780-${h}`,
          tokens: 250,
          model: 'neon',
          reasoningEffort: 'high',
          conversationId: 'conv-780',
          slotId: 'slot-780'
        })
      );
    }

    store.listUsageSessions.mockResolvedValue([
      {
        id: 'sess-780-hours',
        provider: 'gemini',
        conversationId: 'conv-780',
        chatIds: ['conv-780'],
        geminiConversationSlots: { 'conv-780': 'slot-780' },
        updatedAt: now,
        events: events.length,
        userMessages: events.length,
        toolCalls: 0,
        estimatedTokens: totalHours * 250
      }
    ]);
    store.readEvents.mockResolvedValue(events);

    const overview = await usage.usageOverview();
    const intel = overview.intelligence!;
    expect(intel.hourlyBucketsTruncated).toBe(true);
    expect(intel.unknown.hourlyBucketsTruncatedSessionsCount).toBe(1);

    const persisted = durable.writeDurableSoon.mock.calls.at(-1)![1] as {
      rows: Array<{ intel?: import('../src/main/session/usage.js').CachedSessionIntelligence }>;
    };
    const cachedIntel = persisted.rows[0]!.intel!;
    expect(cachedIntel.hourlyBucketsTruncated).toBe(true);
    expect(cachedIntel.truncatedHourlyTokensEst).toBe(12 * 250);
    expect(cachedIntel.truncatedHourlyRequests).toBe(12);
    expect(cachedIntel.truncatedHourlyMinHourTs).toBe(oldestHour);
    expect(cachedIntel.truncatedHourlyMaxHourTs).toBe(oldestHour + 11 * HOUR_MS);

    // Since all 12 dropped hours end > 30d ago, NONE of 5h/24h/7d/30d should be inflated by truncated rows!
    for (const key of ['5h', '24h', '7d', '30d'] as const) {
      const bounds = intel.windowBounds![key]!;
      expect(bounds.finiteBoundsAvailable).toBe(true);
      expect(bounds.unavailableReason).toBeNull();
      expect(bounds.truncatedTokensIncludedEst).toBe(0);
      expect(bounds.truncatedRequestsIncluded).toBe(0);
    }
  });

  it('enforces exact half-open interval intersection [minHourTs, maxHourTs + 3_600_000) vs [cutoff, now]', () => {
    const exactNoon = Date.parse('2026-12-09T12:00:00.000Z'); // 5h cutoff = 07:00:00Z exact
    const hour06 = Date.parse('2026-12-09T06:00:00.000Z'); // [06:00, 07:00) -> strictly before 07:00Z
    const hour07 = Date.parse('2026-12-09T07:00:00.000Z'); // [07:00, 08:00) -> intersects [07:00, 12:00]
    const hour13 = Date.parse('2026-12-09T13:00:00.000Z'); // [13:00, 14:00) -> strictly after 12:00Z

    // 1. maxHourTs + 1h === cutoff (06:00 + 1h === 07:00) -> strictly disjoint from 5h, intersects 24h!
    {
      const wins = emptyRollingWindows();
      const bounds = emptyRollingBounds();
      usage.accumulateSessionRollingWindows(
        makeBaseIntel({
          hourlyBucketsTruncated: true,
          truncatedHourlyTokensEst: 1_200,
          truncatedHourlyRequests: 4,
          truncatedHourlyMinHourTs: hour06,
          truncatedHourlyMaxHourTs: hour06
        }),
        exactNoon,
        wins,
        bounds
      );
      expect(bounds['5h'].truncatedTokensIncludedEst).toBe(0);
      expect(bounds['5h'].truncatedRequestsIncluded).toBe(0);
      expect(bounds['5h'].upperBoundTokensEst).toBe(0);
      expect(bounds['5h'].upperBoundRequests).toBe(0);
      expect(bounds['5h'].approximateEdge).toBe(false);
      expect(bounds['24h'].truncatedTokensIncludedEst).toBe(1_200);
      expect(bounds['24h'].truncatedRequestsIncluded).toBe(4);
      expect(bounds['24h'].upperBoundTokensEst).toBe(1_200);
      expect(bounds['24h'].upperBoundRequests).toBe(4);
      expect(bounds['24h'].approximateEdge).toBe(true);
    }

    // 2. maxHourTs === cutoff (07:00 + 1h === 08:00 > 07:00) -> intersects 5h!
    {
      const wins = emptyRollingWindows();
      const bounds = emptyRollingBounds();
      usage.accumulateSessionRollingWindows(
        makeBaseIntel({
          hourlyBucketsTruncated: true,
          truncatedHourlyTokensEst: 1_200,
          truncatedHourlyRequests: 4,
          truncatedHourlyMinHourTs: hour07,
          truncatedHourlyMaxHourTs: hour07
        }),
        exactNoon,
        wins,
        bounds
      );
      expect(bounds['5h'].truncatedTokensIncludedEst).toBe(1_200);
      expect(bounds['5h'].truncatedRequestsIncluded).toBe(4);
      expect(bounds['5h'].upperBoundTokensEst).toBe(1_200);
      expect(bounds['5h'].upperBoundRequests).toBe(4);
      expect(bounds['5h'].approximateEdge).toBe(true);
    }

    // 3. minHourTs > now (13:00 > 12:00) -> strictly disjoint from all rolling windows!
    {
      const wins = emptyRollingWindows();
      const bounds = emptyRollingBounds();
      usage.accumulateSessionRollingWindows(
        makeBaseIntel({
          hourlyBucketsTruncated: true,
          truncatedHourlyTokensEst: 1_200,
          truncatedHourlyRequests: 4,
          truncatedHourlyMinHourTs: hour13,
          truncatedHourlyMaxHourTs: hour13
        }),
        exactNoon,
        wins,
        bounds
      );
      for (const key of ['5h', '24h', '7d', '30d'] as const) {
        expect(bounds[key].truncatedTokensIncludedEst).toBe(0);
        expect(bounds[key].truncatedRequestsIncluded).toBe(0);
        expect(bounds[key].upperBoundTokensEst).toBe(0);
        expect(bounds[key].upperBoundRequests).toBe(0);
      }
    }
  });

  it.each([
    {
      label: 'missing timestamp range (null min/max)',
      patch: {
        truncatedHourlyTokensEst: 4_000,
        truncatedHourlyRequests: 8,
        truncatedHourlyMinHourTs: null,
        truncatedHourlyMaxHourTs: null
      }
    },
    {
      label: 'missing dropped request totals (undefined)',
      patch: {
        truncatedHourlyTokensEst: 4_000,
        truncatedHourlyRequests: undefined,
        truncatedHourlyMinHourTs: Date.parse('2026-12-09T09:00:00.000Z'),
        truncatedHourlyMaxHourTs: Date.parse('2026-12-09T10:00:00.000Z')
      }
    },
    {
      label: 'missing dropped token totals (undefined)',
      patch: {
        truncatedHourlyTokensEst: undefined,
        truncatedHourlyRequests: 8,
        truncatedHourlyMinHourTs: Date.parse('2026-12-09T09:00:00.000Z'),
        truncatedHourlyMaxHourTs: Date.parse('2026-12-09T10:00:00.000Z')
      }
    },
    {
      label: 'inverted timestamp range (minHourTs > maxHourTs)',
      patch: {
        truncatedHourlyTokensEst: 4_000,
        truncatedHourlyRequests: 8,
        truncatedHourlyMinHourTs: Date.parse('2026-12-09T11:00:00.000Z'),
        truncatedHourlyMaxHourTs: Date.parse('2026-12-09T09:00:00.000Z')
      }
    },
    {
      label: 'zero sentinel timestamps (minHourTs === 0)',
      patch: {
        truncatedHourlyTokensEst: 4_000,
        truncatedHourlyRequests: 8,
        truncatedHourlyMinHourTs: 0,
        truncatedHourlyMaxHourTs: 0
      }
    }
  ])('fails closed with null upper bounds and unavailableReason on degraded truncated cache: $label', async ({ patch }) => {
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const degradedSession: Partial<SessionSummary> = {
      id: 'sess-degraded',
      provider: 'gemini',
      updatedAt: now,
      events: 20,
      userMessages: 10,
      toolCalls: 0,
      estimatedTokens: 5_000
    };
    const healthySession: Partial<SessionSummary> = {
      id: 'sess-healthy',
      provider: 'gemini',
      updatedAt: now,
      events: 1,
      userMessages: 1,
      toolCalls: 0,
      estimatedTokens: 500
    };
    const degradedRevision = `256000:${timezone}:gemini:prime:::${now}:20:5000`;
    const degradedIntel = makeBaseIntel({
      intelVersion: usage.INTEL_CACHE_VERSION,
      inputTokensEst: 5_000,
      outputTokensEst: 0,
      unbucketedTokensEst: 4_000,
      aiRequests: 10,
      hourlyBucketsTruncated: true,
      rawTail: [[now - 60_000, 0, 0, 0, 0, 1_000, 0, 2, 0, 0, 1_000, 0, 0]],
      strings: { slots: [usage.UNATTRIBUTED_SLOT_ID], roles: ['prime'], models: ['unknown'], efforts: ['unknown'] },
      ...patch
    });

    durable.readDurable.mockResolvedValue({
      version: 11,
      rows: [
        {
          id: 'sess-degraded',
          revision: degradedRevision,
          days: [],
          messages: [],
          intel: degradedIntel
        }
      ]
    });
    store.listUsageSessions.mockResolvedValue([degradedSession, healthySession]);
    store.readEvents.mockImplementation(async (id: string) =>
      id === 'sess-healthy'
        ? [makeUserEvent({ time: now - 30_000, messageId: 'u-h-1', tokens: 500, model: 'neon' })]
        : []
    );

    const overview = await usage.usageOverview();
    const intel = overview.intelligence!;

    // Must not have rebuilt the degraded v2 cache row (testing degraded cached intelligence handling directly),
    // and healthySession must not turn null upper bounds back into a finite number!
    expect(store.readEvents).not.toHaveBeenCalledWith('sess-degraded');
    expect(intel.hourlyBucketsTruncated).toBe(true);

    for (const key of ['5h', '24h', '7d', '30d'] as const) {
      const bounds = intel.windowBounds![key]!;
      expect(bounds.finiteBoundsAvailable).toBe(false);
      expect(bounds.upperBoundTokensEst).toBeNull();
      expect(bounds.upperBoundRequests).toBeNull();
      expect(bounds.approximateEdge).toBe(true);
      expect(bounds.unavailableReason).toBe(usage.TRUNCATED_BOUNDS_UNAVAILABLE_REASON);
      expect(bounds.unavailableReason).toBeTruthy();
      expect(bounds.truncatedTokensIncludedEst).toBe(0);
      expect(bounds.truncatedRequestsIncluded).toBe(0);
      // Lower bounds remain strictly valid observed counts across both sessions (1,000 + 500 tok, 2 + 1 req).
      expect(bounds.lowerBoundTokensEst).toBe(1_500);
      expect(bounds.lowerBoundRequests).toBe(3);
    }
  });

  it('never assigns unknown dimensional attribution (slot, role, model, effort) to arbitrary categories during truncation and keeps local estimates separate from provider quota', async () => {
    // Observe real provider quota for slot-pro-alpha (18% used). Local estimated tokens must NEVER mutate it.
    usage.observeGeminiUsage(
      {
        tier: 'pro',
        observedAt: now - 5_000,
        windows: [{ kind: 'five_hour', usedPercent: 18, resetAt: now + 3 * HOUR_MS }]
      },
      { slotId: 'slot-pro-alpha', accountLabel: 'Pro Alpha', tier: 'pro' }
    );

    // Worker session with NO immutable geminiConversationSlots and NO event slotId,
    // mutable session.geminiSlotId='slot-pro-alpha' + mutable session.selectedModel='carbon'/'high' (MUST BE IGNORED!),
    // mixing known-model events (without effort) and completely unknown-model events across >2,048 hourly buckets.
    const events: SessionEvent[] = [];
    const hoursCount = 110;
    const variants = 20; // 110 * 20 = 2,200 hourly rows > 2,048 -> 152 rows truncated
    const startHour = Math.floor((now - 120 * HOUR_MS) / HOUR_MS) * HOUR_MS;

    let unknownModelTokens = 0;
    let knownNoEffortTokens = 0;

    for (let h = 0; h < hoursCount; h++) {
      const hourTs = startHour + h * HOUR_MS;
      for (let v = 0; v < variants; v++) {
        if (v === 0) {
          // Completely unattributed event: no model, no effort, no slot.
          events.push(
            makeUserEvent({
              time: hourTs + v * 1_000 + 500,
              messageId: `u-unk-h${h}-v${v}`,
              tokens: 300
            })
          );
          unknownModelTokens += 300;
        } else {
          // Observed model name, NO reasoning effort, NO slot.
          events.push(
            makeUserEvent({
              time: hourTs + v * 1_000 + 500,
              messageId: `u-mod-h${h}-v${v}`,
              tokens: 100,
              model: `observed-m${v}`
            })
          );
          knownNoEffortTokens += 100;
        }
      }
    }

    const totalTokens = unknownModelTokens + knownNoEffortTokens;
    store.listUsageSessions.mockResolvedValue([
      {
        id: 'sess-unattrib-trunc',
        provider: 'gemini',
        origin: { kind: 'worker' },
        conversationId: 'conv-unmapped',
        chatIds: ['conv-unmapped'],
        // Mutable fields that MUST NOT hijack unknown historical attribution!
        geminiSlotId: 'slot-pro-alpha',
        selectedModel: { conversationId: 'conv-unmapped', model: 'carbon', reasoningEffort: 'high', observedAt: now },
        updatedAt: now,
        events: events.length,
        userMessages: events.length,
        toolCalls: 0,
        estimatedTokens: totalTokens
      }
    ]);
    store.readEvents.mockResolvedValue(events);

    const overview = await usage.usageOverview();
    const intel = overview.intelligence!;

    expect(intel.hourlyBucketsTruncated).toBe(true);

    // 1. Slot attribution: ALL tokens stay strictly in UNATTRIBUTED_SLOT_ID, NEVER assigned to 'slot-pro-alpha'!
    expect(intel.localEstimated.bySlot.some(row => row.slotId === 'slot-pro-alpha')).toBe(false);
    expect(intel.localEstimated.bySlot).toEqual([
      expect.objectContaining({
        provider: 'gemini',
        slotId: usage.UNATTRIBUTED_SLOT_ID,
        tier: null,
        localEstimatedTokens: totalTokens
      })
    ]);
    expect(intel.unknown.unattributedSlotTokensEst).toBe(totalTokens);
    expect(intel.unknown.sessionsWithoutSlotCount).toBe(1);

    // 2. Model & effort attribution: NEVER attributed to mutable 'carbon' / 'high'; unknown stays model='unknown', effort=null;
    //    observed models without effort keep reasoningEffort=null (never fabricated!).
    expect(intel.localEstimated.byProviderModel.some(row => row.model === 'carbon')).toBe(false);
    expect(intel.localEstimated.byProviderModel.some(row => row.reasoningEffort === 'high')).toBe(false);
    expect(intel.localEstimated.byProviderModel).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          provider: 'gemini',
          model: 'unknown',
          reasoningEffort: null,
          localEstimatedTokens: unknownModelTokens
        })
      ])
    );
    for (const row of intel.localEstimated.byProviderModel) {
      expect(row.reasoningEffort).toBeNull();
    }

    // 3. Role attribution: stays strictly 'worker' (NEVER fabricated into 'prime' or 'helper') and total matches lifetime tokens.
    expect(intel.localEstimated.byRole).toEqual([
      expect.objectContaining({
        role: 'worker',
        sessions: 1,
        localEstimatedTokens: totalTokens
      })
    ]);

    // 4. Local estimated tokens remain strictly separated from provider-reported Gemini quota!
    expect(intel.localEstimated.basis).toBe('local_estimated_replay');
    expect(intel.providerReported).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: 'provider_reported',
          provider: 'gemini',
          slotId: 'slot-pro-alpha',
          usedPercent: 18,
          remainingPercent: 82
        })
      ])
    );
  });

  it('invalidates pre-patch CachedSessionIntelligence lacking schema version/truncation fields and rebuilds cleanly from transcript', async () => {
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    // Build a real session with >2,048 hourly rows (~3 days ago, strictly outside 5h, inside 7d/30d).
    const events: SessionEvent[] = [];
    const hoursCount = 110;
    const modelCount = 20; // 2,200 hourly rows -> 152 dropped
    const startHour = Math.floor((now - 130 * HOUR_MS) / HOUR_MS) * HOUR_MS;

    for (let h = 0; h < hoursCount; h++) {
      const hourTs = startHour + h * HOUR_MS;
      for (let m = 0; m < modelCount; m++) {
        events.push(
          makeUserEvent({
            time: hourTs + m * 1_000 + 100,
            messageId: `u-mig-h${h}-m${m}`,
            tokens: 100,
            model: `gem-mig-${m}`,
            reasoningEffort: 'medium',
            conversationId: 'conv-mig',
            slotId: 'slot-mig'
          })
        );
      }
    }

    const totalTokens = hoursCount * modelCount * 100;
    const session: Partial<SessionSummary> = {
      id: 'sess-prepatch-v11',
      provider: 'gemini',
      conversationId: 'conv-mig',
      chatIds: ['conv-mig'],
      updatedAt: now,
      events: events.length,
      userMessages: events.length,
      toolCalls: 0,
      estimatedTokens: totalTokens
    };
    const exactCurrentRevision = `256000:${timezone}:gemini:prime:::${now}:${events.length}:${totalTokens}`;

    // Seed pre-patch v11 cache with EXACT matching revision, hourlyBucketsTruncated: true,
    // and NO intelVersion / NO truncatedHourlyRequests / NO truncatedHourlyMinHourTs / NO truncatedHourlyMaxHourTs!
    const prePatchIntelWithoutVersion = {
      inputTokensEst: totalTokens,
      outputTokensEst: 0,
      unbucketedTokensEst: 15_200,
      unattributedSlotTokensEst: 0,
      accountingStatus: 'partial_unbucketed' as const,
      rawTailOverflow: false,
      hourlyBucketsTruncated: true,
      contextPeakTokens: totalTokens,
      contextReplayTokensEst: totalTokens,
      aiRequests: events.length,
      toolCalls: 0,
      toolFailures: 0,
      hasObservedModel: true,
      turns: { completed: 0, failed: 0, stopped: 0, stalled: 0, abandoned: 0 },
      models: [],
      slots: [],
      strings: { slots: [], roles: [], models: [], efforts: [] },
      rawTail: [],
      buckets: [],
      waste: {
        repeatedReadsCount: 0,
        repeatedReadsChars: 0,
        redundantStatusPolls: 0,
        failedRetryLoops: 0,
        abandonedOrNoProgressTurns: 0,
        oversizedCount: 0,
        oversizedTokens: 0,
        oversizedExec: 0,
        oversizedRead: 0,
        oversizedAgents: 0,
        oversizedOther: 0
      }
    };

    durable.readDurable.mockResolvedValue({
      version: 11,
      rows: [
        {
          id: 'sess-prepatch-v11',
          revision: exactCurrentRevision,
          days: [],
          messages: [],
          intel: prePatchIntelWithoutVersion
        }
      ]
    });
    store.listUsageSessions.mockResolvedValue([session]);
    store.readEvents.mockResolvedValue(events);

    const first = await usage.usageOverview();
    const intel = first.intelligence!;

    // MUST have invalidated pre-patch intel despite matching revision and rebuilt from transcript!
    expect(store.readEvents).toHaveBeenCalledTimes(1);
    expect(store.readEvents).toHaveBeenCalledWith('sess-prepatch-v11');

    const expectedDroppedRows = hoursCount * modelCount - usage.MAX_HOURLY_BUCKET_ROWS; // 152
    const expectedDroppedTokens = expectedDroppedRows * 100;
    const expectedDroppedRequests = expectedDroppedRows * 1;

    expect(intel.hourlyBucketsTruncated).toBe(true);
    expect(intel.windowBounds!['5h']!.finiteBoundsAvailable).toBe(true);
    expect(intel.windowBounds!['5h']!.truncatedTokensIncludedEst).toBe(0);
    expect(intel.windowBounds!['5h']!.truncatedRequestsIncluded).toBe(0);
    expect(intel.windowBounds!['7d']!.finiteBoundsAvailable).toBe(true);
    expect(intel.windowBounds!['7d']!.truncatedTokensIncludedEst).toBe(expectedDroppedTokens);
    expect(intel.windowBounds!['7d']!.truncatedRequestsIncluded).toBe(expectedDroppedRequests);
    expect(intel.windowBounds!['7d']!.upperBoundTokensEst).toBe(totalTokens);
    expect(intel.windowBounds!['7d']!.upperBoundRequests).toBe(events.length);

    // Persisted cache must now carry INTEL_CACHE_VERSION and all 4 truncation fields.
    const persisted = structuredClone(durable.writeDurableSoon.mock.calls.at(-1)![1]) as {
      version: number;
      rows: Array<{ intel?: import('../src/main/session/usage.js').CachedSessionIntelligence }>;
    };
    expect(persisted.rows[0]!.intel!.intelVersion).toBe(usage.INTEL_CACHE_VERSION);
    expect(persisted.rows[0]!.intel!.truncatedHourlyTokensEst).toBe(expectedDroppedTokens);
    expect(persisted.rows[0]!.intel!.truncatedHourlyRequests).toBe(expectedDroppedRequests);
    expect(persisted.rows[0]!.intel!.truncatedHourlyMinHourTs).toBe(startHour);
    expect(persisted.rows[0]!.intel!.truncatedHourlyMaxHourTs).toBeGreaterThanOrEqual(startHour);

    // Restart with the upgraded persisted cache -> reuses cache with ZERO transcript rereads and identical valid bounds!
    vi.resetModules();
    durable.readDurable.mockResolvedValue(persisted);
    store.readEvents.mockClear();
    usage = await import('../src/main/session/usage.js');

    const second = await usage.usageOverview();
    expect(store.readEvents).not.toHaveBeenCalled();
    expect(second.intelligence!.windowBounds!['5h']).toEqual(first.intelligence!.windowBounds!['5h']);
    expect(second.intelligence!.windowBounds!['7d']).toEqual(first.intelligence!.windowBounds!['7d']);
    expect(second.intelligence!.windowBounds!['30d']).toEqual(first.intelligence!.windowBounds!['30d']);

    // Also verify an explicit legacy `intelVersion: 1` cache row is invalidated and rebuilt.
    vi.resetModules();
    const v1Cache = structuredClone(persisted);
    v1Cache.rows[0]!.intel!.intelVersion = 1;
    durable.readDurable.mockResolvedValue(v1Cache);
    store.readEvents.mockClear();
    usage = await import('../src/main/session/usage.js');

    const third = await usage.usageOverview();
    expect(store.readEvents).toHaveBeenCalledTimes(1);
    expect(third.intelligence!.windowBounds!['7d']!.upperBoundTokensEst).toBe(totalTokens);
    expect(third.intelligence!.windowBounds!['7d']!.upperBoundRequests).toBe(events.length);
  });

  it('combines distinct-hour (>768h) and row-cap (>2,048) truncation into one exact dropped range/total without inflating disjoint 5h/24h windows', async () => {
    // Build 772 distinct hours (>768 -> 4 oldest hours dropped by hour cap) where the remaining 768 hours
    // have 3 models per hour = 2,304 rows (>2,048 -> 256 oldest remaining rows dropped by row cap).
    // Newest hour is 48h ago (strictly outside 5h and 24h), so:
    // - 4 oldest hours (819h..816h ago) x 1 row = 4 rows dropped by 768-hour cap (100 tok, 1 req each)
    // - Next 256 rows (~815h..730h ago, i.e. 33.9d..30.4d ago -> wait: put newest hour at 7h ago so
    //   remaining 768 hours span [774h ago, 7h ago], and the 256 dropped rows span [774h ago, 689h ago] = [32.25d, 28.7d]!)
    // That puts maxHourTs inside 30d (28.7d ago) and strictly OUTSIDE 5h, 24h, and 7d!
    const newestHour = Math.floor((now - 7 * HOUR_MS) / HOUR_MS) * HOUR_MS;
    const keptHoursCount = usage.MAX_HOURLY_INTEL_BUCKETS; // 768
    const extraOldHours = 4;
    const oldestKeptHour = newestHour - (keptHoursCount - 1) * HOUR_MS; // 774h ago
    const oldestHour = oldestKeptHour - extraOldHours * HOUR_MS; // 778h ago
    const events: SessionEvent[] = [];

    // 4 hours dropped strictly by MAX_HOURLY_INTEL_BUCKETS (1 row/hour, 500 tok, 1 req each)
    for (let h = 0; h < extraOldHours; h++) {
      const hourTs = oldestHour + h * HOUR_MS;
      events.push(
        makeUserEvent({
          time: hourTs + 1_000,
          messageId: `u-cap768-${h}`,
          tokens: 500,
          model: 'neon-0',
          conversationId: 'conv-combo',
          slotId: 'slot-combo'
        })
      );
    }

    // 768 hours x 3 models = 2,304 rows -> oldest 256 rows dropped by MAX_HOURLY_BUCKET_ROWS (100 tok, 1 req each)
    // 256 rows = 85 full hours (255 rows) + 1 row in the 86th hour => maxHourTs = oldestKeptHour + 85h (~689h ago = 28.7d ago!)
    for (let h = 0; h < keptHoursCount; h++) {
      const hourTs = oldestKeptHour + h * HOUR_MS;
      for (let m = 0; m < 3; m++) {
        events.push(
          makeUserEvent({
            time: hourTs + (m + 1) * 1_000,
            messageId: `u-cap2048-${h}-${m}`,
            tokens: 100,
            model: `neon-${m}`,
            conversationId: 'conv-combo',
            slotId: 'slot-combo'
          })
        );
      }
    }

    store.listUsageSessions.mockResolvedValue([
      {
        id: 'sess-combo-trunc',
        provider: 'gemini',
        conversationId: 'conv-combo',
        chatIds: ['conv-combo'],
        geminiConversationSlots: { 'conv-combo': 'slot-combo' },
        updatedAt: now,
        events: events.length,
        userMessages: events.length,
        toolCalls: 0,
        estimatedTokens: extraOldHours * 500 + keptHoursCount * 3 * 100
      }
    ]);
    store.readEvents.mockResolvedValue(events);

    const overview = await usage.usageOverview();
    const intel = overview.intelligence!;
    const expectedDroppedTokens = extraOldHours * 500 + (keptHoursCount * 3 - usage.MAX_HOURLY_BUCKET_ROWS) * 100;
    const expectedDroppedRequests = extraOldHours + (keptHoursCount * 3 - usage.MAX_HOURLY_BUCKET_ROWS);

    const persisted = durable.writeDurableSoon.mock.calls.at(-1)![1] as {
      rows: Array<{ intel?: import('../src/main/session/usage.js').CachedSessionIntelligence }>;
    };
    const cachedIntel = persisted.rows[0]!.intel!;
    expect(cachedIntel.hourlyBucketsTruncated).toBe(true);
    expect(cachedIntel.truncatedHourlyTokensEst).toBe(expectedDroppedTokens);
    expect(cachedIntel.truncatedHourlyRequests).toBe(expectedDroppedRequests);
    expect(cachedIntel.truncatedHourlyMinHourTs).toBe(oldestHour);
    expect(cachedIntel.truncatedHourlyMaxHourTs).toBe(oldestKeptHour + 85 * HOUR_MS);

    // 5h, 24h, and 7d do NOT intersect [oldestHour, oldestKeptHour + 86h) (~28.7d ago) -> ZERO inflation!
    for (const key of ['5h', '24h', '7d'] as const) {
      expect(intel.windowBounds![key]!.finiteBoundsAvailable).toBe(true);
      expect(intel.windowBounds![key]!.truncatedTokensIncludedEst).toBe(0);
      expect(intel.windowBounds![key]!.truncatedRequestsIncluded).toBe(0);
    }

    // 30d DOES intersect (~28.7d ago is inside 30d!) -> conservatively includes combined dropped totals!
    const b30d = intel.windowBounds!['30d']!;
    expect(b30d.finiteBoundsAvailable).toBe(true);
    expect(b30d.unavailableReason).toBeNull();
    expect(b30d.approximateEdge).toBe(true);
    expect(b30d.truncatedTokensIncludedEst).toBe(expectedDroppedTokens);
    expect(b30d.truncatedRequestsIncluded).toBe(expectedDroppedRequests);
    expect(b30d.upperBoundTokensEst).toBe(b30d.lowerBoundTokensEst + expectedDroppedTokens);
    expect(b30d.upperBoundRequests).toBe(b30d.lowerBoundRequests + expectedDroppedRequests);
  });

  it('aggregates multi-session fail-closed bounds commutatively regardless of session order', () => {
    const validTrunc = makeBaseIntel({
      hourlyBucketsTruncated: true,
      truncatedHourlyTokensEst: 3_000,
      truncatedHourlyRequests: 5,
      truncatedHourlyMinHourTs: Date.parse('2026-12-09T10:00:00.000Z'),
      truncatedHourlyMaxHourTs: Date.parse('2026-12-09T11:00:00.000Z'),
      rawTail: [[now - 10_000, 0, 0, 0, 0, 800, 200, 2, 0, 0, 1_000, 0, 0]]
    });
    const degradedTrunc = makeBaseIntel({
      hourlyBucketsTruncated: true,
      truncatedHourlyTokensEst: 9_000,
      truncatedHourlyRequests: undefined,
      truncatedHourlyMinHourTs: null,
      truncatedHourlyMaxHourTs: null,
      rawTail: [[now - 20_000, 0, 0, 0, 0, 400, 100, 1, 0, 0, 500, 0, 0]]
    });

    const winsAB = emptyRollingWindows();
    const boundsAB = emptyRollingBounds();
    usage.accumulateSessionRollingWindows(validTrunc, now, winsAB, boundsAB);
    usage.accumulateSessionRollingWindows(degradedTrunc, now, winsAB, boundsAB);

    const winsBA = emptyRollingWindows();
    const boundsBA = emptyRollingBounds();
    usage.accumulateSessionRollingWindows(degradedTrunc, now, winsBA, boundsBA);
    usage.accumulateSessionRollingWindows(validTrunc, now, winsBA, boundsBA);

    expect(boundsAB).toEqual(boundsBA);
    for (const key of ['5h', '24h', '7d', '30d'] as const) {
      expect(boundsAB[key].finiteBoundsAvailable).toBe(false);
      expect(boundsAB[key].upperBoundTokensEst).toBeNull();
      expect(boundsAB[key].upperBoundRequests).toBeNull();
      expect(boundsAB[key].truncatedTokensIncludedEst).toBe(0);
      expect(boundsAB[key].truncatedRequestsIncluded).toBe(0);
      expect(boundsAB[key].unavailableReason).toBe(usage.TRUNCATED_BOUNDS_UNAVAILABLE_REASON);
      expect(boundsAB[key].lowerBoundTokensEst).toBe(1_500);
      expect(boundsAB[key].lowerBoundRequests).toBe(3);
    }
  });
});
