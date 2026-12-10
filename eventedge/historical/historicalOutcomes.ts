import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  fetchPublicSettledKalshiMarkets,
  type KalshiRawMarket,
  type KalshiSettledMarketsOptions,
} from '../discovery/index';
import { deriveEventFamilyId } from '../forecasting/priceBlindGuard';

export const HISTORICAL_OUTCOMES_DEFAULT_SOURCE = 'kalshi_public_settled_api' as const;

export interface HistoricalFamilyOutcomeRecord {
  readonly outcomeRowId: string;
  readonly family: string;
  readonly termKey: string | null;
  readonly marketTicker: string;
  readonly eventId: string;
  readonly outcomeYes: 0 | 1;
  readonly closeTime: string;
  readonly source: string;
  readonly ingestedAt: string;
  readonly supersedesRowId: string | null;
  readonly createdAt: string;
}

export interface AppendHistoricalFamilyOutcomeInput {
  readonly family: string;
  readonly termKey: string | null;
  readonly marketTicker: string;
  readonly eventId: string;
  readonly outcomeYes: 0 | 1;
  readonly closeTime: string;
  readonly source: string;
  readonly ingestedAt: string;
  readonly supersedesRowId?: string | null;
}

export interface AppendHistoricalFamilyOutcomeResult {
  readonly record: HistoricalFamilyOutcomeRecord;
  readonly action: 'INSERTED' | 'SUPERSEDED' | 'UNCHANGED';
}

export interface IngestHistoricalOutcomesOptions {
  /** Optional explicit settled markets (for offline/fixture ingest without network calls). */
  readonly settledMarkets?: readonly KalshiRawMarket[];
  /** Optional public Kalshi settled-markets client options (used when `settledMarkets` is omitted). */
  readonly clientOptions?: KalshiSettledMarketsOptions;
  /** Optional ISO-8601 ingestion timestamp (defaults to current UTC time). */
  readonly ingestedAt?: string;
  /** Optional source label (defaults to `'kalshi_public_settled_api'`). */
  readonly source?: string;
  /** Optional event family derivation version (defaults to EE-02 default). */
  readonly eventFamilyDerivationVersion?: string;
}

export interface IngestHistoricalOutcomesResult {
  readonly source: string;
  readonly ingestedAt: string;
  readonly fetchedCount: number;
  readonly insertedCount: number;
  readonly supersededCount: number;
  readonly unchangedCount: number;
  readonly skippedNonBinaryCount: number;
  readonly skippedInvalidCount: number;
  readonly records: readonly HistoricalFamilyOutcomeRecord[];
}

