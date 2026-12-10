import crypto from 'node:crypto';
import type { EventEdgeConfig } from '../config/index';
import {
  extractEe04TermKey,
  type PointInTimeHistoricalResolution,
} from '../historical/historicalOutcomes';
import {
  computeForecastConfigHash,
  resolveCodeCommitHash,
} from './priceBlindGuard';
import type {
  EnsembleCombinationMetadata,
  ForecastAbstentionReason,
  ForecastRecord,
  ReferenceClass,
  UncertaintyInterval,
} from './types';

/**
 * Frozen constants for experiment `EE-V1-BASERATE-04` ("EE-04"), design §11 / §5.2.
 * Every threshold, weight, and bound below is frozen by specification.
 */
export const EE04_FROZEN_SPEC = Object.freeze({
  experimentId: 'EE-V1-BASERATE-04' as const,
  runMode: 'OBSERVE' as const,
  baseRateVersion: 'ee04-laplace-pit-v1' as const,
  quantModelVersion: 'ee04-fixed-logistic-v1' as const,
  ensembleVersion: 'ee-ensemble-v1.1.0' as const,
  termMinSampleSize: 8 as const,
  familyMinSampleSize: 20 as const,
  laplaceAlpha: 1 as const,
  laplaceBeta: 1 as const,
  quantTermMinSampleSize: 4 as const,
  quantIntercept: -1.0 as const,
  quantWeights: Object.freeze({
    z1TermYesFreq: 1.6 as const,
    z2FamilyYesRate: 0.8 as const,
    z3StrikeRank: -0.6 as const,
    z4DaysToCloseScaled: 0.5 as const,
    z5SeriesRecurrence: 0.3 as const,
  }),
  quantDaysToCloseCapDays: 45 as const,
  quantSeriesRecurrenceCap: 10 as const,
  quantProbabilityMin: 0.08 as const,
  quantProbabilityMax: 0.92 as const,
  ensembleBaseWeight: 0.5 as const,
  ensembleQuantWeight: 0.5 as const,
  degeneracyMinMarketsPerEvent: 3 as const,
  degeneracyKillTripCycles: 2 as const,
  clusterBootstrapResamples: 10_000 as const,
  clusterBootstrapConfidenceLevel: 0.95 as const,
});

export interface Ee04MarketSnapshotContext {
  readonly marketId: string;
  readonly eventId: string;
  readonly family: string;
  readonly seriesTicker: string | null;
  readonly termKey: string | null;
  readonly closeTimeUtc: string | null;
  readonly expirationTimeUtc: string | null;
  readonly ruleVersionId: string | null;
  readonly dataSnapshotId: string;
  /** Ascending lexicographically sorted market tickers belonging to the same frozen event snapshot. */
  readonly frozenEventMarketTickers: readonly string[];
  /** Numeric strike value of this market extracted from the frozen snapshot (`null` / `undefined` for non-strike markets). */
  readonly strikeValue?: number | null;
  /** All finite numeric strike values belonging to strike markets in the same frozen event snapshot. */
  readonly frozenEventStrikeValues?: readonly number[];
}

export interface Ee04BaseRateEvaluation {
  readonly record: ForecastRecord;
  readonly levelUsed: 'FAMILY_TERM' | 'FAMILY' | 'NONE';
  readonly sampleCount: number;
  readonly positiveCount: number;
}

export type Ee04Z3Method = 'STRIKE_PERCENTILE' | 'TICKER_LEXICOGRAPHIC_PERCENTILE';

export interface Ee04QuantFeatures {
  readonly z1TermYesFreq: number;
  readonly z2FamilyYesRate: number;
  readonly z3StrikeRank: number;
  readonly z3Method: Ee04Z3Method;
  /** Scaled days-to-close in [0, 1]: `min(daysToClose, 45) / 45`. */
  readonly z4DaysToCloseScaled: number;
  /** Series recurrence fraction in [0, 1]: `min(seriesOccurrences, 10) / 10`. */
  readonly z5SeriesRecurrence: number;
  readonly rawDaysToClose: number;
  readonly cappedDaysToClose: number;
  readonly seriesOccurrences: number;
  readonly strikeValue: number | null;
  readonly strikeRankIndex: number;
  readonly eventMarketCount: number;
  readonly termSampleCount: number;
  readonly termPositiveCount: number;
  readonly familySampleCount: number;
  readonly familyPositiveCount: number;
}

export interface Ee04QuantEvaluation {
  readonly record: ForecastRecord;
  readonly linearPredictor: number | null;
  readonly rawLogisticProbability: number | null;
  readonly features: Ee04QuantFeatures | null;
}

export interface Ee04EnsembleEvaluation {
  readonly record: ForecastRecord;
}

export interface Ee04MarketStageBundle {
  readonly pBase: Ee04BaseRateEvaluation;
  readonly pQuant: Ee04QuantEvaluation;
  readonly pEnsemble: Ee04EnsembleEvaluation;
}

export interface QuantDegeneracyCandidate {
  readonly marketId: string;
  readonly eventId: string;
  readonly quantForecast: ForecastRecord;
  readonly ensembleForecast: ForecastRecord | null;
  readonly linearPredictor: number | null;
  readonly features?: Pick<
    Ee04QuantFeatures,
    | 'z1TermYesFreq'
    | 'z2FamilyYesRate'
    | 'z3StrikeRank'
    | 'z4DaysToCloseScaled'
    | 'z5SeriesRecurrence'
  > | null;
}

export interface QuantDegeneracyGroup {
  readonly eventId: string;
  readonly probability: number;
  readonly linearPredictor: number;
  readonly members: readonly QuantDegeneracyCandidate[];
}

function deterministicForecastId(parts: readonly (string | number | null | undefined)[]): string {
  const hash = crypto
    .createHash('sha256')
    .update(JSON.stringify(parts))
    .digest('hex')
    .slice(0, 24);
  return `fc_ee04_${hash}`;
}

