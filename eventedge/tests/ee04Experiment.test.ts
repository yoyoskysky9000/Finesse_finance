import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { computeEventEdgeConfigHash } from '../config/index';
import { initializeEventEdgeLedger } from '../db/migrations';
import {
  normalizeKalshiMarketToSnapshot,
  persistMarketSnapshot,
  type KalshiRawEvent,
  type KalshiRawMarket,
} from '../discovery/index';
import { evaluateExperiment } from '../evaluation/index';
import {
  EE04_FROZEN_SPEC,
  buildEe04SnapshotContext,
  detectQuantDegeneracyGroups,
  evaluateEe04BaseRate,
  evaluateEe04Ensemble,
  evaluateEe04MarketStages,
  evaluateEe04Quant,
  type Ee04MarketSnapshotContext,
  type ForecastRecord,
} from '../forecasting/index';
import {
  appendHistoricalFamilyOutcome,
  extractEe04TermKey,
  ingestHistoricalFamilyOutcomes,
  resolvePointInTimeHistoricalOutcomes,
} from '../historical/index';
import {
  DEFAULT_SETTLEMENT_STALE_HOURS_AFTER_CLOSE,
  DEFAULT_SETTLEMENT_STALE_MS_AFTER_CLOSE,
  SETTLEMENT_STALE_REASON,
  auditContractInLifecycle,
  conditionalTransitionActiveToSettlementPending,
  getContractLifecycleHistory,
  getContractLifecycleState,
  isContractFlaggedSettlementStale,
  recordContractSettlement,
  registerDiscoveredContract,
  transitionContractLifecycle,
} from '../lifecycle/index';
import {
  ForecastInvariantViolationError,
  getEffectiveForecastsForExperimentMarket,
  getForecastsForExperiment,
  saveForecast,
} from '../persistence/index';
import {
  EE04_CYCLE_STEPS,
  Ee04CycleLockError,
  FOURTH_EXPERIMENT,
  FOURTH_EXPERIMENT_ID,
  createFourthExperimentConfig,
  createThirdExperimentConfig,
  registerFourthExperiment,
  runEe04Cycle,
  runEe04SettlementSweep,
} from '../runner/index';

const EXPECTED_EE03_CONFIG_HASH =
  'cb0ae9f36ca32edcbf6a6c250bd2975c3045bc8c50c33e5d085a67a29c239aa9';

function makeClearKalshiMarket(overrides: Partial<KalshiRawMarket> & { ticker: string; event_ticker: string }): KalshiRawMarket {
  return {
    ticker: overrides.ticker,
    event_ticker: overrides.event_ticker,
    series_ticker: overrides.series_ticker ?? 'KXEARNINGSMENTIONAAPL',
    category: overrides.category ?? 'Companies',
    title: overrides.title ?? 'Will Apple mention the word on its earnings call?',
    yes_sub_title: overrides.yes_sub_title ?? 'Siri',
    status: overrides.status ?? 'open',
    yes_bid: overrides.yes_bid === undefined ? 40 : overrides.yes_bid,
    yes_ask: overrides.yes_ask === undefined ? 50 : overrides.yes_ask,
    no_bid: overrides.no_bid === undefined ? 50 : overrides.no_bid,
    no_ask: overrides.no_ask === undefined ? 60 : overrides.no_ask,
    close_time: overrides.close_time ?? '2026-12-20T22:00:00Z',
    expiration_time: overrides.expiration_time ?? '2026-12-21T22:00:00Z',
    rules_primary:
      overrides.rules_primary ??
      'Resolves YES if the official earnings call transcript published by Apple Inc. includes the specified word before 2026-12-20T22:00:00Z.',
    settlement_sources: overrides.settlement_sources ?? [
      { name: 'Apple Investor Relations Official Transcript', url: 'https://investor.apple.com' },
    ],
    custom_strike: overrides.custom_strike ?? { Word: overrides.yes_sub_title ?? 'Siri' },
    ...overrides,
  };
}

function seedHistoricalRows(
  db: ReturnType<typeof initializeEventEdgeLedger>['db'],
  params: {
    family: string;
    termKey: string | null;
    count: number;
    yesCount: number;
    eventPrefix: string;
    tickerPrefix: string;
    closeTimeBaseIso?: string;
    ingestedAt?: string;
  }
): void {
  const baseMs = Date.parse(params.closeTimeBaseIso ?? '2026-10-01T12:00:00.000Z');
  const ingestedAt = params.ingestedAt ?? '2026-11-15T00:00:00.000Z';
  for (let i = 0; i < params.count; i += 1) {
    const closeIso = new Date(baseMs + i * 86_400_000).toISOString();
    appendHistoricalFamilyOutcome(db, {
      family: params.family,
      termKey: params.termKey,
      marketTicker: `${params.tickerPrefix}-${String(i).padStart(3, '0')}`,
      eventId: `${params.eventPrefix}-${String(i).padStart(3, '0')}`,
      outcomeYes: i < params.yesCount ? 1 : 0,
      closeTime: closeIso,
      source: 'test_seed',
      ingestedAt,
    });
  }
}

function approveContractInDb(
  db: ReturnType<typeof initializeEventEdgeLedger>['db'],
  market: KalshiRawMarket,
  capturedAt: string
) {
  const snap = normalizeKalshiMarketToSnapshot(market, null, capturedAt, {
    discoverySource: 'TARGETED',
  });
  persistMarketSnapshot(db, snap);
  registerDiscoveredContract(db, {
    marketId: snap.marketTicker,
    actor: 'test_setup',
    reason: 'DISCOVERED',
    transitionedAt: capturedAt,
  });
  transitionContractLifecycle(db, {
    marketId: snap.marketTicker,
    toState: 'AUDIT_PENDING',
    reason: 'AUDIT',
    actor: 'test_setup',
    transitionedAt: capturedAt,
  });
  const auditRes = auditContractInLifecycle(db, snap, {
    actor: 'test_setup',
    auditedAt: capturedAt,
  });
  assert.equal(auditRes.transition.toState, 'APPROVED');
  return { snap, ruleVersionId: auditRes.ruleVersion.ruleVersionId };
}