export interface PointInTimeHistoricalResolution {
  readonly family: string;
  readonly forecastTimestamp: string;
  readonly excludeEventId: string;
  readonly rows: readonly HistoricalFamilyOutcomeRecord[];
  readonly outcomeRowIds: readonly string[];
  readonly provenanceDigest: string;
  readonly familyTotal: number;
  readonly familyYes: number;
  readonly distinctEventCount: number;
  readonly byTermKey: ReadonlyMap<string, { readonly n: number; readonly k: number; readonly rowIds: readonly string[] }>;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MENTION_CUSTOM_STRIKE_KEYS = ['word', 'term', 'phrase', 'keyword', 'mention'] as const;
const IGNORED_CUSTOM_STRIKE_KEYS = new Set(['company', 'company_id', 'entity_id', 'uuid', 'id']);

export function normalizeTermKeyToken(raw: string | number | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const str = String(raw)
    .trim()
    .toLowerCase()
    .replace(/^[\s"'`]+|[\s"'`]+$/g, '')
    .replace(/\s+/g, ' ');
  return str.length > 0 ? str : null;
}

export function isMentionFamily(
  family: string | null | undefined,
  marketTicker?: string | null,
  eventId?: string | null
): boolean {
  const candidates = [family, marketTicker, eventId];
  return candidates.some((c) => typeof c === 'string' && c.toUpperCase().includes('MENTION'));
}

function extractMentionCustomStrike(
  customStrike: Record<string, unknown> | null | undefined
): string | null {
  if (!customStrike || typeof customStrike !== 'object') return null;
  const entries = Object.entries(customStrike);
  for (const keyName of MENTION_CUSTOM_STRIKE_KEYS) {
    const found = entries.find(([k]) => k.trim().toLowerCase() === keyName);
    if (found && (typeof found[1] === 'string' || typeof found[1] === 'number')) {
      const normalized = normalizeTermKeyToken(found[1]);
      if (normalized && !UUID_PATTERN.test(normalized)) {
        return normalized;
      }
    }
  }
  return null;
}

function extractGenericStrikeValue(market: {
  readonly custom_strike?: Record<string, unknown> | null;
  readonly floor_strike?: unknown;
  readonly cap_strike?: unknown;
  readonly strike_value?: unknown;
  readonly functional_strike?: unknown;
  readonly strike?: unknown;
}): string | null {
  if (market.custom_strike && typeof market.custom_strike === 'object') {
    const meaningfulPairs: string[] = [];
    for (const [k, v] of Object.entries(market.custom_strike).sort(([a], [b]) =>
      a.localeCompare(b)
    )) {
      const kNorm = k.trim().toLowerCase();
      if (IGNORED_CUSTOM_STRIKE_KEYS.has(kNorm)) continue;
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        const vNorm = normalizeTermKeyToken(String(v));
        if (vNorm && !UUID_PATTERN.test(vNorm)) {
          meaningfulPairs.push(`${kNorm}:${vNorm}`);
        }
      }
    }
    if (meaningfulPairs.length > 0) {
      return meaningfulPairs.join('|');
    }
  }

  for (const field of [market.strike_value, market.functional_strike, market.strike]) {
    if (typeof field === 'string' || typeof field === 'number') {
      const norm = normalizeTermKeyToken(field);
      if (norm) return norm;
    }
  }

  const hasFloor =
    typeof market.floor_strike === 'number' && Number.isFinite(market.floor_strike);
  const hasCap = typeof market.cap_strike === 'number' && Number.isFinite(market.cap_strike);
  if (hasFloor && hasCap) {
    return `${market.floor_strike}..${market.cap_strike}`;
  }
  if (hasFloor) {
    return `>=${market.floor_strike}`;
  }
  if (hasCap) {
    return `<=${market.cap_strike}`;
  }
  return null;
}

function extractMentionTickerSuffix(
  marketTicker: string | null | undefined,
  eventId?: string | null
): string | null {
  if (typeof marketTicker !== 'string') return null;
  const trimmedMarket = marketTicker.trim();
  if (!trimmedMarket) return null;

  if (typeof eventId === 'string' && eventId.trim().length > 0) {
    const prefix = `${eventId.trim()}-`;
    if (trimmedMarket.toUpperCase().startsWith(prefix.toUpperCase())) {
      const suffix = trimmedMarket.slice(prefix.length);
      const norm = normalizeTermKeyToken(suffix);
      if (norm) return norm;
    }
  }

  const parts = trimmedMarket.split('-').filter((p) => p.trim().length > 0);
  if (parts.length >= 3) {
    return normalizeTermKeyToken(parts[parts.length - 1]);
  }
  return null;
}

export interface ExtractEe04TermKeyInput {
  readonly family: string;
  readonly marketTicker?: string | null;
  readonly eventId?: string | null;
  readonly yesSubTitle?: string | null;
  readonly customStrike?: Record<string, unknown> | null;
  readonly floorStrike?: number | null;
  readonly capStrike?: number | null;
  readonly strikeValue?: string | number | null;
  readonly functionalStrike?: string | null;
  readonly strike?: string | number | null;
}

/**
 * Frozen EE-04 term_key definition:
 * 1. Mention families: the mention term token (from custom_strike Word/Term, normalized yes_sub_title,
 *    or ticker mention suffix).
 * 2. Otherwise: normalized `yes_sub_title`.
 * 3. Otherwise: the strike value (`custom_strike`, `strike_value`, `floor_strike`/`cap_strike`).
 * 4. If none exists, returns `null` (market has no term level).
 */
export function extractEe04TermKey(input: ExtractEe04TermKeyInput): string | null {
  if (isMentionFamily(input.family, input.marketTicker, input.eventId)) {
    const mentionFromCustom = extractMentionCustomStrike(input.customStrike);
    if (mentionFromCustom) return mentionFromCustom;

    const mentionFromSubTitle = normalizeTermKeyToken(input.yesSubTitle);
    if (mentionFromSubTitle) return mentionFromSubTitle;

    const mentionFromTicker = extractMentionTickerSuffix(input.marketTicker, input.eventId);
    if (mentionFromTicker) return mentionFromTicker;

    return null;
  }

  const fromSubTitle = normalizeTermKeyToken(input.yesSubTitle);
  if (fromSubTitle) return fromSubTitle;

  const fromStrike = extractGenericStrikeValue({
    custom_strike: input.customStrike,
    floor_strike: input.floorStrike,
    cap_strike: input.capStrike,
    strike_value: input.strikeValue,
    functional_strike: input.functionalStrike,
    strike: input.strike,
  });
  if (fromStrike) return fromStrike;

  return null;
}

export function extractEe04TermKeyFromRawMarket(
  market: KalshiRawMarket,
  family: string
): string | null {
  return extractEe04TermKey({
    family,
    marketTicker: market.ticker,
    eventId: market.event_ticker ?? null,
    yesSubTitle: typeof market.yes_sub_title === 'string' ? market.yes_sub_title : null,
    customStrike:
      market.custom_strike && typeof market.custom_strike === 'object'
        ? market.custom_strike
        : null,
    floorStrike: typeof market.floor_strike === 'number' ? market.floor_strike : null,
    capStrike: typeof market.cap_strike === 'number' ? market.cap_strike : null,
    strikeValue:
      typeof market.strike_value === 'string' || typeof market.strike_value === 'number'
        ? market.strike_value
        : null,
    functionalStrike:
      typeof market.functional_strike === 'string' ? market.functional_strike : null,
    strike:
      typeof market.strike === 'string' || typeof market.strike === 'number'
        ? market.strike
        : null,
  });
}

export function parseBinaryOutcomeYes(market: KalshiRawMarket): 0 | 1 | null {
  const rawResult = typeof market.result === 'string' ? market.result.trim().toLowerCase() : '';
  if (rawResult === 'yes' || rawResult === 'all_yes') return 1;
  if (rawResult === 'no' || rawResult === 'all_no') return 0;
  if (
    rawResult === 'void' ||
    rawResult === 'voided' ||
    rawResult === 'cancelled' ||
    rawResult === 'canceled' ||
    rawResult === 'scalar'
  ) {
    return null;
  }

  const rawStatus = typeof market.status === 'string' ? market.status.trim().toLowerCase() : '';
  const isSettled =
    rawStatus === 'settled' ||
    rawStatus === 'finalized' ||
    rawStatus === 'determined' ||
    rawStatus === 'resolved';
  if (isSettled && typeof market.settlement_value === 'number' && Number.isFinite(market.settlement_value)) {
    if (market.settlement_value === 100 || market.settlement_value === 1) return 1;
    if (market.settlement_value === 0) return 0;
  }
  return null;
}

interface RawHistoricalOutcomeRow {
  outcome_row_id: string;
  family: string;
  term_key: string | null;
  market_ticker: string;
  event_id: string;
  outcome_yes: number;
  close_time: string;
  source: string;
  ingested_at: string;
  supersedes_row_id: string | null;
  created_at: string;
}

function mapRawHistoricalRow(row: RawHistoricalOutcomeRow): HistoricalFamilyOutcomeRecord {
  return Object.freeze({
    outcomeRowId: row.outcome_row_id,
    family: row.family,
    termKey: row.term_key,
    marketTicker: row.market_ticker,
    eventId: row.event_id,
    outcomeYes: Number(row.outcome_yes) === 1 ? 1 : 0,
    closeTime: row.close_time,
    source: row.source,
    ingestedAt: row.ingested_at,
    supersedesRowId: row.supersedes_row_id,
    createdAt: row.created_at,
  });
}

function computeHistoricalRowId(input: {
  family: string;
  termKey: string | null;
  marketTicker: string;
  eventId: string;
  outcomeYes: 0 | 1;
  closeTime: string;
  source: string;
  ingestedAt: string;
  supersedesRowId: string | null;
}): string {
  const hash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify([
        input.family,
        input.termKey,
        input.marketTicker,
        input.eventId,
        input.outcomeYes,
        input.closeTime,
        input.source,
        input.ingestedAt,
        input.supersedesRowId,
      ])
    )
    .digest('hex')
    .slice(0, 24);
  return `hfo_${hash}`;
}

/**
 * Appends a settled outcome to `historical_family_outcomes`.
 * - Strictly append-only: never updates or deletes existing rows.
 * - If an identical latest version already exists for `market_ticker`, returns `action: 'UNCHANGED'`.
 * - If a prior version exists with different `outcome_yes`, `family`, `term_key`, `event_id`, or
 *   `close_time`, inserts a new superseding row referencing `supersedes_row_id`.
 */
export function appendHistoricalFamilyOutcome(
  db: DatabaseSync,
  input: AppendHistoricalFamilyOutcomeInput
): AppendHistoricalFamilyOutcomeResult {
  const family = input.family.trim().toUpperCase();
  const termKey = input.termKey === null ? null : normalizeTermKeyToken(input.termKey);
  const marketTicker = input.marketTicker.trim();
  const eventId = input.eventId.trim();
  const outcomeYes = input.outcomeYes;
  const closeTimeMs = Date.parse(input.closeTime);
  const ingestedAtMs = Date.parse(input.ingestedAt);
  const source = input.source.trim();

  if (!family || !marketTicker || !eventId || !source) {
    throw new Error(
      'appendHistoricalFamilyOutcome requires non-empty family, marketTicker, eventId, and source.'
    );
  }
  if (outcomeYes !== 0 && outcomeYes !== 1) {
    throw new Error(`outcomeYes must be 0 or 1 (received ${String(outcomeYes)}).`);
  }
  if (!Number.isFinite(closeTimeMs)) {
    throw new Error(`Invalid closeTime "${input.closeTime}".`);
  }
  if (!Number.isFinite(ingestedAtMs)) {
    throw new Error(`Invalid ingestedAt "${input.ingestedAt}".`);
  }

  const closeTimeIso = new Date(closeTimeMs).toISOString();
  const ingestedAtIso = new Date(ingestedAtMs).toISOString();

  const existingLatest = db
    .prepare(
      `SELECT outcome_row_id, family, term_key, market_ticker, event_id,
              outcome_yes, close_time, source, ingested_at, supersedes_row_id, created_at
       FROM historical_family_outcomes
       WHERE market_ticker = ?
       ORDER BY ingested_at DESC, rowid DESC
       LIMIT 1`
    )
    .get(marketTicker) as unknown as RawHistoricalOutcomeRow | undefined;

  if (existingLatest) {
    const unchanged =
      existingLatest.family === family &&
      existingLatest.term_key === termKey &&
      existingLatest.event_id === eventId &&
      Number(existingLatest.outcome_yes) === outcomeYes &&
      Date.parse(existingLatest.close_time) === closeTimeMs;

    if (unchanged) {
      return Object.freeze({
        record: mapRawHistoricalRow(existingLatest),
        action: 'UNCHANGED' as const,
      });
    }
  }

  const supersedesRowId = input.supersedesRowId ?? existingLatest?.outcome_row_id ?? null;
  const outcomeRowId = computeHistoricalRowId({
    family,
    termKey,
    marketTicker,
    eventId,
    outcomeYes,
    closeTime: closeTimeIso,
    source,
    ingestedAt: ingestedAtIso,
    supersedesRowId,
  });

  const existingById = db
    .prepare(
      `SELECT outcome_row_id, family, term_key, market_ticker, event_id,
              outcome_yes, close_time, source, ingested_at, supersedes_row_id, created_at
       FROM historical_family_outcomes
       WHERE outcome_row_id = ?
       LIMIT 1`
    )
    .get(outcomeRowId) as unknown as RawHistoricalOutcomeRow | undefined;

  if (existingById) {
    return Object.freeze({
      record: mapRawHistoricalRow(existingById),
      action: 'UNCHANGED' as const,
    });
  }

  db.prepare(
    `INSERT INTO historical_family_outcomes (
      outcome_row_id, family, term_key, market_ticker, event_id,
      outcome_yes, close_time, source, ingested_at, supersedes_row_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    outcomeRowId,
    family,
    termKey,
    marketTicker,
    eventId,
    outcomeYes,
    closeTimeIso,
    source,
    ingestedAtIso,
    supersedesRowId
  );

  const inserted = db
    .prepare(
      `SELECT outcome_row_id, family, term_key, market_ticker, event_id,
              outcome_yes, close_time, source, ingested_at, supersedes_row_id, created_at
       FROM historical_family_outcomes
       WHERE outcome_row_id = ?`
    )
    .get(outcomeRowId) as unknown as RawHistoricalOutcomeRow;

  return Object.freeze({
    record: mapRawHistoricalRow(inserted),
    action: supersedesRowId ? ('SUPERSEDED' as const) : ('INSERTED' as const),
  });
}

/**
 * Ingests settled Kalshi markets into `historical_family_outcomes` (either from supplied
 * `settledMarkets` or via Kalshi's unauthenticated public `GET /markets?status=settled` API).
 */
export async function ingestHistoricalFamilyOutcomes(
  db: DatabaseSync,
  options: IngestHistoricalOutcomesOptions = {}
): Promise<IngestHistoricalOutcomesResult> {
  const ingestedAt = options.ingestedAt?.trim() || new Date().toISOString();
  if (!Number.isFinite(Date.parse(ingestedAt))) {
    throw new Error(`Invalid ingestedAt timestamp "${ingestedAt}".`);
  }
  const source = options.source?.trim() || HISTORICAL_OUTCOMES_DEFAULT_SOURCE;

  const rawMarkets: readonly KalshiRawMarket[] =
    options.settledMarkets !== undefined
      ? options.settledMarkets
      : (await fetchPublicSettledKalshiMarkets(options.clientOptions)).markets;

  let insertedCount = 0;
  let supersededCount = 0;
  let unchangedCount = 0;
  let skippedNonBinaryCount = 0;
  let skippedInvalidCount = 0;
  const records: HistoricalFamilyOutcomeRecord[] = [];

  for (const m of rawMarkets) {
    const marketTicker = typeof m?.ticker === 'string' ? m.ticker.trim() : '';
    const eventId =
      typeof m?.event_ticker === 'string' && m.event_ticker.trim().length > 0
        ? m.event_ticker.trim()
        : '';
    const rawClose =
      (typeof m?.close_time === 'string' && m.close_time.trim().length > 0
        ? m.close_time.trim()
        : null) ??
      (typeof m?.settlement_ts === 'string' && m.settlement_ts.trim().length > 0
        ? m.settlement_ts.trim()
        : null) ??
      (typeof m?.expiration_time === 'string' && m.expiration_time.trim().length > 0
        ? m.expiration_time.trim()
        : null);

    if (!marketTicker || !eventId || !rawClose || !Number.isFinite(Date.parse(rawClose))) {
      skippedInvalidCount += 1;
      continue;
    }

    const outcomeYes = parseBinaryOutcomeYes(m);
    if (outcomeYes === null) {
      skippedNonBinaryCount += 1;
      continue;
    }

    const familySource =
      typeof m.series_ticker === 'string' && m.series_ticker.trim().length > 0
        ? m.series_ticker.trim()
        : eventId;
    const family = deriveEventFamilyId(
      familySource,
      options.eventFamilyDerivationVersion
    ).eventFamilyId;

    const termKey = extractEe04TermKeyFromRawMarket(m, family);

    const res = appendHistoricalFamilyOutcome(db, {
      family,
      termKey,
      marketTicker,
      eventId,
      outcomeYes,
      closeTime: rawClose,
      source,
      ingestedAt,
    });

    records.push(res.record);
    if (res.action === 'INSERTED') insertedCount += 1;
    else if (res.action === 'SUPERSEDED') supersededCount += 1;
    else unchangedCount += 1;
  }

  return Object.freeze({
    source,
    ingestedAt,
    fetchedCount: rawMarkets.length,
    insertedCount,
    supersededCount,
    unchangedCount,
    skippedNonBinaryCount,
    skippedInvalidCount,
    records: Object.freeze(records),
  });
}

/**
 * Resolves the exact point-in-time historical outcomes visible at `forecastTimestamp`:
 * 1. Only considers row versions with `ingested_at <= forecastTimestamp` (so later corrections
 *    never retroactively alter historical provenance for an earlier forecast).
 * 2. For each `market_ticker`, selects the latest visible version (respecting `supersedes_row_id`
 *    ordering by `ingested_at ASC, rowid ASC`).
 * 3. Strictly enforces `close_time < forecastTimestamp` (strictly before).
 * 4. ALWAYS excludes the forecast market's own `event_id` regardless of `close_time`.
 */
export function resolvePointInTimeHistoricalOutcomes(
  db: DatabaseSync,
  params: {
    readonly family: string;
    readonly forecastTimestamp: string;
    readonly excludeEventId: string;
  }
): PointInTimeHistoricalResolution {
  const family = params.family.trim().toUpperCase();
  const forecastMs = Date.parse(params.forecastTimestamp);
  const excludeEventId = params.excludeEventId.trim();

  if (!family) {
    throw new Error('resolvePointInTimeHistoricalOutcomes requires a non-empty family.');
  }
  if (!Number.isFinite(forecastMs)) {
    throw new Error(`Invalid forecastTimestamp "${params.forecastTimestamp}".`);
  }
  if (!excludeEventId) {
    throw new Error('resolvePointInTimeHistoricalOutcomes requires a non-empty excludeEventId.');
  }

  // Pull all rows for markets that have ever touched this family (ordered chronologically by
  // ingestion so superseding rows overwrite prior versions in memory for point-in-time accuracy).
  const candidateRows = db
    .prepare(
      `SELECT outcome_row_id, family, term_key, market_ticker, event_id,
              outcome_yes, close_time, source, ingested_at, supersedes_row_id, created_at
       FROM historical_family_outcomes
       WHERE market_ticker IN (
         SELECT DISTINCT market_ticker FROM historical_family_outcomes WHERE family = ?
       )
       ORDER BY ingested_at ASC, rowid ASC`
    )
    .all(family) as unknown as RawHistoricalOutcomeRow[];

  // Resolve latest version per market_ticker visible at forecastTimestamp (ingested_at <= forecastTimestamp)
  const latestVisibleByMarket = new Map<string, HistoricalFamilyOutcomeRecord>();
  for (const raw of candidateRows) {
    const ingestedMs = Date.parse(raw.ingested_at);
    if (!Number.isFinite(ingestedMs) || ingestedMs > forecastMs) {
      continue;
    }
    latestVisibleByMarket.set(raw.market_ticker, mapRawHistoricalRow(raw));
  }

  const eligibleRows: HistoricalFamilyOutcomeRecord[] = [];
  const distinctEvents = new Set<string>();
  const termAgg = new Map<string, { n: number; k: number; rowIds: string[] }>();
  let familyTotal = 0;
  let familyYes = 0;

  const sortedTickers = [...latestVisibleByMarket.keys()].sort();
  for (const ticker of sortedTickers) {
    const row = latestVisibleByMarket.get(ticker)!;
    // Must belong to requested family in its visible version
    if (row.family !== family) continue;
    // ALWAYS exclude the forecast market's own event regardless of close_time
    if (row.eventId.trim().toUpperCase() === excludeEventId.toUpperCase()) continue;
    // Strictly before forecastTimestamp (close_time < forecastTimestamp)
    const closeMs = Date.parse(row.closeTime);
    if (!Number.isFinite(closeMs) || closeMs >= forecastMs) continue;

    eligibleRows.push(row);
    distinctEvents.add(row.eventId);
    familyTotal += 1;
    if (row.outcomeYes === 1) {
      familyYes += 1;
    }
    if (row.termKey !== null) {
      const existing = termAgg.get(row.termKey);
      if (existing) {
        existing.n += 1;
        existing.k += row.outcomeYes;
        existing.rowIds.push(row.outcomeRowId);
      } else {
        termAgg.set(row.termKey, {
          n: 1,
          k: row.outcomeYes,
          rowIds: [row.outcomeRowId],
        });
      }
    }
  }

  const outcomeRowIds = eligibleRows.map((r) => r.outcomeRowId);
  const provenanceDigest = crypto
    .createHash('sha256')
    .update(JSON.stringify({ family, forecastTimestamp: params.forecastTimestamp, outcomeRowIds }))
    .digest('hex');

  const frozenTermMap = new Map<
    string,
    { readonly n: number; readonly k: number; readonly rowIds: readonly string[] }
  >();
  for (const [key, val] of termAgg.entries()) {
    frozenTermMap.set(
      key,
      Object.freeze({
        n: val.n,
        k: val.k,
        rowIds: Object.freeze([...val.rowIds]),
      })
    );
  }

  return Object.freeze({
    family,
    forecastTimestamp: params.forecastTimestamp,
    excludeEventId,
    rows: Object.freeze(eligibleRows),
    outcomeRowIds: Object.freeze(outcomeRowIds),
    provenanceDigest,
    familyTotal,
    familyYes,
    distinctEventCount: distinctEvents.size,
    byTermKey: frozenTermMap,
  });
}