function computeWilsonIntervalContainingP(
  p: number,
  kPlusOne: number,
  nPlusTwo: number
): UncertaintyInterval {
  const z = 1.959963984540054;
  const n = Math.max(1, nPlusTwo);
  const phat = Math.min(1, Math.max(0, kPlusOne / n));
  const denom = 1 + (z * z) / n;
  const center = (phat + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((phat * (1 - phat) + (z * z) / (4 * n)) / n)) / denom;
  const lower = Math.max(0, Math.min(p, center - half));
  const upper = Math.min(1, Math.max(p, center + half));
  return Object.freeze({
    lower,
    upper,
    method: 'wilson_95_laplace_posterior',
  });
}

function float64BitKey(value: number): string {
  const buf = Buffer.allocUnsafe(8);
  buf.writeDoubleBE(value, 0);
  return buf.toString('hex');
}

/**
 * Strictly price-blind subset of a frozen market snapshot consumed by `buildEe04SnapshotContext`.
 * Contains zero bid/ask/last-price/orderbook fields.
 */
export interface Ee04PriceBlindSnapshotLike {
  readonly snapshotId: string;
  readonly marketTicker: string;
  readonly eventTicker: string;
  readonly seriesTicker: string | null;
  readonly closeTimeUtc: string | null;
  readonly expirationTimeUtc: string | null;
  readonly rawPayloadJson: string;
}

function extractRawMarketAndEventFromSnapshot(snapshot: Ee04PriceBlindSnapshotLike): {
  market: Record<string, unknown> | null;
  event: Record<string, unknown> | null;
} {
  try {
    const parsed = JSON.parse(snapshot.rawPayloadJson) as {
      market?: Record<string, unknown> | null;
      event?: Record<string, unknown> | null;
    };
    return {
      market: parsed?.market && typeof parsed.market === 'object' ? parsed.market : null,
      event: parsed?.event && typeof parsed.event === 'object' ? parsed.event : null,
    };
  } catch {
    return { market: null, event: null };
  }
}

function parseFiniteStrikeNumber(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length > 0 && /^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return null;
}

/**
 * Extracts a numeric strike value from a strictly price-blind frozen market snapshot,
 * or returns `null` if the market is a non-strike market (e.g. mention or categorical).
 * Inspects `floor_strike`, `cap_strike`, `strike_value`, `strike`, and `functional_strike`.
 */
export function extractNumericStrikeFromSnapshot(
  snapshot: Ee04PriceBlindSnapshotLike
): number | null {
  const { market } = extractRawMarketAndEventFromSnapshot(snapshot);
  if (!market) return null;

  const floorStrike = parseFiniteStrikeNumber(market.floor_strike);
  const capStrike = parseFiniteStrikeNumber(market.cap_strike);
  if (floorStrike !== null && capStrike !== null) {
    return (floorStrike + capStrike) / 2;
  }
  if (floorStrike !== null) {
    return floorStrike;
  }
  if (capStrike !== null) {
    return capStrike;
  }

  for (const field of [market.strike_value, market.strike, market.functional_strike]) {
    const num = parseFiniteStrikeNumber(field);
    if (num !== null) {
      return num;
    }
  }
  return null;
}

/**
 * Derives the strictly price-blind EE-04 context for a single frozen market snapshot
 * plus the ascending lexicographic list of all tickers (and optional numeric strike set)
 * in the same frozen event snapshot.
 */