describe('EE-V1-BASERATE-04 (EE-04) frozen spec verification', () => {
  it('1. Registration flow works in OBSERVE mode with ee-ensemble-v1.1.0 & full kill criteria, LIVE stays hard-disabled, and EE-03 config hash is unchanged', () => {
    // Verify EE-03 config hash has NOT changed
    const ee03Config = createThirdExperimentConfig({ env: {} });
    assert.equal(computeEventEdgeConfigHash(ee03Config), EXPECTED_EE03_CONFIG_HASH);

    const { db } = initializeEventEdgeLedger(':memory:');
    try {
      const ee04Config = createFourthExperimentConfig({ env: {} });
      assert.equal(ee04Config.mode, 'OBSERVE');
      assert.equal(ee04Config.liveEnabled, false);
      assert.equal(ee04Config.forecasting.ensembleVersion, 'ee-ensemble-v1.1.0');
      assert.equal(ee04Config.forecasting.ensembleWeights.p_base, 0.5);
      assert.equal(ee04Config.forecasting.ensembleWeights.p_quant, 0.5);

      assert.throws(() => createFourthExperimentConfig({ mode: 'LIVE', env: {} }));

      const reg1 = registerFourthExperiment(db, {
        config: ee04Config,
        registeredAt: '2026-12-09T12:00:00.000Z',
      });
      assert.equal(reg1.experimentId, FOURTH_EXPERIMENT_ID);
      assert.equal(reg1.status, 'REGISTERED');
      assert.equal(reg1.modelVersion, 'ee-ensemble-v1.1.0');
      assert.equal(FOURTH_EXPERIMENT.modelVersion, 'ee-ensemble-v1.1.0');
      assert.equal(reg1.hypothesis, FOURTH_EXPERIMENT.hypothesis);
      assert.equal(reg1.configHash, computeEventEdgeConfigHash(ee04Config));

      // Verify kill-criteria includes all 4 design kill conditions + Brier verdict rule
      assert.match(reg1.killCriteria, /Brier/i);
      assert.match(reg1.killCriteria, /passthrough|invariant/i);
      assert.match(reg1.killCriteria, /rollback|wipe/i);
      assert.match(reg1.killCriteria, /abstention-ceiling/i);
      assert.match(reg1.killCriteria, /two-cycle degeneracy/i);

      // Verify baked-in notes reflect §11 coefficients and contain no stale fallback values
      assert.match(reg1.notes, /β0=-1\.00/);
      assert.match(reg1.notes, /β\(z1\)=\+1\.60/);
      assert.match(reg1.notes, /β\(z2\)=\+0\.80/);
      assert.match(reg1.notes, /β\(z3\)=-0\.60/);
      assert.match(reg1.notes, /β\(z4\)=\+0\.50/);
      assert.match(reg1.notes, /45/);
      assert.match(reg1.notes, /β\(z5\)=\+0\.30/);
      assert.doesNotMatch(reg1.notes, /-0\.2|0\.35|0\.25|capped 60d/);

      // Idempotent second call returns identical record
      const reg2 = registerFourthExperiment(db, { config: ee04Config });
      assert.equal(reg2.experimentId, reg1.experimentId);
      assert.equal(reg2.configHash, reg1.configHash);
    } finally {
      db.close();
    }
  });

  it('2. historical_family_outcomes is append-only with point-in-time superseding corrections and exact term_key extraction', async () => {
    // Term key extraction rules:
    // (a) mention family -> mention term token (ignoring company uuid)
    assert.equal(
      extractEe04TermKey({
        family: 'KXEARNINGSMENTIONAAPL',
        marketTicker: 'KXEARNINGSMENTIONAAPL-26DEC20-SIRI',
        eventId: 'KXEARNINGSMENTIONAAPL-26DEC20',
        yesSubTitle: 'Siri',
        customStrike: { Word: 'Siri', company: '11111111-2222-3333-4444-555555555555' },
      }),
      'siri'
    );
    // (b) non-mention -> normalized yes_sub_title
    assert.equal(
      extractEe04TermKey({
        family: 'KXFEDDECISION',
        marketTicker: 'KXFEDDECISION-26DEC-C25',
        eventId: 'KXFEDDECISION-26DEC',
        yesSubTitle: '  Cut   25bps  ',
        customStrike: { Cut: '25' },
      }),
      'cut 25bps'
    );
    // (c) non-mention without yes_sub_title -> strike value
    assert.equal(
      extractEe04TermKey({
        family: 'KXCPI',
        marketTicker: 'KXCPI-26DEC-T0.3',
        eventId: 'KXCPI-26DEC',
        yesSubTitle: null,
        floorStrike: 0.3,
      }),
      '>=0.3'
    );
    // (d) none exists -> null (no term level)
    assert.equal(
      extractEe04TermKey({
        family: 'KXCPI',
        marketTicker: 'KXCPI-26DEC-NONE',
        eventId: 'KXCPI-26DEC',
        yesSubTitle: null,
      }),
      null
    );

    const { db } = initializeEventEdgeLedger(':memory:');
    try {
      const r1 = appendHistoricalFamilyOutcome(db, {
        family: 'KXEARNINGSMENTIONAAPL',
        termKey: 'siri',
        marketTicker: 'KXEARNINGSMENTIONAAPL-26JAN-SIRI',
        eventId: 'KXEARNINGSMENTIONAAPL-26JAN',
        outcomeYes: 1,
        closeTime: '2026-01-30T22:00:00.000Z',
        source: 'kalshi_public_settled_api',
        ingestedAt: '2026-02-01T00:00:00.000Z',
      });
      assert.equal(r1.action, 'INSERTED');

      // Direct UPDATE/DELETE forbidden by append-only triggers
      assert.throws(() => {
        db.prepare(`UPDATE historical_family_outcomes SET outcome_yes = 0`).run();
      });
      assert.throws(() => {
        db.prepare(`DELETE FROM historical_family_outcomes`).run();
      });

      // Correction arrives later as a superseding row
      const r2 = appendHistoricalFamilyOutcome(db, {
        family: 'KXEARNINGSMENTIONAAPL',
        termKey: 'siri',
        marketTicker: 'KXEARNINGSMENTIONAAPL-26JAN-SIRI',
        eventId: 'KXEARNINGSMENTIONAAPL-26JAN',
        outcomeYes: 0,
        closeTime: '2026-01-30T22:00:00.000Z',
        source: 'kalshi_public_settled_api_correction',
        ingestedAt: '2026-03-01T00:00:00.000Z',
      });
      assert.equal(r2.action, 'SUPERSEDED');
      assert.equal(r2.record.supersedesRowId, r1.record.outcomeRowId);

      // Point-in-time query BEFORE correction resolves to row v1 (outcome_yes = 1)
      const pitBefore = resolvePointInTimeHistoricalOutcomes(db, {
        family: 'KXEARNINGSMENTIONAAPL',
        forecastTimestamp: '2026-02-15T00:00:00.000Z',
        excludeEventId: 'KXEARNINGSMENTIONAAPL-26APR',
      });
      assert.equal(pitBefore.familyTotal, 1);
      assert.equal(pitBefore.familyYes, 1);
      assert.deepEqual(pitBefore.outcomeRowIds, [r1.record.outcomeRowId]);

      // Point-in-time query AFTER correction resolves to row v2 (outcome_yes = 0)
      const pitAfter = resolvePointInTimeHistoricalOutcomes(db, {
        family: 'KXEARNINGSMENTIONAAPL',
        forecastTimestamp: '2026-03-15T00:00:00.000Z',
        excludeEventId: 'KXEARNINGSMENTIONAAPL-26APR',
      });
      assert.equal(pitAfter.familyTotal, 1);
      assert.equal(pitAfter.familyYes, 0);
      assert.deepEqual(pitAfter.outcomeRowIds, [r2.record.outcomeRowId]);

      // Ingest from settled Kalshi payloads skips non-binary VOID and inserts binary YES/NO
      const ingestRes = await ingestHistoricalFamilyOutcomes(db, {
        settledMarkets: [
          makeClearKalshiMarket({
            ticker: 'KXEARNINGSMENTIONAAPL-26FEB-AI',
            event_ticker: 'KXEARNINGSMENTIONAAPL-26FEB',
            yes_sub_title: 'AI',
            custom_strike: { Word: 'AI' },
            status: 'settled',
            result: 'yes',
            close_time: '2026-02-20T22:00:00.000Z',
          }),
          makeClearKalshiMarket({
            ticker: 'KXEARNINGSMENTIONAAPL-26FEB-VOID',
            event_ticker: 'KXEARNINGSMENTIONAAPL-26FEB',
            yes_sub_title: 'VoidTerm',
            status: 'settled',
            result: 'void',
            close_time: '2026-02-20T22:00:00.000Z',
          }),
        ],
        ingestedAt: '2026-02-21T00:00:00.000Z',
      });
      assert.equal(ingestRes.insertedCount, 1);
      assert.equal(ingestRes.skippedNonBinaryCount, 1);
    } finally {
      db.close();
    }
  });

  it('3. Base-rate estimator enforces own-event exclusion, strictly-before close_time, n=7/n=19 abstention thresholds, and exact Laplace values', () => {
    const { db } = initializeEventEdgeLedger(':memory:');
    try {
      const config = createFourthExperimentConfig({ env: {} });
      const family = 'KXEARNINGSMENTIONAAPL';
      const targetEvent = 'KXEARNINGSMENTIONAAPL-26DEC20';
      const forecastTs = '2026-12-09T12:00:00.000Z';

      const ctx: Ee04MarketSnapshotContext = {
        marketId: `${targetEvent}-SIRI`,
        eventId: targetEvent,
        family,
        seriesTicker: family,
        termKey: 'siri',
        closeTimeUtc: '2026-12-20T22:00:00.000Z',
        expirationTimeUtc: '2026-12-21T22:00:00.000Z',
        ruleVersionId: null,
        dataSnapshotId: 'snap_test_01',
        frozenEventMarketTickers: [`${targetEvent}-SIRI`],
      };

      // Seed 7 historical outcomes for term 'siri' + 5 outcomes in the target market's OWN event (even with earlier close_time!)
      // + 2 outcomes with close_time >= forecastTs (at/after forecast time).
      seedHistoricalRows(db, {
        family,
        termKey: 'siri',
        count: 7,
        yesCount: 5,
        eventPrefix: 'KXEARNINGSMENTIONAAPL-PAST',
        tickerPrefix: 'KXEARNINGSMENTIONAAPL-PAST-SIRI',
      });
      for (let i = 0; i < 5; i += 1) {
        appendHistoricalFamilyOutcome(db, {
          family,
          termKey: 'siri',
          marketTicker: `${targetEvent}-SIBLING-${i}`,
          eventId: targetEvent, // OWN EVENT -> MUST BE EXCLUDED regardless of close_time!
          outcomeYes: 1,
          closeTime: '2026-10-01T00:00:00.000Z',
          source: 'test_own_event',
          ingestedAt: '2026-11-01T00:00:00.000Z',
        });
      }
      // Close time exactly equal to forecastTimestamp -> MUST BE EXCLUDED (strictly before)
      appendHistoricalFamilyOutcome(db, {
        family,
        termKey: 'siri',
        marketTicker: 'KXEARNINGSMENTIONAAPL-EQ-SIRI',
        eventId: 'KXEARNINGSMENTIONAAPL-EQ',
        outcomeYes: 1,
        closeTime: forecastTs,
        source: 'test_equal_close',
        ingestedAt: '2026-11-01T00:00:00.000Z',
      });

      // With n_term=7 (<8) and n_family=7 (<20) -> MUST ABSTAIN with MISSING_REFERENCE_CLASS
      const hist7 = resolvePointInTimeHistoricalOutcomes(db, {
        family,
        forecastTimestamp: forecastTs,
        excludeEventId: targetEvent,
      });
      assert.equal(hist7.familyTotal, 7, 'own-event and close_time>=forecastTs rows must be excluded');
      const baseAt7 = evaluateEe04BaseRate({
        context: ctx,
        historical: hist7,
        config,
        forecastTimestamp: forecastTs,
      });
      assert.equal(baseAt7.record.status, 'ABSTAINED');
      assert.equal(baseAt7.record.probability, null);
      assert.equal(baseAt7.record.abstentionReasons[0]?.code, 'MISSING_REFERENCE_CLASS');

      // Add 12 other-term rows so n_term=7 (<8) and n_family=19 (<20) -> STILL MUST ABSTAIN!
      seedHistoricalRows(db, {
        family,
        termKey: 'other_word',
        count: 12,
        yesCount: 6,
        eventPrefix: 'KXEARNINGSMENTIONAAPL-FAM',
        tickerPrefix: 'KXEARNINGSMENTIONAAPL-FAM-OTHER',
      });
      const hist19 = resolvePointInTimeHistoricalOutcomes(db, {
        family,
        forecastTimestamp: forecastTs,
        excludeEventId: targetEvent,
      });
      assert.equal(hist19.familyTotal, 19);
      const baseAt19 = evaluateEe04BaseRate({
        context: ctx,
        historical: hist19,
        config,
        forecastTimestamp: forecastTs,
      });
      assert.equal(baseAt19.record.status, 'ABSTAINED');
      assert.equal(baseAt19.record.probability, null);
      assert.equal(baseAt19.record.abstentionReasons[0]?.code, 'MISSING_REFERENCE_CLASS');

      // Add 1 more other-term row -> n_term=7 (<8), n_family=20 (k=5+6+1=12) -> family Laplace (12+1)/(20+2) = 13/22
      appendHistoricalFamilyOutcome(db, {
        family,
        termKey: 'other_word',
        marketTicker: 'KXEARNINGSMENTIONAAPL-FAM-OTHER-020',
        eventId: 'KXEARNINGSMENTIONAAPL-FAM-020',
        outcomeYes: 1,
        closeTime: '2026-10-25T12:00:00.000Z',
        source: 'test_seed',
        ingestedAt: '2026-11-15T00:00:00.000Z',
      });
      const hist20 = resolvePointInTimeHistoricalOutcomes(db, {
        family,
        forecastTimestamp: forecastTs,
        excludeEventId: targetEvent,
      });
      assert.equal(hist20.familyTotal, 20);
      const baseAt20 = evaluateEe04BaseRate({
        context: ctx,
        historical: hist20,
        config,
        forecastTimestamp: forecastTs,
      });
      assert.equal(baseAt20.levelUsed, 'FAMILY');
      assert.equal(baseAt20.record.status, 'FORECAST');
      assert.equal(baseAt20.record.probability, (12 + 1) / (20 + 2));

      // Add 1 more 'siri' row -> n_term=8 (k=5+1=6) -> family+term Laplace (6+1)/(8+2) = 0.7
      appendHistoricalFamilyOutcome(db, {
        family,
        termKey: 'siri',
        marketTicker: 'KXEARNINGSMENTIONAAPL-PAST-SIRI-008',
        eventId: 'KXEARNINGSMENTIONAAPL-PAST-008',
        outcomeYes: 1,
        closeTime: '2026-10-26T12:00:00.000Z',
        source: 'test_seed',
        ingestedAt: '2026-11-15T00:00:00.000Z',
      });
      const histTerm8 = resolvePointInTimeHistoricalOutcomes(db, {
        family,
        forecastTimestamp: forecastTs,
        excludeEventId: targetEvent,
      });
      const baseAtTerm8 = evaluateEe04BaseRate({
        context: ctx,
        historical: histTerm8,
        config,
        forecastTimestamp: forecastTs,
      });
      assert.equal(baseAtTerm8.levelUsed, 'FAMILY_TERM');
      assert.equal(baseAtTerm8.record.status, 'FORECAST');
      assert.equal(baseAtTerm8.record.probability, (6 + 1) / (8 + 2));
    } finally {
      db.close();
    }
  });

  it('4. Quant stage enforces frozen §11 logistic constants, attainable [0.168, 0.900] range under [0.08, 0.92] guard, and strict 50/50 ensemble with SINGLE_STAGE_NO_ENSEMBLE / BOTH_STAGES_ABSTAINED', () => {
    // Assert frozen §11 constants exactly
    assert.equal(EE04_FROZEN_SPEC.quantIntercept, -1.0);
    assert.equal(EE04_FROZEN_SPEC.quantWeights.z1TermYesFreq, 1.6);
    assert.equal(EE04_FROZEN_SPEC.quantWeights.z2FamilyYesRate, 0.8);
    assert.equal(EE04_FROZEN_SPEC.quantWeights.z3StrikeRank, -0.6);
    assert.equal(EE04_FROZEN_SPEC.quantWeights.z4DaysToCloseScaled, 0.5);
    assert.equal(EE04_FROZEN_SPEC.quantWeights.z5SeriesRecurrence, 0.3);
    assert.equal(EE04_FROZEN_SPEC.quantDaysToCloseCapDays, 45);
    assert.equal(EE04_FROZEN_SPEC.quantSeriesRecurrenceCap, 10);
    assert.equal(EE04_FROZEN_SPEC.quantTermMinSampleSize, 4);
    assert.equal(EE04_FROZEN_SPEC.quantProbabilityMin, 0.08);
    assert.equal(EE04_FROZEN_SPEC.quantProbabilityMax, 0.92);

    const { db } = initializeEventEdgeLedger(':memory:');
    try {
      const config = createFourthExperimentConfig({ env: {} });
      const family = 'KXEARNINGSMENTIONAAPL';
      const forecastTs = '2026-12-01T00:00:00.000Z';

      // Seed 20 family outcomes across 20 distinct events (seriesOccurrences=20 -> z5 = min(20,10)/10 = 1.0):
      // 10 for term 'alpha' (all YES -> z1=1.0), 10 for term 'beta' (all NO -> z1=0.0) -> z2 = 10/20 = 0.5
      seedHistoricalRows(db, {
        family,
        termKey: 'alpha',
        count: 10,
        yesCount: 10,
        eventPrefix: 'KXEARNINGSMENTIONAAPL-A',
        tickerPrefix: 'KXEARNINGSMENTIONAAPL-A',
      });
      seedHistoricalRows(db, {
        family,
        termKey: 'beta',
        count: 10,
        yesCount: 0,
        eventPrefix: 'KXEARNINGSMENTIONAAPL-B',
        tickerPrefix: 'KXEARNINGSMENTIONAAPL-B',
      });

      const hist = resolvePointInTimeHistoricalOutcomes(db, {
        family,
        forecastTimestamp: forecastTs,
        excludeEventId: 'KXEARNINGSMENTIONAAPL-26DEC',
      });

      // (a) Single-stage abstention: missing z1 -> p_quant ABSTAINS (MISSING_FEATURE), p_base succeeds (family n=20),
      //     p_ensemble MUST abstain with SINGLE_STAGE_NO_ENSEMBLE (zero passthrough)
      const missingTermCtx: Ee04MarketSnapshotContext = {
        marketId: 'KXEARNINGSMENTIONAAPL-26DEC-UNSEEN',
        eventId: 'KXEARNINGSMENTIONAAPL-26DEC',
        family,
        seriesTicker: family,
        termKey: 'unseen_term',
        closeTimeUtc: '2026-12-11T00:00:00.000Z',
        expirationTimeUtc: '2026-12-12T00:00:00.000Z',
        ruleVersionId: null,
        dataSnapshotId: 'snap_missing_z1',
        frozenEventMarketTickers: ['KXEARNINGSMENTIONAAPL-26DEC-UNSEEN'],
      };
      const missingBundle = evaluateEe04MarketStages({
        context: missingTermCtx,
        historical: hist,
        config,
        forecastTimestamp: forecastTs,
      });
      assert.equal(missingBundle.pBase.record.status, 'FORECAST', 'p_base succeeds via family n=20');
      assert.equal(missingBundle.pQuant.record.status, 'ABSTAINED');
      assert.equal(missingBundle.pQuant.record.probability, null);
      assert.equal(missingBundle.pQuant.record.abstentionReasons[0]?.code, 'MISSING_FEATURE');
      assert.equal(missingBundle.pEnsemble.record.status, 'ABSTAINED', 'NO single-stage passthrough allowed');
      assert.equal(missingBundle.pEnsemble.record.probability, null);
      assert.equal(missingBundle.pEnsemble.record.ensembleMetadata?.singleStageFallback, false);
      assert.equal(
        missingBundle.pEnsemble.record.abstentionReasons[0]?.code,
        'SINGLE_STAGE_NO_ENSEMBLE'
      );

      // (a2) Both-stages abstention: empty history -> p_base ABSTAINS (MISSING_REFERENCE_CLASS),
      //      p_quant ABSTAINS (MISSING_FEATURE), p_ensemble MUST abstain with BOTH_STAGES_ABSTAINED
      const emptyHist = resolvePointInTimeHistoricalOutcomes(db, {
        family: 'KXEMPTYFAMILY',
        forecastTimestamp: forecastTs,
        excludeEventId: 'KXEMPTYFAMILY-26DEC',
      });
      const bothAbstainBundle = evaluateEe04MarketStages({
        context: {
          ...missingTermCtx,
          marketId: 'KXEMPTYFAMILY-26DEC-A',
          eventId: 'KXEMPTYFAMILY-26DEC',
          family: 'KXEMPTYFAMILY',
          seriesTicker: 'KXEMPTYFAMILY',
          frozenEventMarketTickers: ['KXEMPTYFAMILY-26DEC-A'],
        },
        historical: emptyHist,
        config,
        forecastTimestamp: forecastTs,
      });
      assert.equal(bothAbstainBundle.pBase.record.status, 'ABSTAINED');
      assert.equal(bothAbstainBundle.pBase.record.abstentionReasons[0]?.code, 'MISSING_REFERENCE_CLASS');
      assert.equal(bothAbstainBundle.pQuant.record.status, 'ABSTAINED');
      assert.equal(bothAbstainBundle.pQuant.record.abstentionReasons[0]?.code, 'MISSING_FEATURE');
      assert.equal(bothAbstainBundle.pEnsemble.record.status, 'ABSTAINED');
      assert.equal(bothAbstainBundle.pEnsemble.record.probability, null);
      assert.equal(
        bothAbstainBundle.pEnsemble.record.abstentionReasons[0]?.code,
        'BOTH_STAGES_ABSTAINED'
      );

      // (b) Exact §11 logistic math check:
      //     z1=1.0, z2=0.5, z3=0.5 (middle of 3 tickers), dtc=15d -> z4=min(15,45)/45 = 1/3,
      //     occ=20 -> z5=min(20,10)/10 = 1.0
      const tickers = [
        'KXEARNINGSMENTIONAAPL-26DEC-A',
        'KXEARNINGSMENTIONAAPL-26DEC-B',
        'KXEARNINGSMENTIONAAPL-26DEC-C',
      ];
      const midCtx: Ee04MarketSnapshotContext = {
        marketId: tickers[1],
        eventId: 'KXEARNINGSMENTIONAAPL-26DEC',
        family,
        seriesTicker: family,
        termKey: 'alpha',
        closeTimeUtc: '2026-12-16T00:00:00.000Z', // 15 days -> z4 = 15/45 = 1/3
        expirationTimeUtc: '2026-12-17T00:00:00.000Z',
        ruleVersionId: null,
        dataSnapshotId: 'snap_mid',
        frozenEventMarketTickers: tickers,
      };
      const midBundle = evaluateEe04MarketStages({
        context: midCtx,
        historical: hist,
        config,
        forecastTimestamp: forecastTs,
      });
      const expectedZ4 = Math.min(15, 45) / 45;
      const expectedZ5 = Math.min(20, 10) / 10;
      const expectedEta =
        -1.0 + 1.6 * 1.0 + 0.8 * 0.5 - 0.6 * 0.5 + 0.5 * expectedZ4 + 0.3 * expectedZ5;
      const expectedQuant = 1 / (1 + Math.exp(-expectedEta));
      assert.equal(midBundle.pQuant.features?.z4DaysToCloseScaled, expectedZ4);
      assert.equal(midBundle.pQuant.features?.z5SeriesRecurrence, expectedZ5);
      assert.equal(midBundle.pQuant.linearPredictor, expectedEta);
      assert.equal(midBundle.pQuant.record.probability, expectedQuant);
      assert.equal(midBundle.pBase.record.probability, (10 + 1) / (10 + 2));
      assert.equal(
        midBundle.pEnsemble.record.probability,
        0.5 * midBundle.pBase.record.probability! + 0.5 * midBundle.pQuant.record.probability!
      );

      // (c) Partial series recurrence (occ=5 -> z5 = 5/10 = 0.5) & attainable extrema [0.168, 0.900]
      //     (verifying the [0.08, 0.92] hard cap never binds under §11 constants)
      const extDb = initializeEventEdgeLedger(':memory:').db;
      try {
        // Max extreme: z1=1, z2=1, z3=0, dtc=90d capped at 45d -> z4=1, occ=10 -> z5=1
        // eta_max = -1.0 + 1.6 + 0.8 - 0 + 0.5 + 0.3 = 2.20 -> sigmoid(2.20) ≈ 0.90025 < 0.92
        seedHistoricalRows(extDb, {
          family: 'KXHIGH',
          termKey: 'high',
          count: 10,
          yesCount: 10,
          eventPrefix: 'KXHIGH-E',
          tickerPrefix: 'KXHIGH-T',
        });
        const highHist = resolvePointInTimeHistoricalOutcomes(extDb, {
          family: 'KXHIGH',
          forecastTimestamp: forecastTs,
          excludeEventId: 'KXHIGH-TARGET',
        });
        const highCtx: Ee04MarketSnapshotContext = {
          marketId: 'KXHIGH-TARGET-A',
          eventId: 'KXHIGH-TARGET',
          family: 'KXHIGH',
          seriesTicker: 'KXHIGH',
          termKey: 'high',
          closeTimeUtc: '2027-03-01T00:00:00.000Z', // 90 days -> capped at 45 -> z4 = 1.0
          expirationTimeUtc: '2027-03-02T00:00:00.000Z',
          ruleVersionId: null,
          dataSnapshotId: 'snap_high',
          frozenEventMarketTickers: ['KXHIGH-TARGET-A', 'KXHIGH-TARGET-B'],
        };
        const highQuant = evaluateEe04Quant({
          context: highCtx,
          historical: highHist,
          config,
          forecastTimestamp: forecastTs,
        });
        assert.equal(highQuant.features?.cappedDaysToClose, 45);
        assert.equal(highQuant.features?.z4DaysToCloseScaled, 1.0);
        assert.equal(highQuant.features?.z5SeriesRecurrence, 1.0);
        const expectedMaxEta = -1.0 + 1.6 * 1 + 0.8 * 1 - 0.6 * 0 + 0.5 * 1 + 0.3 * 1;
        const expectedMaxProb = 1 / (1 + Math.exp(-expectedMaxEta));
        assert.ok(Math.abs(highQuant.linearPredictor! - expectedMaxEta) < 1e-12);
        assert.ok(Math.abs(highQuant.record.probability! - expectedMaxProb) < 1e-12);
        assert.equal(highQuant.record.featureMetadata?.capped, false);
        assert.ok(highQuant.record.probability! > 0.90 && highQuant.record.probability! < 0.92);

        // Partial recurrence + min extreme check: 4 outcomes all in 4 distinct events -> occ=4 -> z5 = 0.4;
        // z1=0, z2=0, z3=1, dtc=0 -> z4=0
        seedHistoricalRows(extDb, {
          family: 'KXLOW',
          termKey: 'low',
          count: 4,
          yesCount: 0,
          eventPrefix: 'KXLOW-E',
          tickerPrefix: 'KXLOW-T',
        });
        const lowHist = resolvePointInTimeHistoricalOutcomes(extDb, {
          family: 'KXLOW',
          forecastTimestamp: forecastTs,
          excludeEventId: 'KXLOW-TARGET',
        });
        const lowCtx: Ee04MarketSnapshotContext = {
          marketId: 'KXLOW-TARGET-Z',
          eventId: 'KXLOW-TARGET',
          family: 'KXLOW',
          seriesTicker: 'KXLOW',
          termKey: 'low',
          closeTimeUtc: forecastTs,
          expirationTimeUtc: forecastTs,
          ruleVersionId: null,
          dataSnapshotId: 'snap_low',
          frozenEventMarketTickers: ['KXLOW-TARGET-A', 'KXLOW-TARGET-Z'],
        };
        const lowQuant = evaluateEe04Quant({
          context: lowCtx,
          historical: lowHist,
          config,
          forecastTimestamp: forecastTs,
        });
        assert.equal(lowQuant.features?.seriesOccurrences, 4);
        assert.equal(lowQuant.features?.z5SeriesRecurrence, 0.4);
        const expectedLowEta = -1.0 + 1.6 * 0 + 0.8 * 0 - 0.6 * 1 + 0.5 * 0 + 0.3 * 0.4;
        const expectedLowProb = 1 / (1 + Math.exp(-expectedLowEta));
        assert.ok(Math.abs(lowQuant.linearPredictor! - expectedLowEta) < 1e-12);
        assert.ok(Math.abs(lowQuant.record.probability! - expectedLowProb) < 1e-12);
        assert.equal(lowQuant.record.featureMetadata?.capped, false);
        assert.ok(lowQuant.record.probability! >= 0.168 && lowQuant.record.probability! <= 0.92);
      } finally {
        extDb.close();
      }
    } finally {
      db.close();
    }
  });

  it('4b. Quant z1 enforces n >= 4 family+term minimum (abstains MISSING_FEATURE at n=1,2,3; forecasts at n=4) independently of base-rate n>=8/n>=20', () => {
    const { db } = initializeEventEdgeLedger(':memory:');
    try {
      const config = createFourthExperimentConfig({ env: {} });
      const family = 'KXEARNINGSMENTIONAAPL';
      const forecastTs = '2026-12-01T00:00:00.000Z';

      // Seed 20 other-term family rows so p_base ALWAYS succeeds via family level (n>=20)
      seedHistoricalRows(db, {
        family,
        termKey: 'other_term',
        count: 20,
        yesCount: 10,
        eventPrefix: 'KXEARNINGSMENTIONAAPL-OTHER',
        tickerPrefix: 'KXEARNINGSMENTIONAAPL-OTHER',
      });

      const targetCtx: Ee04MarketSnapshotContext = {
        marketId: 'KXEARNINGSMENTIONAAPL-26DEC-NEWTERM',
        eventId: 'KXEARNINGSMENTIONAAPL-26DEC',
        family,
        seriesTicker: family,
        termKey: 'new_term',
        closeTimeUtc: '2026-12-16T00:00:00.000Z',
        expirationTimeUtc: '2026-12-17T00:00:00.000Z',
        ruleVersionId: null,
        dataSnapshotId: 'snap_z1_thresh',
        frozenEventMarketTickers: ['KXEARNINGSMENTIONAAPL-26DEC-NEWTERM'],
      };

      // At n = 1, 2, 3: p_quant MUST abstain with MISSING_FEATURE, while p_base succeeds (family n>=20)
      // and p_ensemble MUST abstain with SINGLE_STAGE_NO_ENSEMBLE.
      for (let n = 1; n <= 3; n += 1) {
        appendHistoricalFamilyOutcome(db, {
          family,
          termKey: 'new_term',
          marketTicker: `KXEARNINGSMENTIONAAPL-NT-${n}`,
          eventId: `KXEARNINGSMENTIONAAPL-NTEV-${n}`,
          outcomeYes: n % 2 === 1 ? 1 : 0,
          closeTime: `2026-11-0${n}T12:00:00.000Z`,
          source: 'test_seed',
          ingestedAt: '2026-11-20T00:00:00.000Z',
        });

        const hist = resolvePointInTimeHistoricalOutcomes(db, {
          family,
          forecastTimestamp: forecastTs,
          excludeEventId: targetCtx.eventId,
        });
        assert.equal(hist.byTermKey.get('new_term')?.n, n);

        const bundle = evaluateEe04MarketStages({
          context: targetCtx,
          historical: hist,
          config,
          forecastTimestamp: forecastTs,
        });
        assert.equal(bundle.pBase.record.status, 'FORECAST', `p_base should succeed at n_term=${n} via family n>=20`);
        assert.equal(bundle.pBase.levelUsed, 'FAMILY');
        assert.equal(bundle.pQuant.record.status, 'ABSTAINED', `p_quant MUST abstain at n_term=${n} (< 4)`);
        assert.equal(bundle.pQuant.record.probability, null);
        assert.equal(bundle.pQuant.record.abstentionReasons[0]?.code, 'MISSING_FEATURE');
        assert.equal(bundle.pEnsemble.record.status, 'ABSTAINED');
        assert.equal(
          bundle.pEnsemble.record.abstentionReasons[0]?.code,
          'SINGLE_STAGE_NO_ENSEMBLE'
        );
      }

      // Add 4th outcome for 'new_term' (k=3 out of n=4 -> z1 = 0.75) -> p_quant now FORECASTS
      // while p_base still uses FAMILY level (since 4 < 8) and p_ensemble produces 50/50 FORECAST.
      appendHistoricalFamilyOutcome(db, {
        family,
        termKey: 'new_term',
        marketTicker: 'KXEARNINGSMENTIONAAPL-NT-4',
        eventId: 'KXEARNINGSMENTIONAAPL-NTEV-4',
        outcomeYes: 1,
        closeTime: '2026-11-04T12:00:00.000Z',
        source: 'test_seed',
        ingestedAt: '2026-11-20T00:00:00.000Z',
      });

      const hist4 = resolvePointInTimeHistoricalOutcomes(db, {
        family,
        forecastTimestamp: forecastTs,
        excludeEventId: targetCtx.eventId,
      });
      assert.equal(hist4.byTermKey.get('new_term')?.n, 4);
      const bundle4 = evaluateEe04MarketStages({
        context: targetCtx,
        historical: hist4,
        config,
        forecastTimestamp: forecastTs,
      });
      assert.equal(bundle4.pBase.levelUsed, 'FAMILY', 'p_base still requires n>=8 for family+term');
      assert.equal(bundle4.pQuant.record.status, 'FORECAST', 'p_quant forecasts at n_term=4');
      assert.equal(bundle4.pQuant.features?.z1TermYesFreq, 3 / 4);
      assert.equal(bundle4.pEnsemble.record.status, 'FORECAST');
      assert.equal(
        bundle4.pEnsemble.record.probability,
        0.5 * bundle4.pBase.record.probability! + 0.5 * bundle4.pQuant.record.probability!
      );
    } finally {
      db.close();
    }
  });

  it('4c. Quant z3 uses strike percentile rank/(count-1) (0=lowest, 1=highest, 0.5 singleton) for strike markets and lexicographic ticker percentile for non-strike markets', () => {
    // Convention documented & asserted:
    //   rank / (count - 1), where 0 = lowest, 1 = highest, and 0.5 when count === 1.
    //   - Strike markets (numeric strike extracted from frozen snapshot): numerical strike percentile within event's strike set.
    //   - Non-strike markets: ascending lexicographic ticker index percentile within event's frozen ticker set.
    const { db } = initializeEventEdgeLedger(':memory:');
    try {
      const config = createFourthExperimentConfig({ env: {} });
      const forecastTs = '2026-12-01T00:00:00.000Z';

      // Build 4 strike markets in one event whose lexicographic ticker order ('T10' < 'T2' < 'T20' < 'T5')
      // DIFFERS from their numerical strike order (2 < 5 < 10 < 20).
      const family = 'KXCPI';
      const eventTicker = 'KXCPI-26DEC';
      const strikeMarkets = [
        { ticker: 'KXCPI-26DEC-T10', strike: 10, expectedZ3: 2 / 3 },
        { ticker: 'KXCPI-26DEC-T2', strike: 2, expectedZ3: 0 },
        { ticker: 'KXCPI-26DEC-T20', strike: 20, expectedZ3: 1 },
        { ticker: 'KXCPI-26DEC-T5', strike: 5, expectedZ3: 1 / 3 },
      ];

      // Seed >=4 historical outcomes for each strike term_key (>=2, >=5, >=10, >=20)
      for (const sm of strikeMarkets) {
        seedHistoricalRows(db, {
          family,
          termKey: `>=${sm.strike}`,
          count: 5,
          yesCount: 3,
          eventPrefix: `KXCPI-HIST-${sm.strike}`,
          tickerPrefix: `KXCPI-HIST-${sm.strike}`,
        });
      }

      const hist = resolvePointInTimeHistoricalOutcomes(db, {
        family,
        forecastTimestamp: forecastTs,
        excludeEventId: eventTicker,
      });

      const snapshots = strikeMarkets.map((sm) =>
        normalizeKalshiMarketToSnapshot(
          makeClearKalshiMarket({
            ticker: sm.ticker,
            event_ticker: eventTicker,
            series_ticker: family,
            yes_sub_title: undefined,
            custom_strike: null,
            floor_strike: sm.strike,
            close_time: '2026-12-16T00:00:00.000Z',
          }),
          null,
          forecastTs,
          { discoverySource: 'TARGETED' }
        )
      );
      const allTickers = snapshots.map((s) => s.marketTicker);
      const allStrikes = strikeMarkets.map((sm) => sm.strike);

      for (let i = 0; i < strikeMarkets.length; i += 1) {
        const sm = strikeMarkets[i];
        const ctx = buildEe04SnapshotContext(snapshots[i], family, allTickers, null, allStrikes);
        assert.equal(ctx.strikeValue, sm.strike);
        const q = evaluateEe04Quant({
          context: ctx,
          historical: hist,
          config,
          forecastTimestamp: forecastTs,
        });
        assert.equal(q.record.status, 'FORECAST');
        assert.equal(q.features?.z3Method, 'STRIKE_PERCENTILE');
        assert.ok(
          Math.abs(q.features!.z3StrikeRank - sm.expectedZ3) < 1e-12,
          `strike ${sm.strike} expected z3=${sm.expectedZ3}, got ${q.features?.z3StrikeRank}`
        );
      }

      // Singleton strike market -> z3 = 0.5
      const singletonStrikeCtx = buildEe04SnapshotContext(
        snapshots[0],
        family,
        [snapshots[0].marketTicker],
        null,
        [strikeMarkets[0].strike]
      );
      const singletonStrikeQ = evaluateEe04Quant({
        context: singletonStrikeCtx,
        historical: hist,
        config,
        forecastTimestamp: forecastTs,
      });
      assert.equal(singletonStrikeQ.features?.z3Method, 'STRIKE_PERCENTILE');
      assert.equal(singletonStrikeQ.features?.z3StrikeRank, 0.5);

      // Singleton non-strike market -> z3 = 0.5 (TICKER_LEXICOGRAPHIC_PERCENTILE)
      const singletonNonStrikeCtx: Ee04MarketSnapshotContext = {
        marketId: 'KXCPI-26DEC-ONLY',
        eventId: eventTicker,
        family,
        seriesTicker: family,
        termKey: '>=10',
        closeTimeUtc: '2026-12-16T00:00:00.000Z',
        expirationTimeUtc: '2026-12-17T00:00:00.000Z',
        ruleVersionId: null,
        dataSnapshotId: 'snap_single_non_strike',
        frozenEventMarketTickers: ['KXCPI-26DEC-ONLY'],
        strikeValue: null,
      };
      const singletonNonStrikeQ = evaluateEe04Quant({
        context: singletonNonStrikeCtx,
        historical: hist,
        config,
        forecastTimestamp: forecastTs,
      });
      assert.equal(singletonNonStrikeQ.features?.z3Method, 'TICKER_LEXICOGRAPHIC_PERCENTILE');
      assert.equal(singletonNonStrikeQ.features?.z3StrikeRank, 0.5);
    } finally {
      db.close();
    }
  });

  it('5. Write-time persistence invariant rejects numeric p_ensemble when either stage is ABSTAINED or missing (both repository and SQLite trigger)', () => {
    const { db } = initializeEventEdgeLedger(':memory:');
    try {
      const config = createFourthExperimentConfig({ env: {} });
      registerFourthExperiment(db, { config, registeredAt: '2026-12-01T00:00:00.000Z' });

      const market = makeClearKalshiMarket({
        ticker: 'KXEARNINGSMENTIONAAPL-26DEC20-INV',
        event_ticker: 'KXEARNINGSMENTIONAAPL-26DEC20',
        yes_sub_title: 'UnseenTerm',
        custom_strike: { Word: 'UnseenTerm' },
      });
      const { snap, ruleVersionId } = approveContractInDb(db, market, '2026-12-09T12:00:00.000Z');

      // Seed 20 family rows (no UnseenTerm rows) -> p_base=FORECAST, p_quant=ABSTAINED
      seedHistoricalRows(db, {
        family: 'KXEARNINGSMENTIONAAPL',
        termKey: 'other',
        count: 20,
        yesCount: 10,
        eventPrefix: 'KXEARNINGSMENTIONAAPL-H',
        tickerPrefix: 'KXEARNINGSMENTIONAAPL-H',
      });
      const hist = resolvePointInTimeHistoricalOutcomes(db, {
        family: 'KXEARNINGSMENTIONAAPL',
        forecastTimestamp: '2026-12-09T12:00:00.000Z',
        excludeEventId: snap.eventTicker,
      });
      const ctx = buildEe04SnapshotContext(snap, 'KXEARNINGSMENTIONAAPL', [snap.marketTicker], ruleVersionId);
      const baseEval = evaluateEe04BaseRate({
        context: ctx,
        historical: hist,
        config,
        forecastTimestamp: '2026-12-09T12:00:00.000Z',
      });
      const quantEval = evaluateEe04Quant({
        context: ctx,
        historical: hist,
        config,
        forecastTimestamp: '2026-12-09T12:00:00.000Z',
      });
      assert.equal(baseEval.record.status, 'FORECAST');
      assert.equal(quantEval.record.status, 'ABSTAINED');

      saveForecast(db, baseEval.record);
      saveForecast(db, quantEval.record);

      // Construct an illegal numeric p_ensemble row referencing the ABSTAINED p_quant
      const illegalNumericEnsemble: ForecastRecord = {
        ...baseEval.record,
        forecastId: 'fc_illegal_numeric_ensemble_1',
        forecastStage: 'p_ensemble',
        status: 'FORECAST',
        probability: baseEval.record.probability,
        uncertaintyInterval: null,
        componentForecastIds: [baseEval.record.forecastId, quantEval.record.forecastId],
        ensembleMetadata: {
          method: 'WEIGHTED_LINEAR',
          configuredWeights: { p_base: 0.5, p_quant: 0.5 },
          effectiveWeights: { p_base: 1, p_quant: 0 },
          availableStages: ['p_base'],
          singleStageFallback: true,
          combinationNote: 'illegal passthrough attempt',
        },
      };

      // (a) Repository saveForecast MUST reject with ForecastInvariantViolationError
      assert.throws(
        () => saveForecast(db, illegalNumericEnsemble),
        ForecastInvariantViolationError
      );

      // (b) Even raw SQL INSERT bypassing saveForecast MUST be rejected by SQLite BEFORE INSERT trigger
      assert.throws(() => {
        db.prepare(
          `INSERT INTO probability_forecasts (
            forecast_id, experiment_id, market_id, event_id,
            event_family_id, event_family_derivation_version,
            forecast_stage, status, probability,
            uncertainty_lower, uncertainty_upper, uncertainty_method,
            extreme_probability_justified, extreme_probability_justification,
            abstention_reasons_json, model_version, config_hash, code_commit_hash,
            data_snapshot_id, base_rate_version, ensemble_version, rule_version_id,
            component_forecast_ids_json, ensemble_metadata_json, reference_class_json,
            feature_metadata_json, forecast_timestamp
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          'fc_illegal_raw_sql_1',
          FOURTH_EXPERIMENT_ID,
          snap.marketTicker,
          snap.eventTicker,
          'KXEARNINGSMENTIONAAPL',
          baseEval.record.eventFamilyDerivationVersion,
          'p_ensemble',
          'FORECAST',
          0.5,
          null,
          null,
          null,
          0,
          null,
          '[]',
          EE04_FROZEN_SPEC.ensembleVersion,
          baseEval.record.configHash,
          baseEval.record.codeCommitHash,
          snap.snapshotId,
          EE04_FROZEN_SPEC.baseRateVersion,
          EE04_FROZEN_SPEC.ensembleVersion,
          ruleVersionId,
          JSON.stringify([baseEval.record.forecastId, quantEval.record.forecastId]),
          null,
          null,
          null,
          '2026-12-09T12:00:00.000Z'
        );
      }, /EE-04 persistence invariant violation/i);
    } finally {
      db.close();
    }
  });

  it('6. One-attempt rule: market ABSTAINED in Cycle 1 is never re-evaluated in Cycle 2 even when new historical data arrives', async () => {
    const { db } = initializeEventEdgeLedger(':memory:');
    try {
      const config = createFourthExperimentConfig({ env: {} });
      registerFourthExperiment(db, { config, registeredAt: '2026-12-01T00:00:00.000Z' });

      const targetEvent: KalshiRawEvent = {
        event_ticker: 'KXEARNINGSMENTIONAAPL-26DEC20',
        series_ticker: 'KXEARNINGSMENTIONAAPL',
        category: 'Companies',
        markets: [
          makeClearKalshiMarket({
            ticker: 'KXEARNINGSMENTIONAAPL-26DEC20-SIRI',
            event_ticker: 'KXEARNINGSMENTIONAAPL-26DEC20',
            yes_sub_title: 'Siri',
            custom_strike: { Word: 'Siri' },
          }),
        ],
      };

      // Cycle 1: zero historical outcomes -> market ABSTAINS
      const c1 = await runEe04Cycle(db, {
        asOf: '2026-12-09T12:00:00.000Z',
        config,
        fixtures: {
          settledMarkets: [],
          series: [{ ticker: 'KXEARNINGSMENTIONAAPL' }],
          eventsBySeries: { KXEARNINGSMENTIONAAPL: [targetEvent] },
        },
      });
      assert.deepEqual(c1.stepOrder, EE04_CYCLE_STEPS);
      assert.equal(c1.forecasting.abstainedCount, 1);
      assert.equal(c1.forecasting.forecastedCount, 0);
      const countAfterC1 = getForecastsForExperiment(db, FOURTH_EXPERIMENT_ID).length;
      assert.equal(countAfterC1, 3); // p_base, p_quant, p_ensemble (all ABSTAINED)

      // Cycle 2: ingest 15 settled historical outcomes for 'siri' -> still MUST NOT re-evaluate the already-abstained market!
      const settledForC2: KalshiRawMarket[] = [];
      for (let i = 0; i < 15; i += 1) {
        settledForC2.push(
          makeClearKalshiMarket({
            ticker: `KXEARNINGSMENTIONAAPL-26OCT${String(i + 1).padStart(2, '0')}-SIRI`,
            event_ticker: `KXEARNINGSMENTIONAAPL-26OCT${String(i + 1).padStart(2, '0')}`,
            yes_sub_title: 'Siri',
            custom_strike: { Word: 'Siri' },
            status: 'settled',
            result: i % 2 === 0 ? 'yes' : 'no',
            close_time: `2026-10-${String(i + 1).padStart(2, '0')}T22:00:00.000Z`,
          })
        );
      }
      const c2 = await runEe04Cycle(db, {
        asOf: '2026-12-10T12:00:00.000Z',
        config,
        fixtures: {
          settledMarkets: settledForC2,
          series: [{ ticker: 'KXEARNINGSMENTIONAAPL' }],
          eventsBySeries: { KXEARNINGSMENTIONAAPL: [targetEvent] },
        },
      });
      assert.equal(c2.historicalIngest.insertedCount, 15);
      assert.equal(c2.forecasting.evaluatedCount, 0);
      assert.equal(c2.forecasting.skippedAlreadyAttemptedCount, 1);
      assert.equal(getForecastsForExperiment(db, FOURTH_EXPERIMENT_ID).length, countAfterC1);
    } finally {
      db.close();
    }
  });

  it('7. Anti-degeneracy circuit breaker trips ONLY when >=3 markets have identical p_quant & linearPredictor AND differing feature vectors, voids as DEGENERATE_CONSTANT + cascades, and records 2-cycle kill', async () => {
    const { db } = initializeEventEdgeLedger(':memory:');
    try {
      const config = createFourthExperimentConfig({ env: {} });
      registerFourthExperiment(db, { config, registeredAt: '2026-12-01T00:00:00.000Z' });

      // Seed sufficient historical outcomes so p_base succeeds on all markets
      seedHistoricalRows(db, {
        family: 'KXEARNINGSMENTIONAAPL',
        termKey: 'siri',
        count: 10,
        yesCount: 6,
        eventPrefix: 'KXEARNINGSMENTIONAAPL-HIST',
        tickerPrefix: 'KXEARNINGSMENTIONAAPL-HIST-SIRI',
      });

      const makeEventWithThreeMarkets = (eventTicker: string): KalshiRawEvent => ({
        event_ticker: eventTicker,
        series_ticker: 'KXEARNINGSMENTIONAAPL',
        category: 'Companies',
        markets: ['A', 'B', 'C'].map((suffix) =>
          makeClearKalshiMarket({
            ticker: `${eventTicker}-${suffix}`,
            event_ticker: eventTicker,
            yes_sub_title: 'Siri',
            custom_strike: { Word: 'Siri' },
          })
        ),
      });

      // Degenerate quant evaluator: preserves real differing feature vectors (z3 = 0, 0.5, 1)
      // while stamping identical IEEE-754 probability & linearPredictor -> MUST trip DEGENERATE_CONSTANT!
      const degenerateQuantOverride = (params: Parameters<typeof evaluateEe04Quant>[0]) => {
        const real = evaluateEe04Quant(params);
        const forcedEta = 0.8521964439290727;
        const forcedProb = 1 / (1 + Math.exp(-forcedEta));
        return Object.freeze({
          ...real,
          linearPredictor: forcedEta,
          rawLogisticProbability: forcedProb,
          record: Object.freeze({
            ...real.record,
            status: 'FORECAST' as const,
            probability: forcedProb,
            abstentionReasons: Object.freeze([]),
            featureMetadata: Object.freeze({
              ...(real.record.featureMetadata ?? {}),
              linearPredictor: forcedEta,
            }),
          }),
        });
      };

      const c1 = await runEe04Cycle(db, {
        asOf: '2026-12-09T12:00:00.000Z',
        config,
        fixtures: {
          settledMarkets: [],
          series: [{ ticker: 'KXEARNINGSMENTIONAAPL' }],
          eventsBySeries: {
            KXEARNINGSMENTIONAAPL: [makeEventWithThreeMarkets('KXEARNINGSMENTIONAAPL-26DEC20')],
          },
        },
        quantEvaluatorOverride: degenerateQuantOverride,
      });

      assert.equal(c1.forecasting.degeneracyGroupsTripped.length, 1);
      assert.equal(c1.forecasting.degeneracyVoidedMarketCount, 3);
      assert.equal(c1.forecasting.forecastedCount, 0);
      assert.equal(c1.forecasting.abstainedCount, 3);

      // Verify all 3 markets have appended superseding ABSTAINED rows with reason DEGENERATE_CONSTANT
      for (const suffix of ['A', 'B', 'C']) {
        const mId = `KXEARNINGSMENTIONAAPL-26DEC20-${suffix}`;
        const eff = getEffectiveForecastsForExperimentMarket(db, FOURTH_EXPERIMENT_ID, mId);
        assert.equal(eff.p_base?.status, 'FORECAST');
        assert.equal(eff.p_quant?.status, 'ABSTAINED');
        assert.equal(eff.p_quant?.probability, null);
        assert.ok(eff.p_quant?.supersedesForecastId);
        assert.equal(eff.p_quant?.abstentionReasons[0]?.code, 'DEGENERATE_CONSTANT');
        assert.equal(eff.p_ensemble?.status, 'ABSTAINED');
        assert.equal(eff.p_ensemble?.probability, null);
        assert.ok(eff.p_ensemble?.supersedesForecastId);
        assert.equal(eff.p_ensemble?.abstentionReasons[0]?.code, 'DEGENERATE_CONSTANT');
        const outcome = c1.marketOutcomes.find((o) => o.marketId === mId);
        assert.deepEqual(outcome?.reasonCodes, ['DEGENERATE_CONSTANT']);
      }

      // Identical outputs from IDENTICAL feature vectors are NOT degeneracy -> MUST NOT trip or void!
      const identicalInputsCandidates = c1.forecasting.degeneracyGroupsTripped[0].members.map(
        (m) => ({
          ...m,
          features: {
            z1TermYesFreq: 0.6,
            z2FamilyYesRate: 0.6,
            z3StrikeRank: 0.5,
            z4DaysToCloseScaled: 11 / 45,
            z5SeriesRecurrence: 1.0,
          },
          quantForecast: {
            ...m.quantForecast,
            featureMetadata: {
              ...(m.quantForecast.featureMetadata ?? {}),
              z1: 0.6,
              z2: 0.6,
              z3: 0.5,
              z4: 11 / 45,
              z5: 1.0,
            },
          },
        })
      );
      assert.equal(
        detectQuantDegeneracyGroups(identicalInputsCandidates).length,
        0,
        'identical outputs from identical feature vectors must NOT trip degeneracy breaker'
      );

      // Direct detector check: 2 differing-feature identical-output markets do NOT trip (< 3)
      assert.equal(
        detectQuantDegeneracyGroups(
          c1.forecasting.degeneracyGroupsTripped[0].members.slice(0, 2)
        ).length,
        0
      );

      // Trip a second separate cycle -> degeneracy kill condition (2 separate cycles) triggers
      const c2 = await runEe04Cycle(db, {
        asOf: '2026-12-10T12:00:00.000Z',
        config,
        fixtures: {
          settledMarkets: [],
          series: [{ ticker: 'KXEARNINGSMENTIONAAPL' }],
          eventsBySeries: {
            KXEARNINGSMENTIONAAPL: [makeEventWithThreeMarkets('KXEARNINGSMENTIONAAPL-26DEC21')],
          },
        },
        quantEvaluatorOverride: degenerateQuantOverride,
      });
      assert.equal(c2.forecasting.degeneracyGroupsTripped.length, 1);

      const evalReport = evaluateExperiment(db, FOURTH_EXPERIMENT_ID, {
        bootstrapIterations: 100,
      });
      assert.equal(evalReport.gate.degeneracyBreakerTripCycles, 2);
      assert.equal(evalReport.gate.degeneracyKillTriggered, true);
      assert.equal(evalReport.gate.verdict, 'FAIL');
    } finally {
      db.close();
    }
  });

  it('8. Single-flight cycle lock rejects concurrent cycles, settlement uniqueness & void-before-settlement & downstream correction flag work as specified', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ee04-lock-test-'));
    const dbPath = path.join(tmpDir, 'ledger.sqlite');
    const { db } = initializeEventEdgeLedger(dbPath);
    try {
      const config = createFourthExperimentConfig({ env: {}, ledgerDbPath: dbPath });
      registerFourthExperiment(db, { config, registeredAt: '2026-12-01T00:00:00.000Z' });

      // (a) Single-flight cycle lock prevents concurrent runEe04Cycle
      let concurrentRejected = false;
      await runEe04Cycle(db, {
        asOf: '2026-12-09T12:00:00.000Z',
        config,
        fixtures: { settledMarkets: [], series: [], eventsBySeries: {} },
        onLockAcquired: async () => {
          try {
            await runEe04Cycle(db, {
              asOf: '2026-12-09T12:00:01.000Z',
              config,
              fixtures: { settledMarkets: [], series: [], eventsBySeries: {} },
            });
          } catch (err) {
            if (err instanceof Ee04CycleLockError) {
              concurrentRejected = true;
            } else {
              throw err;
            }
          }
        },
      });
      assert.equal(concurrentRejected, true, 'concurrent cycle MUST be rejected by single-flight lock');

      // (b) Conditional ACTIVE -> SETTLEMENT_PENDING only from ACTIVE
      const mSettle = makeClearKalshiMarket({
        ticker: 'KXEARNINGSMENTIONAAPL-26DEC10-YES',
        event_ticker: 'KXEARNINGSMENTIONAAPL-26DEC10',
        close_time: '2026-12-10T22:00:00.000Z',
      });
      const mVoid = makeClearKalshiMarket({
        ticker: 'KXEARNINGSMENTIONAAPL-26DEC10-VOID',
        event_ticker: 'KXEARNINGSMENTIONAAPL-26DEC10',
        close_time: '2026-12-10T22:00:00.000Z',
      });

      approveContractInDb(db, mSettle, '2026-12-09T12:00:00.000Z');
      approveContractInDb(db, mVoid, '2026-12-09T12:00:00.000Z');

      // Calling conditionalTransitionActiveToSettlementPending while still APPROVED -> returns null (no-op)
      assert.equal(
        conditionalTransitionActiveToSettlementPending(db, {
          marketId: mSettle.ticker,
          reason: 'SHOULD_NOT_FIRE',
          actor: 'test',
          transitionedAt: '2026-12-10T23:00:00.000Z',
        }),
        null
      );
      assert.equal(getContractLifecycleState(db, mSettle.ticker), 'APPROVED');

      // Transition both APPROVED -> ACTIVE
      transitionContractLifecycle(db, {
        marketId: mSettle.ticker,
        toState: 'ACTIVE',
        reason: 'ACTIVE',
        actor: 'test',
        transitionedAt: '2026-12-09T12:05:00.000Z',
      });
      transitionContractLifecycle(db, {
        marketId: mVoid.ticker,
        toState: 'ACTIVE',
        reason: 'ACTIVE',
        actor: 'test',
        transitionedAt: '2026-12-09T12:05:00.000Z',
      });

      // (c) Settlement sweep: mSettle resolves YES (writes 1 settlement row), mVoid is VOIDED before settlement (ZERO settlement rows!)
      const sweep1 = await runEe04SettlementSweep(db, {
        experimentId: FOURTH_EXPERIMENT_ID,
        cycleId: 'cyc_sweep_1',
        asOf: '2026-12-11T00:00:00.000Z',
        marketByTicker: {
          [mSettle.ticker]: { ...mSettle, status: 'settled', result: 'yes', settlement_ts: '2026-12-10T23:00:00.000Z' },
          [mVoid.ticker]: { ...mVoid, status: 'voided', result: 'void', settlement_ts: '2026-12-10T23:00:00.000Z' },
        },
      });
      assert.deepEqual(sweep1.settledBinaryMarkets, [mSettle.ticker]);
      assert.deepEqual(sweep1.voidedBeforeSettlementMarkets, [mVoid.ticker]);
      assert.equal(getContractLifecycleState(db, mSettle.ticker), 'RESOLVED');
      assert.equal(getContractLifecycleState(db, mVoid.ticker), 'VOIDED');

      // Verify ZERO settlements row exists for VOIDED market
      const voidSettlementRow = db
        .prepare(`SELECT COUNT(*) AS cnt FROM settlements WHERE market_ticker = ?`)
        .get(mVoid.ticker) as { cnt: number };
      assert.equal(voidSettlementRow.cnt, 0, 'voided-before-settlement market MUST NEVER have a settlements row');

      // (d) Uniqueness constraint on settlements.contract_id rejects a second settlement row for the same contract
      assert.throws(() => {
        db.prepare(
          `INSERT INTO settlements (
            settlement_id, venue, event_ticker, market_ticker, contract_id,
            outcome, settlement_price_usd, settled_contracts, payout_usd,
            raw_settlement_json, settled_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          'set_duplicate_contract_id',
          'KALSHI',
          mSettle.event_ticker,
          mSettle.ticker,
          mSettle.ticker,
          'NO',
          0,
          0,
          0,
          '{}',
          '2026-12-11T01:00:00.000Z'
        );
      }, /UNIQUE constraint failed/i);

      // (e) Later Kalshi correction on already-written settlement does NOT edit settlements; flags SETTLEMENT_CORRECTED_DOWNSTREAM
      const sweep2 = await runEe04SettlementSweep(db, {
        experimentId: FOURTH_EXPERIMENT_ID,
        cycleId: 'cyc_sweep_2',
        asOf: '2026-12-12T00:00:00.000Z',
        marketByTicker: {
          [mSettle.ticker]: { ...mSettle, status: 'settled', result: 'no', settlement_ts: '2026-12-11T12:00:00.000Z' },
        },
      });
      assert.deepEqual(sweep2.downstreamCorrectionFlaggedMarkets, [mSettle.ticker]);

      // Original settlement row is strictly untouched ('YES')
      const origSettlement = db
        .prepare(`SELECT outcome FROM settlements WHERE contract_id = ?`)
        .get(mSettle.ticker) as { outcome: string };
      assert.equal(origSettlement.outcome, 'YES');

      const flagRow = db
        .prepare(
          `SELECT event_type, contract_id, details_json
           FROM ee04_cycle_events
           WHERE event_type = 'SETTLEMENT_CORRECTED_DOWNSTREAM' AND contract_id = ?`
        )
        .get(mSettle.ticker) as { event_type: string; contract_id: string; details_json: string };
      assert.ok(flagRow);
      const parsedFlag = JSON.parse(flagRow.details_json) as {
        originalOutcome: string;
        kalshiReportedOutcome: string;
      };
      assert.equal(parsedFlag.originalOutcome, 'YES');
      assert.equal(parsedFlag.kalshiReportedOutcome, 'NO');

      // (f) SETTLEMENT_STALE flag (frozen design §8.1): contract still SETTLEMENT_PENDING
      //     at or after 7 days (168h) past its close_time (`now >= close_time + 168h`) gets
      //     flagged SETTLEMENT_STALE in contract_lifecycle_history & ee04_cycle_events
      //     (flag only, no state change, idempotent). Anchored on close_time, NOT expiration_time.
      assert.equal(DEFAULT_SETTLEMENT_STALE_HOURS_AFTER_CLOSE, 168);
      assert.equal(DEFAULT_SETTLEMENT_STALE_MS_AFTER_CLOSE, 7 * 24 * 60 * 60 * 1000);
      const mStale = makeClearKalshiMarket({
        ticker: 'KXEARNINGSMENTIONAAPL-26DEC10-STALE',
        event_ticker: 'KXEARNINGSMENTIONAAPL-26DEC10',
        close_time: '2026-12-10T22:00:00.000Z',
        // Deliberately set expiration_time > 4 days after close_time so close_time + 7d
        // (2026-12-17T22:00:00Z) precedes expiration_time + 7d (2026-12-22T00:00:00Z).
        expiration_time: '2026-12-15T00:00:00.000Z',
      });
      approveContractInDb(db, mStale, '2026-12-09T12:00:00.000Z');
      transitionContractLifecycle(db, {
        marketId: mStale.ticker,
        toState: 'ACTIVE',
        reason: 'ACTIVE',
        actor: 'test',
        transitionedAt: '2026-12-09T12:05:00.000Z',
      });

      // Less than 7 days after close (close_time + 167h 59m 59s = 2026-12-17T21:59:59Z):
      // advances to SETTLEMENT_PENDING, NOT flagged stale.
      const sweepBeforeSevenDays = await runEe04SettlementSweep(db, {
        experimentId: FOURTH_EXPERIMENT_ID,
        cycleId: 'cyc_stale_1',
        asOf: '2026-12-17T21:59:59.000Z',
        marketByTicker: {
          [mStale.ticker]: { ...mStale, status: 'closed', result: '' },
        },
      });
      assert.equal(getContractLifecycleState(db, mStale.ticker), 'SETTLEMENT_PENDING');
      assert.deepEqual(sweepBeforeSevenDays.staleSettlementFlaggedMarkets, []);
      assert.equal(isContractFlaggedSettlementStale(db, mStale.ticker), false);

      // Exactly 7 days (168h) after close (asOf = close_time + 168h = 2026-12-17T22:00:00Z,
      // still well before expiration_time + 168h): flagged SETTLEMENT_STALE, state STILL SETTLEMENT_PENDING.
      const sweepAtSevenDays = await runEe04SettlementSweep(db, {
        experimentId: FOURTH_EXPERIMENT_ID,
        cycleId: 'cyc_stale_2',
        asOf: '2026-12-17T22:00:00.000Z',
        marketByTicker: {
          [mStale.ticker]: { ...mStale, status: 'closed', result: '' },
        },
      });
      assert.deepEqual(sweepAtSevenDays.staleSettlementFlaggedMarkets, [mStale.ticker]);
      assert.equal(
        getContractLifecycleState(db, mStale.ticker),
        'SETTLEMENT_PENDING',
        'SETTLEMENT_STALE is flag-only and must NOT change lifecycle state'
      );
      assert.equal(isContractFlaggedSettlementStale(db, mStale.ticker), true);

      const staleHistory = getContractLifecycleHistory(db, mStale.ticker);
      const staleEntry = staleHistory[staleHistory.length - 1];
      assert.equal(staleEntry.fromState, 'SETTLEMENT_PENDING');
      assert.equal(staleEntry.toState, 'SETTLEMENT_PENDING');
      assert.equal(staleEntry.reason, SETTLEMENT_STALE_REASON);

      const staleEventRows = db
        .prepare(
          `SELECT event_type, contract_id, details_json
           FROM ee04_cycle_events
           WHERE event_type = 'SETTLEMENT_STALE' AND contract_id = ?`
        )
        .all(mStale.ticker) as Array<{
        event_type: string;
        contract_id: string;
        details_json: string;
      }>;
      assert.equal(staleEventRows.length, 1);
      assert.equal(staleEventRows[0].event_type, 'SETTLEMENT_STALE');
      const staleDetails = JSON.parse(staleEventRows[0].details_json) as {
        anchorSource: string;
        closeTimeUtc: string;
        staleHoursAfterClose: number;
        staleThresholdUtc: string;
      };
      assert.equal(staleDetails.anchorSource, 'close_time_utc');
      assert.equal(staleDetails.closeTimeUtc, '2026-12-10T22:00:00.000Z');
      assert.equal(staleDetails.staleHoursAfterClose, 168);
      assert.equal(staleDetails.staleThresholdUtc, '2026-12-17T22:00:00.000Z');

      // Re-sweeping after 7 days (close_time + 170h) is idempotent: no duplicate history or cycle event rows.
      const historyCountBeforeRepeat = staleHistory.length;
      await runEe04SettlementSweep(db, {
        experimentId: FOURTH_EXPERIMENT_ID,
        cycleId: 'cyc_stale_3',
        asOf: '2026-12-18T00:00:00.000Z',
        marketByTicker: {
          [mStale.ticker]: { ...mStale, status: 'closed', result: '' },
        },
      });
      assert.equal(getContractLifecycleState(db, mStale.ticker), 'SETTLEMENT_PENDING');
      assert.equal(getContractLifecycleHistory(db, mStale.ticker).length, historyCountBeforeRepeat);
      const staleEventCountAfterRepeat = (
        db
          .prepare(
            `SELECT COUNT(*) AS cnt
             FROM ee04_cycle_events
             WHERE event_type = 'SETTLEMENT_STALE' AND contract_id = ?`
          )
          .get(mStale.ticker) as { cnt: number }
      ).cnt;
      assert.equal(staleEventCountAfterRepeat, 1);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('9. EE-04 evaluation scores with 10,000-resample event_id cluster bootstrap and excludes missing two-sided midpoint without counting as abstention', () => {
    const { db } = initializeEventEdgeLedger(':memory:');
    try {
      const config = createFourthExperimentConfig({ env: {} });
      registerFourthExperiment(db, { config, registeredAt: '2026-12-01T00:00:00.000Z' });

      seedHistoricalRows(db, {
        family: 'KXEARNINGSMENTIONAAPL',
        termKey: 'siri',
        count: 10,
        yesCount: 9,
        eventPrefix: 'KXEARNINGSMENTIONAAPL-H',
        tickerPrefix: 'KXEARNINGSMENTIONAAPL-H',
      });

      const forecastTs = '2026-12-09T12:00:00.000Z';

      // Create 4 settled events: 3 with two-sided quotes (bid=0.30, ask=0.50 -> mid=0.40) and 1 with one-sided quote (bid=null, ask=0.50)
      const events = [
        { eventId: 'KXEARNINGSMENTIONAAPL-26DEC11', bid: 30, ask: 50, outcome: 'YES' as const },
        { eventId: 'KXEARNINGSMENTIONAAPL-26DEC12', bid: 30, ask: 50, outcome: 'YES' as const },
        { eventId: 'KXEARNINGSMENTIONAAPL-26DEC13', bid: 30, ask: 50, outcome: 'YES' as const },
        { eventId: 'KXEARNINGSMENTIONAAPL-26DEC14', bid: null, ask: 50, outcome: 'YES' as const },
      ];

      for (const ev of events) {
        const market = makeClearKalshiMarket({
          ticker: `${ev.eventId}-SIRI`,
          event_ticker: ev.eventId,
          yes_sub_title: 'Siri',
          custom_strike: { Word: 'Siri' },
          yes_bid: ev.bid,
          yes_ask: ev.ask,
        });
        const { snap, ruleVersionId } = approveContractInDb(db, market, forecastTs);
        const hist = resolvePointInTimeHistoricalOutcomes(db, {
          family: 'KXEARNINGSMENTIONAAPL',
          forecastTimestamp: forecastTs,
          excludeEventId: ev.eventId,
        });
        const ctx = buildEe04SnapshotContext(snap, 'KXEARNINGSMENTIONAAPL', [snap.marketTicker], ruleVersionId);
        const bundle = evaluateEe04MarketStages({
          context: ctx,
          historical: hist,
          config,
          forecastTimestamp: forecastTs,
        });
        saveForecast(db, bundle.pBase.record);
        saveForecast(db, bundle.pQuant.record);
        saveForecast(db, bundle.pEnsemble.record);

        recordContractSettlement(db, {
          marketId: snap.marketTicker,
          eventTicker: ev.eventId,
          outcome: ev.outcome,
          settledAt: '2026-12-21T00:00:00.000Z',
          rawSettlementJson: '{}',
          ruleVersionId,
        });
      }

      const report = evaluateExperiment(db, FOURTH_EXPERIMENT_ID);
      assert.equal(report.clusterBootstrapBrierDiff.resampleUnit, 'event_id');
      assert.equal(report.clusterBootstrapBrierDiff.iterations, 10_000);
      assert.equal(report.clusterBootstrapBrierDiff.confidenceLevel, 0.95);
      assert.equal(report.clusterBootstrapBrierDiff.clusterCount, 3);
      assert.equal(report.pooledScoring.sampleCount, 3);
      // Market without two-sided quote is excluded separately and NOT counted as an abstention
      assert.equal(report.excludedMissingMarketReference.length, 1);
      assert.equal(
        report.excludedMissingMarketReference[0]?.marketId,
        'KXEARNINGSMENTIONAAPL-26DEC14-SIRI'
      );
      assert.equal(report.abstainedMarkets.length, 0);
      assert.equal(report.denominatorTotals.abstained, 0);
      // All 3 scored samples beat market midpoint (0.40) on YES outcomes -> negative Brier diff
      assert.ok(report.pooledScoring.brierDiff! < 0);
    } finally {
      db.close();
    }
  });
});