export function buildEe04SnapshotContext(
  snapshot: Ee04PriceBlindSnapshotLike,
  family: string,
  frozenEventMarketTickers: readonly string[],
  ruleVersionId: string | null,
  frozenEventStrikeValues?: readonly number[]
): Ee04MarketSnapshotContext {
  const { market } = extractRawMarketAndEventFromSnapshot(snapshot);
  const customStrike =
    market?.custom_strike && typeof market.custom_strike === 'object'
      ? (market.custom_strike as Record<string, unknown>)
      : null;

  const termKey = extractEe04TermKey({
    family,
    marketTicker: snapshot.marketTicker,
    eventId: snapshot.eventTicker,
    yesSubTitle: typeof market?.yes_sub_title === 'string' ? market.yes_sub_title : null,
    customStrike,
    floorStrike: typeof market?.floor_strike === 'number' ? market.floor_strike : null,
    capStrike: typeof market?.cap_strike === 'number' ? market.cap_strike : null,
    strikeValue:
      typeof market?.strike_value === 'string' || typeof market?.strike_value === 'number'
        ? market.strike_value
        : null,
    functionalStrike:
      typeof market?.functional_strike === 'string' ? market.functional_strike : null,
    strike:
      typeof market?.strike === 'string' || typeof market?.strike === 'number'
        ? market.strike
        : null,
  });

  const sortedEventTickers = Array.from(
    new Set(frozenEventMarketTickers.map((t) => t.trim()).filter((t) => t.length > 0))
  ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const strikeValue = extractNumericStrikeFromSnapshot(snapshot);
  const normalizedEventStrikes =
    Array.isArray(frozenEventStrikeValues) && frozenEventStrikeValues.length > 0
      ? Object.freeze(
          frozenEventStrikeValues
            .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
            .sort((a, b) => a - b)
        )
      : strikeValue !== null
        ? Object.freeze([strikeValue])
        : undefined;

  return Object.freeze({
    marketId: snapshot.marketTicker,
    eventId: snapshot.eventTicker,
    family,
    seriesTicker: snapshot.seriesTicker,
    termKey,
    closeTimeUtc: snapshot.closeTimeUtc,
    expirationTimeUtc: snapshot.expirationTimeUtc,
    ruleVersionId,
    dataSnapshotId: snapshot.snapshotId,
    frozenEventMarketTickers: Object.freeze(sortedEventTickers),
    strikeValue,
    ...(normalizedEventStrikes !== undefined
      ? { frozenEventStrikeValues: normalizedEventStrikes }
      : {}),
  });
}

/**
 * EE-04 Base-rate stage (`p_base`):
 * - Uses strictly point-in-time historical outcomes (`close_time < forecastTimestamp`,
 *   `ingested_at <= forecastTimestamp`, and ALWAYS excluding the forecast market's own `event_id`).
 * - Family+term level first: requires `n >= 8`, estimate = `(k + 1) / (n + 2)`.
 * - Else family level: requires `n >= 20`, estimate = `(k + 1) / (n + 2)`.
 * - Else ABSTAINED with reason `MISSING_REFERENCE_CLASS` and `probability = null`.
 */
export function evaluateEe04BaseRate(params: {
  readonly experimentId?: string;
  readonly context: Ee04MarketSnapshotContext;
  readonly historical: PointInTimeHistoricalResolution;
  readonly config: EventEdgeConfig;
  readonly forecastTimestamp: string;
  readonly codeCommitHash?: string;
}): Ee04BaseRateEvaluation {
  const experimentId = params.experimentId?.trim() || EE04_FROZEN_SPEC.experimentId;
  const configHash = computeForecastConfigHash(params.config.forecasting);
  const codeCommitHash = resolveCodeCommitHash(params.codeCommitHash);
  const { context, historical, forecastTimestamp } = params;

  const termBucket = context.termKey !== null ? historical.byTermKey.get(context.termKey) : undefined;
  const nTerm = termBucket?.n ?? 0;
  const kTerm = termBucket?.k ?? 0;
  const nFamily = historical.familyTotal;
  const kFamily = historical.familyYes;

  let levelUsed: 'FAMILY_TERM' | 'FAMILY' | 'NONE' = 'NONE';
  let n = 0;
  let k = 0;
  let provenanceRowIds: readonly string[] = [];

  if (context.termKey !== null && nTerm >= EE04_FROZEN_SPEC.termMinSampleSize) {
    levelUsed = 'FAMILY_TERM';
    n = nTerm;
    k = kTerm;
    provenanceRowIds = termBucket!.rowIds;
  } else if (nFamily >= EE04_FROZEN_SPEC.familyMinSampleSize) {
    levelUsed = 'FAMILY';
    n = nFamily;
    k = kFamily;
    provenanceRowIds = historical.outcomeRowIds;
  }

  const forecastId = deterministicForecastId([
    experimentId,
    context.marketId,
    'p_base',
    forecastTimestamp,
    context.dataSnapshotId,
    historical.provenanceDigest,
  ]);

  if (levelUsed === 'NONE') {
    const reasons: ForecastAbstentionReason[] = [
      Object.freeze({
        code: 'MISSING_REFERENCE_CLASS' as const,
        detail:
          `Insufficient point-in-time historical outcomes (excluding own event ${context.eventId}): ` +
          `family+term (${context.family}/${context.termKey ?? 'NULL'}) n=${nTerm} < ${EE04_FROZEN_SPEC.termMinSampleSize}, ` +
          `family (${context.family}) n=${nFamily} < ${EE04_FROZEN_SPEC.familyMinSampleSize}.`,
      }),
    ];

    const record: ForecastRecord = Object.freeze({
      forecastId,
      experimentId,
      marketId: context.marketId,
      eventId: context.eventId,
      eventFamilyId: context.family,
      eventFamilyDerivationVersion: params.config.forecasting.eventFamilyDerivationVersion,
      forecastStage: 'p_base' as const,
      status: 'ABSTAINED' as const,
      probability: null,
      uncertaintyInterval: null,
      extremeProbabilityJustified: false,
      extremeProbabilityJustification: null,
      abstentionReasons: Object.freeze(reasons),
      modelVersion: EE04_FROZEN_SPEC.baseRateVersion,
      configHash,
      codeCommitHash,
      dataSnapshotId: context.dataSnapshotId,
      baseRateVersion: EE04_FROZEN_SPEC.baseRateVersion,
      ensembleVersion: EE04_FROZEN_SPEC.ensembleVersion,
      ruleVersionId: context.ruleVersionId,
      componentForecastIds: Object.freeze([]),
      ensembleMetadata: null,
      referenceClass: null,
      featureMetadata: Object.freeze({
        levelUsed: 'NONE',
        termKey: context.termKey,
        termSampleCount: nTerm,
        familySampleCount: nFamily,
        excludedEventId: context.eventId,
        historicalProvenanceDigest: historical.provenanceDigest,
        historicalRowCount: historical.outcomeRowIds.length,
      }),
      forecastTimestamp,
      supersedesForecastId: null,
    });

    return Object.freeze({ record, levelUsed: 'NONE', sampleCount: 0, positiveCount: 0 });
  }

  const probability = (k + EE04_FROZEN_SPEC.laplaceAlpha) / (n + EE04_FROZEN_SPEC.laplaceAlpha + EE04_FROZEN_SPEC.laplaceBeta);
  const uncertaintyInterval = computeWilsonIntervalContainingP(probability, k + 1, n + 2);

  const referenceClass: ReferenceClass = Object.freeze({
    definition:
      levelUsed === 'FAMILY_TERM'
        ? `EE-04 point-in-time historical_family_outcomes for family=${context.family}, term_key=${context.termKey}`
        : `EE-04 point-in-time historical_family_outcomes for family=${context.family}`,
    inclusionCriteria: `close_time < ${forecastTimestamp} AND ingested_at <= ${forecastTimestamp} AND event_id != ${context.eventId}`,
    sampleCount: n,
    positiveCount: k,
    timeWindow: `< ${forecastTimestamp}`,
    source: 'historical_family_outcomes',
  });

  const record: ForecastRecord = Object.freeze({
    forecastId,
    experimentId,
    marketId: context.marketId,
    eventId: context.eventId,
    eventFamilyId: context.family,
    eventFamilyDerivationVersion: params.config.forecasting.eventFamilyDerivationVersion,
    forecastStage: 'p_base' as const,
    status: 'FORECAST' as const,
    probability,
    uncertaintyInterval,
    extremeProbabilityJustified: false,
    extremeProbabilityJustification: null,
    abstentionReasons: Object.freeze([]),
    modelVersion: EE04_FROZEN_SPEC.baseRateVersion,
    configHash,
    codeCommitHash,
    dataSnapshotId: context.dataSnapshotId,
    baseRateVersion: EE04_FROZEN_SPEC.baseRateVersion,
    ensembleVersion: EE04_FROZEN_SPEC.ensembleVersion,
    ruleVersionId: context.ruleVersionId,
    componentForecastIds: Object.freeze([]),
    ensembleMetadata: null,
    referenceClass,
    featureMetadata: Object.freeze({
      levelUsed,
      termKey: context.termKey,
      sampleCount: n,
      positiveCount: k,
      termSampleCount: nTerm,
      familySampleCount: nFamily,
      excludedEventId: context.eventId,
      historicalProvenanceDigest: historical.provenanceDigest,
      historicalRowIds: Object.freeze([...provenanceRowIds]),
    }),
    forecastTimestamp,
    supersedesForecastId: null,
  });

  return Object.freeze({
    record,
    levelUsed,
    sampleCount: n,
    positiveCount: k,
  });
}

/**
 * Computes the 5 strictly price-blind EE-04 quant features (design §11 / §5.2) from the frozen
 * market snapshot and point-in-time historical outcomes ONLY (never from live quotes):
 *   - z1: term historical YES frequency at family+term level (requires n >= 4; else MISSING_FEATURE)
 *   - z2: family YES rate
 *   - z3: percentile within the event using convention `rank / (count - 1)` (0 = lowest, 1 = highest,
 *         0.5 when count === 1):
 *         - For strike markets (`strikeValue != null`): numerical strike percentile within the event's strike set.
 *         - For non-strike markets: ascending lexicographic ticker index percentile from the frozen snapshot.
 *   - z4: `min(daysToClose, 45) / 45` (scaled 0..1)
 *   - z5: `min(seriesOccurrences, 10) / 10` (recurrence fraction 0..1)
 */
export function computeEe04QuantFeatures(params: {
  readonly context: Ee04MarketSnapshotContext;
  readonly historical: PointInTimeHistoricalResolution;
  readonly forecastTimestamp: string;
}):
  | { readonly ok: true; readonly features: Ee04QuantFeatures }
  | { readonly ok: false; readonly missingFeatures: readonly string[]; readonly detail: string } {
  const { context, historical, forecastTimestamp } = params;
  const missing: string[] = [];

  // z1: term historical YES frequency (family+term level; requires n >= 4, else MISSING_FEATURE)
  const termBucket = context.termKey !== null ? historical.byTermKey.get(context.termKey) : undefined;
  const nTerm = termBucket?.n ?? 0;
  const kTerm = termBucket?.k ?? 0;
  if (context.termKey === null || nTerm < EE04_FROZEN_SPEC.quantTermMinSampleSize) {
    missing.push('z1_term_historical_yes_frequency');
  }

  // z2: family YES rate
  const nFamily = historical.familyTotal;
  const kFamily = historical.familyYes;
  if (nFamily <= 0) {
    missing.push('z2_family_yes_rate');
  }

  // z3: percentile using rank / (count - 1) convention (0 = lowest, 1 = highest, 0.5 when count === 1).
  // Strike markets use numerical strike percentile within the event's strike set;
  // non-strike markets use ascending lexicographic ticker index percentile from the frozen snapshot.
  const hasNumericStrike =
    typeof context.strikeValue === 'number' && Number.isFinite(context.strikeValue);

  let z3StrikeRank = 0.5;
  let z3Method: Ee04Z3Method = 'TICKER_LEXICOGRAPHIC_PERCENTILE';
  let strikeRankIndex = 0;
  let eventMarketCount = 0;

  if (hasNumericStrike) {
    const strikeVal = context.strikeValue as number;
    const rawEventStrikes =
      Array.isArray(context.frozenEventStrikeValues) && context.frozenEventStrikeValues.length > 0
        ? context.frozenEventStrikeValues.filter(
            (v): v is number => typeof v === 'number' && Number.isFinite(v)
          )
        : [strikeVal];
    const sortedStrikes = [...rawEventStrikes].sort((a, b) => a - b);
    const firstIndex = sortedStrikes.indexOf(strikeVal);
    const lastIndex = sortedStrikes.lastIndexOf(strikeVal);
    if (firstIndex < 0 || sortedStrikes.length === 0) {
      missing.push('z3_event_strike_rank');
    } else {
      const effectiveRank = (firstIndex + lastIndex) / 2;
      strikeRankIndex = effectiveRank;
      eventMarketCount = sortedStrikes.length;
      z3StrikeRank =
        sortedStrikes.length > 1 ? effectiveRank / (sortedStrikes.length - 1) : 0.5;
      z3Method = 'STRIKE_PERCENTILE';
    }
  } else {
    const sortedTickers = [...context.frozenEventMarketTickers].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0
    );
    const rankIndex = sortedTickers.indexOf(context.marketId);
    if (rankIndex < 0 || sortedTickers.length === 0) {
      missing.push('z3_event_strike_rank');
    } else {
      strikeRankIndex = rankIndex;
      eventMarketCount = sortedTickers.length;
      z3StrikeRank = sortedTickers.length > 1 ? rankIndex / (sortedTickers.length - 1) : 0.5;
      z3Method = 'TICKER_LEXICOGRAPHIC_PERCENTILE';
    }
  }

  // z4: min(daysToClose, 45) / 45 (scaled 0..1)
  const forecastMs = Date.parse(forecastTimestamp);
  const closeIso = context.closeTimeUtc ?? context.expirationTimeUtc;
  const closeMs = closeIso ? Date.parse(closeIso) : Number.NaN;
  if (!Number.isFinite(forecastMs) || !Number.isFinite(closeMs)) {
    missing.push('z4_days_to_close');
  }

  if (missing.length > 0) {
    return Object.freeze({
      ok: false as const,
      missingFeatures: Object.freeze(missing),
      detail: `Missing required price-blind EE-04 quant feature(s): ${missing.join(', ')}.`,
    });
  }

  const z1TermYesFreq = kTerm / nTerm;
  const z2FamilyYesRate = kFamily / nFamily;
  const rawDaysToClose = Math.max(0, (closeMs - forecastMs) / 86_400_000);
  const cappedDaysToClose = Math.min(EE04_FROZEN_SPEC.quantDaysToCloseCapDays, rawDaysToClose);
  const z4DaysToCloseScaled = cappedDaysToClose / EE04_FROZEN_SPEC.quantDaysToCloseCapDays;
  const seriesOccurrences = historical.distinctEventCount;
  const z5SeriesRecurrence =
    Math.min(seriesOccurrences, EE04_FROZEN_SPEC.quantSeriesRecurrenceCap) /
    EE04_FROZEN_SPEC.quantSeriesRecurrenceCap;

  return Object.freeze({
    ok: true as const,
    features: Object.freeze({
      z1TermYesFreq,
      z2FamilyYesRate,
      z3StrikeRank,
      z3Method,
      z4DaysToCloseScaled,
      z5SeriesRecurrence,
      rawDaysToClose,
      cappedDaysToClose,
      seriesOccurrences,
      strikeValue: hasNumericStrike ? (context.strikeValue as number) : null,
      strikeRankIndex,
      eventMarketCount,
      termSampleCount: nTerm,
      termPositiveCount: kTerm,
      familySampleCount: nFamily,
      familyPositiveCount: kFamily,
    }),
  });
}

/**
 * EE-04 Quant stage (`p_quant`), design §11 / §5.2:
 * Fixed logistic model over the 5 frozen price-blind features (all scaled in [0, 1]):
 *   eta = -1.00 + 1.60*z1 + 0.80*z2 - 0.60*z3 + 0.50*z4 + 0.30*z5
 *   where z4 = min(daysToClose, 45) / 45 and z5 = min(seriesOccurrences, 10) / 10.
 * Attainable raw probability range is [0.168, 0.900] (sigmoid(-1.60) to sigmoid(2.20));
 * hard-cap guard [0.08, 0.92] is retained as a safety bound.
 * If z1 (requires n >= 4 at family+term level) or any required feature is missing ->
 * ABSTAINED with reason `MISSING_FEATURE`.
 */
export function evaluateEe04Quant(params: {
  readonly experimentId?: string;
  readonly context: Ee04MarketSnapshotContext;
  readonly historical: PointInTimeHistoricalResolution;
  readonly config: EventEdgeConfig;
  readonly forecastTimestamp: string;
  readonly codeCommitHash?: string;
}): Ee04QuantEvaluation {
  const experimentId = params.experimentId?.trim() || EE04_FROZEN_SPEC.experimentId;
  const configHash = computeForecastConfigHash(params.config.forecasting);
  const codeCommitHash = resolveCodeCommitHash(params.codeCommitHash);
  const { context, historical, forecastTimestamp } = params;

  const forecastId = deterministicForecastId([
    experimentId,
    context.marketId,
    'p_quant',
    forecastTimestamp,
    context.dataSnapshotId,
    historical.provenanceDigest,
  ]);

  const featureResult = computeEe04QuantFeatures({
    context,
    historical,
    forecastTimestamp,
  });

  if (featureResult.ok === false) {
    const reasons: ForecastAbstentionReason[] = [
      Object.freeze({
        code: 'MISSING_FEATURE' as const,
        detail: featureResult.detail,
      }),
    ];
    const record: ForecastRecord = Object.freeze({
      forecastId,
      experimentId,
      marketId: context.marketId,
      eventId: context.eventId,
      eventFamilyId: context.family,
      eventFamilyDerivationVersion: params.config.forecasting.eventFamilyDerivationVersion,
      forecastStage: 'p_quant' as const,
      status: 'ABSTAINED' as const,
      probability: null,
      uncertaintyInterval: null,
      extremeProbabilityJustified: false,
      extremeProbabilityJustification: null,
      abstentionReasons: Object.freeze(reasons),
      modelVersion: EE04_FROZEN_SPEC.quantModelVersion,
      configHash,
      codeCommitHash,
      dataSnapshotId: context.dataSnapshotId,
      baseRateVersion: EE04_FROZEN_SPEC.baseRateVersion,
      ensembleVersion: EE04_FROZEN_SPEC.ensembleVersion,
      ruleVersionId: context.ruleVersionId,
      componentForecastIds: Object.freeze([]),
      ensembleMetadata: null,
      referenceClass: null,
      featureMetadata: Object.freeze({
        missingFeatures: featureResult.missingFeatures,
        termKey: context.termKey,
        excludedEventId: context.eventId,
        historicalProvenanceDigest: historical.provenanceDigest,
      }),
      forecastTimestamp,
      supersedesForecastId: null,
    });

    return Object.freeze({
      record,
      linearPredictor: null,
      rawLogisticProbability: null,
      features: null,
    });
  }

  const f = featureResult.features;
  const w = EE04_FROZEN_SPEC.quantWeights;
  const linearPredictor =
    EE04_FROZEN_SPEC.quantIntercept +
    w.z1TermYesFreq * f.z1TermYesFreq +
    w.z2FamilyYesRate * f.z2FamilyYesRate +
    w.z3StrikeRank * f.z3StrikeRank +
    w.z4DaysToCloseScaled * f.z4DaysToCloseScaled +
    w.z5SeriesRecurrence * f.z5SeriesRecurrence;

  const rawLogisticProbability = 1 / (1 + Math.exp(-linearPredictor));
  const cappedProbability = Math.min(
    EE04_FROZEN_SPEC.quantProbabilityMax,
    Math.max(EE04_FROZEN_SPEC.quantProbabilityMin, rawLogisticProbability)
  );

  const record: ForecastRecord = Object.freeze({
    forecastId,
    experimentId,
    marketId: context.marketId,
    eventId: context.eventId,
    eventFamilyId: context.family,
    eventFamilyDerivationVersion: params.config.forecasting.eventFamilyDerivationVersion,
    forecastStage: 'p_quant' as const,
    status: 'FORECAST' as const,
    probability: cappedProbability,
    uncertaintyInterval: null,
    extremeProbabilityJustified: false,
    extremeProbabilityJustification: null,
    abstentionReasons: Object.freeze([]),
    modelVersion: EE04_FROZEN_SPEC.quantModelVersion,
    configHash,
    codeCommitHash,
    dataSnapshotId: context.dataSnapshotId,
    baseRateVersion: EE04_FROZEN_SPEC.baseRateVersion,
    ensembleVersion: EE04_FROZEN_SPEC.ensembleVersion,
    ruleVersionId: context.ruleVersionId,
    componentForecastIds: Object.freeze([]),
    ensembleMetadata: null,
    referenceClass: null,
    featureMetadata: Object.freeze({
      termKey: context.termKey,
      z1: f.z1TermYesFreq,
      z2: f.z2FamilyYesRate,
      z3: f.z3StrikeRank,
      z3Method: f.z3Method,
      z4: f.z4DaysToCloseScaled,
      z5: f.z5SeriesRecurrence,
      rawDaysToClose: f.rawDaysToClose,
      cappedDaysToClose: f.cappedDaysToClose,
      seriesOccurrences: f.seriesOccurrences,
      strikeValue: f.strikeValue,
      strikeRankIndex: f.strikeRankIndex,
      eventMarketCount: f.eventMarketCount,
      linearPredictor,
      rawLogisticProbability,
      capped: rawLogisticProbability !== cappedProbability,
      capBounds: Object.freeze([
        EE04_FROZEN_SPEC.quantProbabilityMin,
        EE04_FROZEN_SPEC.quantProbabilityMax,
      ]),
      excludedEventId: context.eventId,
      historicalProvenanceDigest: historical.provenanceDigest,
    }),
    forecastTimestamp,
    supersedesForecastId: null,
  });

  return Object.freeze({
    record,
    linearPredictor,
    rawLogisticProbability,
    features: f,
  });
}

/**
 * EE-04 Ensemble stage (`p_ensemble`):
 * - `p_ensemble = 0.5 * p_base + 0.5 * p_quant` ONLY when BOTH stage rows are `FORECAST`
 *   with non-null finite probabilities.
 * - When exactly one stage abstains: `ABSTAINED` with reason `SINGLE_STAGE_NO_ENSEMBLE`.
 * - When both stages abstain: `ABSTAINED` with reason `BOTH_STAGES_ABSTAINED`.
 * - Stage rows keep their own abstention reasons.
 * - ZERO passthrough branch (`singleStageFallback` is ALWAYS `false`).
 */
export function evaluateEe04Ensemble(params: {
  readonly experimentId?: string;
  readonly pBase: ForecastRecord;
  readonly pQuant: ForecastRecord;
  readonly config: EventEdgeConfig;
  readonly forecastTimestamp: string;
  readonly codeCommitHash?: string;
}): Ee04EnsembleEvaluation {
  const experimentId = params.experimentId?.trim() || params.pBase.experimentId;
  const configHash = computeForecastConfigHash(params.config.forecasting);
  const codeCommitHash = resolveCodeCommitHash(params.codeCommitHash);
  const { pBase, pQuant, forecastTimestamp } = params;

  const forecastId = deterministicForecastId([
    experimentId,
    pBase.marketId,
    'p_ensemble',
    forecastTimestamp,
    pBase.forecastId,
    pQuant.forecastId,
  ]);

  const baseOk =
    pBase.status === 'FORECAST' &&
    typeof pBase.probability === 'number' &&
    Number.isFinite(pBase.probability);
  const quantOk =
    pQuant.status === 'FORECAST' &&
    typeof pQuant.probability === 'number' &&
    Number.isFinite(pQuant.probability);

  const componentForecastIds = Object.freeze([pBase.forecastId, pQuant.forecastId]);

  if (!baseOk || !quantOk) {
    const bothAbstained = !baseOk && !quantOk;
    const baseReasonCodes = pBase.abstentionReasons.map((r) => r.code).join(',') || pBase.status;
    const quantReasonCodes = pQuant.abstentionReasons.map((r) => r.code).join(',') || pQuant.status;

    const reasons: ForecastAbstentionReason[] = [
      Object.freeze(
        bothAbstained
          ? {
              code: 'BOTH_STAGES_ABSTAINED' as const,
              detail:
                `Both stages abstained (p_base=${baseReasonCodes}, p_quant=${quantReasonCodes}); ` +
                'strict two-stage EE-04 ensemble abstained with probability=null.',
            }
          : {
              code: 'SINGLE_STAGE_NO_ENSEMBLE' as const,
              detail: baseOk
                ? `Only p_base produced FORECAST while p_quant abstained (${quantReasonCodes}); strict two-stage EE-04 forbids single-stage passthrough.`
                : `Only p_quant produced FORECAST while p_base abstained (${baseReasonCodes}); strict two-stage EE-04 forbids single-stage passthrough.`,
            }
      ),
    ];

    const availableStages: Array<'p_base' | 'p_quant'> = [];
    if (baseOk) availableStages.push('p_base');
    if (quantOk) availableStages.push('p_quant');

    const ensembleMetadata: EnsembleCombinationMetadata = Object.freeze({
      method: 'WEIGHTED_LINEAR' as const,
      configuredWeights: Object.freeze({
        p_base: EE04_FROZEN_SPEC.ensembleBaseWeight,
        p_quant: EE04_FROZEN_SPEC.ensembleQuantWeight,
      }),
      effectiveWeights: Object.freeze({ p_base: 0, p_quant: 0 }),
      availableStages: Object.freeze(availableStages),
      singleStageFallback: false,
      combinationNote: bothAbstained
        ? 'BOTH_STAGES_ABSTAINED: both p_base and p_quant abstained; no ensemble forecast emitted.'
        : 'SINGLE_STAGE_NO_ENSEMBLE: only one stage produced FORECAST; strict two-stage EE-04 forbids single-stage passthrough.',
    });

    const record: ForecastRecord = Object.freeze({
      forecastId,
      experimentId,
      marketId: pBase.marketId,
      eventId: pBase.eventId,
      eventFamilyId: pBase.eventFamilyId,
      eventFamilyDerivationVersion: pBase.eventFamilyDerivationVersion,
      forecastStage: 'p_ensemble' as const,
      status: 'ABSTAINED' as const,
      probability: null,
      uncertaintyInterval: null,
      extremeProbabilityJustified: false,
      extremeProbabilityJustification: null,
      abstentionReasons: Object.freeze(reasons),
      modelVersion: EE04_FROZEN_SPEC.ensembleVersion,
      configHash,
      codeCommitHash,
      dataSnapshotId: pBase.dataSnapshotId,
      baseRateVersion: EE04_FROZEN_SPEC.baseRateVersion,
      ensembleVersion: EE04_FROZEN_SPEC.ensembleVersion,
      ruleVersionId: pBase.ruleVersionId,
      componentForecastIds,
      ensembleMetadata,
      referenceClass: pBase.referenceClass,
      featureMetadata: Object.freeze({
        baseStatus: pBase.status,
        quantStatus: pQuant.status,
        baseReasonCodes: pBase.abstentionReasons.map((r) => r.code),
        quantReasonCodes: pQuant.abstentionReasons.map((r) => r.code),
      }),
      forecastTimestamp,
      supersedesForecastId: null,
    });

    return Object.freeze({ record });
  }

  const pEnsemble =
    EE04_FROZEN_SPEC.ensembleBaseWeight * pBase.probability! +
    EE04_FROZEN_SPEC.ensembleQuantWeight * pQuant.probability!;

  const ensembleMetadata: EnsembleCombinationMetadata = Object.freeze({
    method: 'WEIGHTED_LINEAR' as const,
    configuredWeights: Object.freeze({
      p_base: EE04_FROZEN_SPEC.ensembleBaseWeight,
      p_quant: EE04_FROZEN_SPEC.ensembleQuantWeight,
    }),
    effectiveWeights: Object.freeze({
      p_base: EE04_FROZEN_SPEC.ensembleBaseWeight,
      p_quant: EE04_FROZEN_SPEC.ensembleQuantWeight,
    }),
    availableStages: Object.freeze(['p_base', 'p_quant'] as const),
    singleStageFallback: false,
    combinationNote: 'EE-04 strict 50/50 combination of p_base and p_quant.',
  });

  const record: ForecastRecord = Object.freeze({
    forecastId,
    experimentId,
    marketId: pBase.marketId,
    eventId: pBase.eventId,
    eventFamilyId: pBase.eventFamilyId,
    eventFamilyDerivationVersion: pBase.eventFamilyDerivationVersion,
    forecastStage: 'p_ensemble' as const,
    status: 'FORECAST' as const,
    probability: pEnsemble,
    uncertaintyInterval: null,
    extremeProbabilityJustified: false,
    extremeProbabilityJustification: null,
    abstentionReasons: Object.freeze([]),
    modelVersion: EE04_FROZEN_SPEC.ensembleVersion,
    configHash,
    codeCommitHash,
    dataSnapshotId: pBase.dataSnapshotId,
    baseRateVersion: EE04_FROZEN_SPEC.baseRateVersion,
    ensembleVersion: EE04_FROZEN_SPEC.ensembleVersion,
    ruleVersionId: pBase.ruleVersionId,
    componentForecastIds,
    ensembleMetadata,
    referenceClass: pBase.referenceClass,
    featureMetadata: Object.freeze({
      pBase: pBase.probability,
      pQuant: pQuant.probability,
    }),
    forecastTimestamp,
    supersedesForecastId: null,
  });

  return Object.freeze({ record });
}

/**
 * Convenience helper evaluating all three EE-04 stages (`p_base`, `p_quant`, `p_ensemble`)
 * for a single market from its frozen snapshot context and point-in-time historical resolution.
 */
export function evaluateEe04MarketStages(params: {
  readonly experimentId?: string;
  readonly context: Ee04MarketSnapshotContext;
  readonly historical: PointInTimeHistoricalResolution;
  readonly config: EventEdgeConfig;
  readonly forecastTimestamp: string;
  readonly codeCommitHash?: string;
}): Ee04MarketStageBundle {
  const pBase = evaluateEe04BaseRate(params);
  const pQuant = evaluateEe04Quant(params);
  const pEnsemble = evaluateEe04Ensemble({
    experimentId: params.experimentId,
    pBase: pBase.record,
    pQuant: pQuant.record,
    config: params.config,
    forecastTimestamp: params.forecastTimestamp,
    codeCommitHash: params.codeCommitHash,
  });
  return Object.freeze({ pBase, pQuant, pEnsemble });
}

function featureVectorBitKey(candidate: QuantDegeneracyCandidate): string | null {
  const fm = candidate.quantForecast.featureMetadata;
  const z1 =
    candidate.features?.z1TermYesFreq ?? (typeof fm?.z1 === 'number' ? fm.z1 : null);
  const z2 =
    candidate.features?.z2FamilyYesRate ?? (typeof fm?.z2 === 'number' ? fm.z2 : null);
  const z3 =
    candidate.features?.z3StrikeRank ?? (typeof fm?.z3 === 'number' ? fm.z3 : null);
  const z4 =
    candidate.features?.z4DaysToCloseScaled ?? (typeof fm?.z4 === 'number' ? fm.z4 : null);
  const z5 =
    candidate.features?.z5SeriesRecurrence ?? (typeof fm?.z5 === 'number' ? fm.z5 : null);

  if (
    z1 === null ||
    z2 === null ||
    z3 === null ||
    z4 === null ||
    z5 === null ||
    !Number.isFinite(z1) ||
    !Number.isFinite(z2) ||
    !Number.isFinite(z3) ||
    !Number.isFinite(z4) ||
    !Number.isFinite(z5)
  ) {
    return null;
  }

  return `${float64BitKey(z1)}|${float64BitKey(z2)}|${float64BitKey(z3)}|${float64BitKey(z4)}|${float64BitKey(z5)}`;
}

/**
 * Anti-degeneracy circuit breaker detector:
 * Trips ONLY when `>= 3` markets in the same `event_id` produce:
 *   1. `p_quant` identical to FULL IEEE-754 float64 bit precision, AND
 *   2. linear predictors identical to FULL IEEE-754 float64 bit precision, AND
 *   3. their feature vectors DIFFER from each other (identical outputs from identical inputs
 *      are NOT degeneracy and are never voided).
 */
export function detectQuantDegeneracyGroups(
  candidates: readonly QuantDegeneracyCandidate[]
): readonly QuantDegeneracyGroup[] {
  const groups = new Map<
    string,
    {
      eventId: string;
      probability: number;
      linearPredictor: number;
      members: QuantDegeneracyCandidate[];
      distinctFeatureVectorKeys: Set<string>;
    }
  >();

  for (const c of candidates) {
    if (c.quantForecast.status !== 'FORECAST') continue;
    const prob = c.quantForecast.probability;
    const eta =
      typeof c.linearPredictor === 'number' && Number.isFinite(c.linearPredictor)
        ? c.linearPredictor
        : typeof c.quantForecast.featureMetadata?.linearPredictor === 'number' &&
            Number.isFinite(c.quantForecast.featureMetadata.linearPredictor as number)
          ? (c.quantForecast.featureMetadata.linearPredictor as number)
          : null;

    if (typeof prob !== 'number' || !Number.isFinite(prob) || eta === null) {
      continue;
    }

    const featureKey = featureVectorBitKey(c);
    const key = `${c.eventId}|${float64BitKey(prob)}|${float64BitKey(eta)}`;
    const existing = groups.get(key);
    if (existing) {
      existing.members.push(c);
      if (featureKey !== null) {
        existing.distinctFeatureVectorKeys.add(featureKey);
      }
    } else {
      const distinctFeatureVectorKeys = new Set<string>();
      if (featureKey !== null) {
        distinctFeatureVectorKeys.add(featureKey);
      }
      groups.set(key, {
        eventId: c.eventId,
        probability: prob,
        linearPredictor: eta,
        members: [c],
        distinctFeatureVectorKeys,
      });
    }
  }

  const tripped: QuantDegeneracyGroup[] = [];
  for (const g of groups.values()) {
    if (
      g.members.length >= EE04_FROZEN_SPEC.degeneracyMinMarketsPerEvent &&
      g.distinctFeatureVectorKeys.size >= 2
    ) {
      tripped.push(
        Object.freeze({
          eventId: g.eventId,
          probability: g.probability,
          linearPredictor: g.linearPredictor,
          members: Object.freeze([...g.members]),
        })
      );
    }
  }

  tripped.sort((a, b) => a.eventId.localeCompare(b.eventId));
  return Object.freeze(tripped);
}

/**
 * Constructs an append-only superseding `ABSTAINED` forecast row (pointing `supersedesForecastId`
 * at the original row) for voiding a degenerate `p_quant` (`DEGENERATE_CONSTANT`) or cascading
 * the void to `p_ensemble`.
 */
export function buildSupersededAbstainedForecast(params: {
  readonly original: ForecastRecord;
  readonly reasonCode:
    | 'DEGENERATE_CONSTANT'
    | 'MISSING_FEATURE'
    | 'MISSING_REFERENCE_CLASS'
    | 'SINGLE_STAGE_NO_ENSEMBLE'
    | 'BOTH_STAGES_ABSTAINED';
  readonly reasonDetail: string;
  readonly supersededAt: string;
  readonly extraFeatureMetadata?: Readonly<Record<string, unknown>>;
}): ForecastRecord {
  const { original, reasonCode, reasonDetail, supersededAt } = params;
  const forecastId = deterministicForecastId([
    'supersede',
    original.forecastId,
    reasonCode,
    supersededAt,
  ]);

  const reasons: ForecastAbstentionReason[] = [
    Object.freeze({
      code: reasonCode,
      detail: reasonDetail,
    }),
  ];

  const ensembleMetadata: EnsembleCombinationMetadata | null =
    original.forecastStage === 'p_ensemble'
      ? Object.freeze({
          method: 'WEIGHTED_LINEAR' as const,
          configuredWeights: original.ensembleMetadata?.configuredWeights ?? {
            p_base: EE04_FROZEN_SPEC.ensembleBaseWeight,
            p_quant: EE04_FROZEN_SPEC.ensembleQuantWeight,
          },
          effectiveWeights: Object.freeze({ p_base: 0, p_quant: 0 }),
          availableStages: Object.freeze([]),
          singleStageFallback: false,
          combinationNote: `Superseded/voided to ABSTAINED (${reasonCode}): ${reasonDetail}`,
        })
      : null;

  return Object.freeze({
    ...original,
    forecastId,
    status: 'ABSTAINED' as const,
    probability: null,
    uncertaintyInterval: null,
    extremeProbabilityJustified: false,
    extremeProbabilityJustification: null,
    abstentionReasons: Object.freeze(reasons),
    ensembleMetadata,
    featureMetadata: Object.freeze({
      ...(original.featureMetadata ?? {}),
      ...(params.extraFeatureMetadata ?? {}),
      supersededForecastId: original.forecastId,
      supersededAt,
      voidReasonCode: reasonCode,
    }),
    forecastTimestamp: supersededAt,
    supersedesForecastId: original.forecastId,
  });
}
