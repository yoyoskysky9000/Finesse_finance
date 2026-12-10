import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  EventEdgeLiveModeDisabledError,
  assertNonLiveMode,
  computeEventEdgeConfigHash,
  type EventEdgeConfig,
  type EventEdgeMode,
} from '../config/index';
import { buildDashboard, type EventEdgeDashboard } from '../dashboard/index';
import { EVENTEDGE_LEDGER_TABLES } from '../db/schema';
import { assertLedgerNotWiped } from '../db/wipeGuard';
import {
  fetchPublicKalshiMarketByTicker,
  fetchPublicOpenKalshiCatalog,
  mergeEnrichedKalshiMarketIntoSnapshot,
  normalizeKalshiMarketToSnapshot,
  persistMarketSnapshot,
  scanMarkets,
  type DiscoverySource,
  type EventDateSource,
  type KalshiPublicClientOptions,
  type KalshiRawEvent,
  type KalshiRawMarket,
  type KalshiRawSeries,
  type KalshiSettledMarketsOptions,
  type NormalizedMarketSnapshot,
} from '../discovery/index';
import { ExperimentNotFoundError, getExperiment } from '../experiments/registry';
import {
  EE04_FROZEN_SPEC,
  extractNumericStrikeFromSnapshot,
  buildEe04SnapshotContext,
  buildSupersededAbstainedForecast,
  deriveEventFamilyId,
  detectQuantDegeneracyGroups,
  evaluateEe04BaseRate,
  evaluateEe04Ensemble,
  evaluateEe04Quant,
  type Ee04MarketSnapshotContext,
  type Ee04QuantEvaluation,
  type ForecastRecord,
  type QuantDegeneracyCandidate,
  type QuantDegeneracyGroup,
} from '../forecasting/index';
import {
  ingestHistoricalFamilyOutcomes,
  resolvePointInTimeHistoricalOutcomes,
  type IngestHistoricalOutcomesResult,
  type PointInTimeHistoricalResolution,
} from '../historical/index';
import {
  DEFAULT_SETTLEMENT_STALE_GRACE_HOURS,
  auditContractInLifecycle,
  conditionalTransitionActiveToSettlementPending,
  flagContractSettlementStale,
  getContractLifecycleState,
  listContractsInLifecycleStates,
  recordContractSettlement,
  registerDiscoveredContract,
  transitionContractLifecycle,
  transitionContractLifecycleInTx,
  type ContractLifecycleState,
  type SettlementOutcomeCode,
} from '../lifecycle/index';
import {
  getForecastsForExperiment,
  saveForecast,
} from '../persistence/index';
import {
  FrozenConfigMismatchError,
  PaperRunnerModeError,
} from './paperRunner';
import {
  FOURTH_EXPERIMENT_ID,
  createFourthExperimentConfig,
} from './registerFourthExperiment';

export const EE04_CYCLE_STEPS = Object.freeze([
  '0_PRE_CYCLE_AUDIT',
  '1_HISTORICAL_INGEST',
  '2_MARKET_DISCOVERY',
  '3_SNAPSHOT_FREEZE',
  '4_ATOMIC_SNAPSHOT_AND_FORECASTS',
  '5_SETTLEMENT_SWEEP',
  '6_END_OF_CYCLE_AUDIT',
] as const);

export type Ee04CycleStepName = (typeof EE04_CYCLE_STEPS)[number];

export type Ee04CycleEventType =
  | 'PRE_CYCLE_AUDIT'
  | 'END_OF_CYCLE_AUDIT'
  | 'DEGENERACY_BREAKER_TRIP'
  | 'SETTLEMENT_CORRECTED_DOWNSTREAM'
  | 'SETTLEMENT_STALE'
  | 'PARTIAL_WRITE_VOIDED';

const DEFAULT_EE04_ACTOR = 'eventedge_ee04_runner';
const DEFAULT_PAPER_BANKROLL_USD = 10_000;

/**
 * Thrown when a concurrent EE-04 cycle is attempted while another cycle holds the single-flight lock.
 */
export class Ee04CycleLockError extends Error {
  public readonly code = 'EVENTEDGE_EE04_CYCLE_LOCKED' as const;
  public readonly lockKey: string;

  constructor(lockKey: string, detail?: string) {
    super(
      `EE-04 single-flight cycle lock is already held for "${lockKey}"${
        detail ? ` (${detail})` : ''
      }. Concurrent cycles are forbidden.`
    );
    this.name = 'Ee04CycleLockError';
    this.lockKey = lockKey;
  }
}

// In-process single-flight locks: file-backed DBs keyed by resolved path, in-memory DBs keyed by handle.
const activePathLocks = new Set<string>();
const activeMemoryDbLocks = new WeakSet<DatabaseSync>();

function resolveDatabaseFilePath(db: DatabaseSync): string | null {
  try {
    const rows = db.prepare(`PRAGMA database_list`).all() as unknown as Array<{
      name: string;
      file: string;
    }>;
    const main = rows.find((r) => r.name === 'main');
    if (main && typeof main.file === 'string' && main.file.trim().length > 0) {
      return path.resolve(main.file.trim());
    }
  } catch {
    // Fallback to in-memory WeakSet lock
  }
  return null;
}

interface AcquiredCycleLock {
  readonly lockKey: string;
  readonly release: () => void;
}

function acquireEe04SingleFlightLock(
  db: DatabaseSync,
  cycleId: string,
  explicitLockPath?: string
): AcquiredCycleLock {
  const dbFilePath = explicitLockPath ? path.resolve(explicitLockPath) : resolveDatabaseFilePath(db);

  if (dbFilePath) {
    const lockFilePath = `${dbFilePath}.ee04.lock`;
    if (activePathLocks.has(dbFilePath)) {
      throw new Ee04CycleLockError(dbFilePath, 'in-process cycle already running');
    }

    let fd: number;
    try {
      fd = fs.openSync(lockFilePath, 'wx');
      fs.writeSync(
        fd,
        JSON.stringify({ cycleId, pid: process.pid, acquiredAt: new Date().toISOString() })
      );
      fs.closeSync(fd);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') {
        throw new Ee04CycleLockError(lockFilePath, 'cross-process lockfile exists');
      }
      throw err;
    }

    activePathLocks.add(dbFilePath);
    let released = false;
    return {
      lockKey: dbFilePath,
      release: () => {
        if (released) return;
        released = true;
        activePathLocks.delete(dbFilePath);
        try {
          if (fs.existsSync(lockFilePath)) {
            fs.unlinkSync(lockFilePath);
          }
        } catch {
          // Best-effort cleanup
        }
      },
    };
  }

  if (activeMemoryDbLocks.has(db)) {
    throw new Ee04CycleLockError(':memory:', 'in-process cycle already running on this DB handle');
  }
  activeMemoryDbLocks.add(db);
  let released = false;
  return {
    lockKey: ':memory:',
    release: () => {
      if (released) return;
      released = true;
      activeMemoryDbLocks.delete(db);
    },
  };
}

function recordEe04CycleEvent(
  db: DatabaseSync,
  input: {
    readonly experimentId: string;
    readonly cycleId: string;
    readonly eventType: Ee04CycleEventType;
    readonly eventId?: string | null;
    readonly contractId?: string | null;
    readonly details: Record<string, unknown>;
    readonly recordedAt: string;
  }
): string {
  const eventRowId = `ee04ev_${crypto.randomUUID()}`;
  db.prepare(
    `INSERT INTO ee04_cycle_events (
      event_row_id, experiment_id, cycle_id, event_type,
      event_id, contract_id, details_json, recorded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    eventRowId,
    input.experimentId,
    input.cycleId,
    input.eventType,
    input.eventId ?? null,
    input.contractId ?? null,
    JSON.stringify(input.details),
    input.recordedAt
  );
  return eventRowId;
}

function checkLedgerTriggersIntegrity(db: DatabaseSync): {
  readonly ok: boolean;
  readonly missingTables: readonly string[];
} {
  const rows = db
    .prepare(`SELECT tbl_name, sql FROM sqlite_master WHERE type = 'trigger'`)
    .all() as unknown as Array<{ tbl_name: string; sql: string | null }>;

  const sqlByTable = new Map<string, string[]>();
  for (const row of rows) {
    if (!row.tbl_name || !row.sql) continue;
    const list = sqlByTable.get(row.tbl_name) ?? [];
    list.push(row.sql);
    sqlByTable.set(row.tbl_name, list);
  }

  const missing: string[] = [];
  for (const tableName of EVENTEDGE_LEDGER_TABLES) {
    const sqlList = sqlByTable.get(tableName) ?? [];
    const hasUpdate = sqlList.some(
      (sql) => /BEFORE\s+UPDATE/i.test(sql) && /RAISE\s*\(\s*ABORT/i.test(sql)
    );
    const hasDelete = sqlList.some(
      (sql) => /BEFORE\s+DELETE/i.test(sql) && /RAISE\s*\(\s*ABORT/i.test(sql)
    );
    if (!hasUpdate || !hasDelete) {
      missing.push(tableName);
    }
  }
  return Object.freeze({ ok: missing.length === 0, missingTables: Object.freeze(missing) });
}

function parseKalshiMarketOutcomeForEe04(
  market: KalshiRawMarket
): SettlementOutcomeCode | null {
  const rawResult = typeof market.result === 'string' ? market.result.trim().toLowerCase() : '';
  const rawStatus = typeof market.status === 'string' ? market.status.trim().toLowerCase() : '';

  if (rawResult === 'yes' || rawResult === 'all_yes') return 'YES';
  if (rawResult === 'no' || rawResult === 'all_no') return 'NO';
  if (rawResult === 'void' || rawResult === 'voided') return 'VOID';
  if (rawResult === 'cancelled' || rawResult === 'canceled') return 'CANCELLED';
  if (rawStatus === 'void' || rawStatus === 'voided') return 'VOID';
  if (rawStatus === 'cancelled' || rawStatus === 'canceled') return 'CANCELLED';

  const isSettledStatus =
    rawStatus === 'settled' ||
    rawStatus === 'finalized' ||
    rawStatus === 'determined' ||
    rawStatus === 'resolved';
  if (
    isSettledStatus &&
    typeof market.settlement_value === 'number' &&
    Number.isFinite(market.settlement_value)
  ) {
    if (market.settlement_value === 100 || market.settlement_value === 1) return 'YES';
    if (market.settlement_value === 0) return 'NO';
  }
  return null;
}

function getLatestRuleVersionIdForMarket(db: DatabaseSync, marketId: string): string | null {
  const row = db
    .prepare(
      `SELECT rule_version_id
       FROM settlement_rule_versions
       WHERE market_ticker = ?
       ORDER BY version_number DESC, rowid DESC
       LIMIT 1`
    )
    .get(marketId) as { rule_version_id: string } | undefined;
  return row ? row.rule_version_id : null;
}

function getLatestMarketSnapshotMeta(
  db: DatabaseSync,
  marketId: string
): {
  readonly eventTicker: string;
  readonly closeTimeUtc: string | null;
  readonly expirationTimeUtc: string | null;
  readonly expectedExpirationTimeUtc: string | null;
} | null {
  const row = db
    .prepare(
      `SELECT event_ticker, close_time_utc, expiration_time_utc, raw_payload_json
       FROM market_snapshots
       WHERE market_ticker = ?
       ORDER BY captured_at DESC, rowid DESC
       LIMIT 1`
    )
    .get(marketId) as
    | {
        event_ticker: string;
        close_time_utc: string | null;
        expiration_time_utc: string | null;
        raw_payload_json: string | null;
      }
    | undefined;
  if (!row) return null;

  let expectedExpirationTimeUtc: string | null = null;
  if (typeof row.raw_payload_json === 'string' && row.raw_payload_json.length > 0) {
    try {
      const parsed = JSON.parse(row.raw_payload_json) as {
        market?: Record<string, unknown> | null;
      };
      const rawExpected =
        parsed?.market?.expected_expiration_time ?? parsed?.market?.expected_settlement_time;
      if (typeof rawExpected === 'string' && Number.isFinite(Date.parse(rawExpected))) {
        expectedExpirationTimeUtc = new Date(Date.parse(rawExpected)).toISOString();
      }
    } catch {
      // Ignore malformed raw payload
    }
  }

  return {
    eventTicker: row.event_ticker,
    closeTimeUtc: row.close_time_utc,
    expirationTimeUtc: row.expiration_time_utc,
    expectedExpirationTimeUtc,
  };
}

function snapshotHasSettlementSources(snapshot: NormalizedMarketSnapshot): boolean {
  if (
    typeof snapshot.settlementSourceName === 'string' &&
    snapshot.settlementSourceName.trim().length > 0
  ) {
    return true;
  }
  try {
    const parsed = JSON.parse(snapshot.rawPayloadJson) as {
      market?: KalshiRawMarket;
      event?: KalshiRawEvent | null;
    };
    const checkList = (list: unknown): boolean =>
      Array.isArray(list) &&
      list.some(
        (entry) =>
          entry &&
          typeof entry === 'object' &&
          typeof (entry as { name?: unknown }).name === 'string' &&
          ((entry as { name: string }).name).trim().length > 0
      );
    if (checkList(parsed?.market?.settlement_sources)) return true;
    if (checkList(parsed?.event?.settlement_sources)) return true;
  } catch {
    // Ignore
  }
  return false;
}

/**
 * Audits `probability_forecasts` for any incomplete stage triplet (partial write) on `experimentId`.
 * Any partial write is voided in full via appended superseding `ABSTAINED` rows inside a single
 * transaction and logged as `PARTIAL_WRITE_VOIDED`.
 */
function auditAndRecoverPartialWrites(
  db: DatabaseSync,
  experimentId: string,
  cycleId: string,
  asOf: string
): readonly string[] {
  const allRows = getForecastsForExperiment(db, experimentId);
  const supersededIds = new Set<string>();
  for (const r of allRows) {
    if (typeof r.supersedesForecastId === 'string' && r.supersedesForecastId.trim().length > 0) {
      supersededIds.add(r.supersedesForecastId.trim());
    }
  }

  const activeByMarket = new Map<string, ForecastRecord[]>();
  for (const r of allRows) {
    if (r.forecastStage === 'p_calibrated') continue;
    if (supersededIds.has(r.forecastId)) continue;
    const list = activeByMarket.get(r.marketId) ?? [];
    list.push(r as ForecastRecord);
    activeByMarket.set(r.marketId, list);
  }

  const voidedMarkets: string[] = [];
  for (const [marketId, activeRows] of activeByMarket.entries()) {
    const hasBase = activeRows.some((r) => r.forecastStage === 'p_base');
    const hasQuant = activeRows.some((r) => r.forecastStage === 'p_quant');
    const hasEnsemble = activeRows.some((r) => r.forecastStage === 'p_ensemble');
    const hasNumericActive = activeRows.some((r) => r.status === 'FORECAST');

    if (!(hasBase && hasQuant && hasEnsemble) && hasNumericActive) {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const row of activeRows) {
          if (row.status === 'FORECAST') {
            const voided = buildSupersededAbstainedForecast({
              original: row,
              reasonCode: 'MISSING_FEATURE',
              reasonDetail:
                'Pre-cycle audit detected partial forecast write without complete (p_base, p_quant, p_ensemble) triplet; voided in full.',
              supersededAt: asOf,
              extraFeatureMetadata: { partialWriteRecovery: true, cycleId },
            });
            saveForecast(db, voided);
          }
        }
        recordEe04CycleEvent(db, {
          experimentId,
          cycleId,
          eventType: 'PARTIAL_WRITE_VOIDED',
          eventId: activeRows[0]?.eventId ?? null,
          contractId: marketId,
          details: {
            marketId,
            activeStagesFound: activeRows.map((r) => r.forecastStage),
          },
          recordedAt: asOf,
        });
        db.exec('COMMIT');
        voidedMarkets.push(marketId);
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
    }
  }

  return Object.freeze(voidedMarkets);
}

export interface Ee04CycleFixtures {
  /** Historical settled markets for Step 1 ingest (zero live network). */
  readonly settledMarkets?: readonly KalshiRawMarket[];
  /** Open events for Step 2 discovery (zero live network). */
  readonly openEvents?: readonly KalshiRawEvent[];
  /** Optional standalone open markets for Step 2 discovery. */
  readonly openStandaloneMarkets?: readonly KalshiRawMarket[];
  /** Optional series list for targeted prefix resolution in Step 2 discovery. */
  readonly series?: readonly KalshiRawSeries[];
  /** Optional per-series open events keyed by series_ticker. */
  readonly eventsBySeries?: Readonly<Record<string, readonly KalshiRawEvent[]>>;
  /** Optional per-ticker payloads for Step 5 settlement sweep (`GET /markets/{ticker}`). */
  readonly marketByTicker?: Readonly<Record<string, KalshiRawMarket>>;
  /** Optional custom fetch override. */
  readonly fetchFn?: typeof fetch;
}

export interface RunEe04CycleInput {
  readonly experimentId?: string;
  readonly mode?: EventEdgeMode | string;
  readonly asOf: string;
  readonly config?: EventEdgeConfig;
  readonly env?: Record<string, string | undefined>;
  readonly settledCash?: number;
  readonly fixtures?: Ee04CycleFixtures;
  readonly clientOptions?: KalshiPublicClientOptions;
  readonly historicalClientOptions?: KalshiSettledMarketsOptions;
  readonly codeCommitHash?: string;
  readonly actor?: string;
  /** Optional explicit lockfile base path override (defaults to DB file path when file-backed). */
  readonly lockBasePath?: string;
  /**
   * Optional test hook invoked right after acquiring the single-flight lock (before Step 0)
   * to allow deterministic concurrency-lock testing without flaky timers.
   */
  readonly onLockAcquired?: () => Promise<void> | void;
  /**
   * Optional quant stage evaluator override (strictly for unit-testing breaker/cascade scenarios;
   * production calls always omit this and use frozen `evaluateEe04Quant`).
   */
  readonly quantEvaluatorOverride?: (params: {
    readonly experimentId: string;
    readonly context: Ee04MarketSnapshotContext;
    readonly historical: PointInTimeHistoricalResolution;
    readonly config: EventEdgeConfig;
    readonly forecastTimestamp: string;
    readonly codeCommitHash?: string;
  }) => Ee04QuantEvaluation;
}

export interface Ee04AuditSummary {
  readonly phase: 'PRE_CYCLE' | 'END_OF_CYCLE';
  readonly eventRowId: string;
  readonly triggersIntegrityOk: boolean;
  readonly missingTriggerTables: readonly string[];
  readonly partialWriteVoidedMarkets: readonly string[];
  readonly voidedWithSettlementViolationCount: number;
  readonly totalForecastRows: number;
  readonly totalSettlementRows: number;
  readonly totalHistoricalOutcomeRows: number;
}

export interface Ee04SettlementSweepResult {
  readonly advancedToSettlementPending: readonly string[];
  readonly settledBinaryMarkets: readonly string[];
  readonly voidedBeforeSettlementMarkets: readonly string[];
  readonly downstreamCorrectionFlaggedMarkets: readonly string[];
  readonly staleSettlementFlaggedMarkets: readonly string[];
}

export type Ee04MarketOutcomeStatus =
  | 'DISCOVERY_FILTERED'
  | 'AUDIT_REJECTED'
  | 'ALREADY_ATTEMPTED'
  | 'FORECASTED'
  | 'ABSTAINED'
  | 'DEGENERACY_VOIDED'
  | 'SETTLED'
  | 'VOIDED_BEFORE_SETTLEMENT'
  | 'TERMINAL_STATE';

export interface Ee04MarketOutcome {
  readonly marketId: string;
  readonly eventId: string;
  readonly eventFamilyId: string;
  readonly lifecycleState: ContractLifecycleState | null;
  readonly status: Ee04MarketOutcomeStatus;
  readonly reasonCodes: readonly string[];
  readonly pBaseStatus: 'FORECAST' | 'ABSTAINED' | null;
  readonly pQuantStatus: 'FORECAST' | 'ABSTAINED' | null;
  readonly pEnsembleStatus: 'FORECAST' | 'ABSTAINED' | null;
  readonly pBaseProbability: number | null;
  readonly pQuantProbability: number | null;
  readonly pEnsembleProbability: number | null;
  readonly discoverySource?: DiscoverySource;
  readonly dateSource?: EventDateSource;
}

export interface Ee04CycleReport {
  readonly cycleId: string;
  readonly experimentId: string;
  readonly mode: 'OBSERVE';
  readonly asOf: string;
  readonly configHash: string;
  readonly stepOrder: readonly Ee04CycleStepName[];
  readonly preCycleAudit: Ee04AuditSummary;
  readonly historicalIngest: IngestHistoricalOutcomesResult;
  readonly discovery: {
    readonly fetchedCount: number;
    readonly scannedCount: number;
    readonly filteredOutCount: number;
    readonly approvedCount: number;
    readonly rejectedCount: number;
    readonly frozenSnapshotCount: number;
  };
  readonly forecasting: {
    readonly evaluatedCount: number;
    readonly forecastedCount: number;
    readonly abstainedCount: number;
    readonly skippedAlreadyAttemptedCount: number;
    readonly degeneracyGroupsTripped: readonly QuantDegeneracyGroup[];
    readonly degeneracyVoidedMarketCount: number;
  };
  readonly settlementSweep: Ee04SettlementSweepResult;
  readonly endOfCycleAudit: Ee04AuditSummary;
  readonly marketOutcomes: readonly Ee04MarketOutcome[];
  readonly dashboard: EventEdgeDashboard;
}

function buildFixtureFetch(fixtures: Ee04CycleFixtures): typeof fetch {
  if (fixtures.fetchFn) return fixtures.fetchFn;

  const tickerLookup = new Map<string, KalshiRawMarket>();
  const addEvents = (events?: readonly KalshiRawEvent[]) => {
    if (!events) return;
    for (const ev of events) {
      if (Array.isArray(ev.markets)) {
        for (const m of ev.markets) {
          if (m && typeof m.ticker === 'string' && m.ticker) {
            tickerLookup.set(m.ticker, {
              ...m,
              event_ticker: m.event_ticker ?? ev.event_ticker,
              series_ticker: m.series_ticker ?? ev.series_ticker,
              category: m.category ?? ev.category,
            });
          }
        }
      }
    }
  };
  addEvents(fixtures.openEvents);
  if (fixtures.eventsBySeries) {
    for (const list of Object.values(fixtures.eventsBySeries)) {
      addEvents(list);
    }
  }
  for (const m of fixtures.openStandaloneMarkets ?? []) {
    if (m && typeof m.ticker === 'string' && m.ticker) {
      tickerLookup.set(m.ticker, m);
    }
  }
  if (fixtures.marketByTicker) {
    for (const [ticker, m] of Object.entries(fixtures.marketByTicker)) {
      tickerLookup.set(ticker, m);
    }
  }

  return async (input: RequestInfo | URL): Promise<Response> => {
    const urlStr =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(urlStr);

    if (parsed.pathname.endsWith('/series')) {
      return new Response(
        JSON.stringify({ series: fixtures.series ?? [], cursor: '' }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (parsed.pathname.endsWith('/events')) {
      const seriesTicker = parsed.searchParams.get('series_ticker');
      if (seriesTicker) {
        const matched = fixtures.eventsBySeries?.[seriesTicker] ?? [];
        return new Response(JSON.stringify({ events: matched, cursor: '' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({ events: fixtures.openEvents ?? [], cursor: '' }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    const singleMarketMatch = parsed.pathname.match(/\/markets\/([^/]+)$/);
    if (singleMarketMatch && singleMarketMatch[1]) {
      const ticker = decodeURIComponent(singleMarketMatch[1]);
      const found = fixtures.marketByTicker?.[ticker] ?? tickerLookup.get(ticker);
      if (found) {
        return new Response(JSON.stringify({ market: found }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: `Market not found: ${ticker}` }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (parsed.pathname.endsWith('/markets')) {
      const status = parsed.searchParams.get('status');
      if (status === 'settled') {
        const seriesTicker = parsed.searchParams.get('series_ticker');
        const allSettled = fixtures.settledMarkets ?? [];
        const filtered = seriesTicker
          ? allSettled.filter(
              (m) =>
                (m.series_ticker ?? '').toUpperCase() === seriesTicker.toUpperCase() ||
                (m.event_ticker ?? '').toUpperCase().startsWith(seriesTicker.toUpperCase())
            )
          : allSettled;
        return new Response(JSON.stringify({ markets: filtered, cursor: '' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({ markets: fixtures.openStandaloneMarkets ?? [], cursor: '' }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    return new Response(JSON.stringify({ error: `Unhandled fixture URL: ${urlStr}` }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  };
}

/**
 * Step (5) Settlement Sweep (exported for both cycle integration and focused verification):
 * - Conditional `ACTIVE -> SETTLEMENT_PENDING` strictly ONLY from `ACTIVE`.
 * - Enforces `settlements.contract_id` uniqueness.
 * - If Kalshi voids/cancels a market BEFORE a settlement is written: transitions to `VOIDED`
 *   and NEVER writes a `settlements` row (never settled or sampled).
 * - If a settlement row ALREADY exists and Kalshi later reports a different outcome:
 *   NEVER edits the immutable `settlements` row; appends a `SETTLEMENT_CORRECTED_DOWNSTREAM`
 *   record to `ee04_cycle_events`.
 * - If a contract remains in `SETTLEMENT_PENDING` beyond its expected settlement window
 *   (`expected_expiration_time` / `expiration_time_utc` / `close_time_utc` + settlement grace window,
 *   defaulting to `DEFAULT_SETTLEMENT_STALE_GRACE_HOURS = 48h`): flags `SETTLEMENT_STALE` in
 *   `contract_lifecycle_history` (flag only, NO state change) and logs `SETTLEMENT_STALE` in
 *   `ee04_cycle_events`.
 */
export async function runEe04SettlementSweep(
  db: DatabaseSync,
  params: {
    readonly experimentId: string;
    readonly cycleId: string;
    readonly asOf: string;
    readonly actor?: string;
    readonly clientOptions?: KalshiPublicClientOptions;
    readonly marketByTicker?: Readonly<Record<string, KalshiRawMarket>>;
    /** Optional settlement grace window in hours (defaults to `DEFAULT_SETTLEMENT_STALE_GRACE_HOURS = 48`). */
    readonly settlementGraceWindowHours?: number;
  }
): Promise<Ee04SettlementSweepResult> {
  const actor = params.actor?.trim() || DEFAULT_EE04_ACTOR;
  const asOfMs = Date.parse(params.asOf);
  if (!Number.isFinite(asOfMs)) {
    throw new Error(`Invalid asOf timestamp "${params.asOf}".`);
  }
  const graceWindowHours =
    typeof params.settlementGraceWindowHours === 'number' &&
    Number.isFinite(params.settlementGraceWindowHours) &&
    params.settlementGraceWindowHours >= 0
      ? params.settlementGraceWindowHours
      : DEFAULT_SETTLEMENT_STALE_GRACE_HOURS;
  const graceWindowMs = graceWindowHours * 60 * 60 * 1000;

  const advancedToSettlementPending: string[] = [];
  const settledBinaryMarkets: string[] = [];
  const voidedBeforeSettlementMarkets: string[] = [];
  const downstreamCorrectionFlaggedMarkets: string[] = [];
  const staleSettlementFlaggedMarkets: string[] = [];

  const lookupMarket = async (ticker: string): Promise<KalshiRawMarket | null> => {
    if (params.marketByTicker && params.marketByTicker[ticker]) {
      return params.marketByTicker[ticker];
    }
    try {
      const res = await fetchPublicKalshiMarketByTicker(ticker, params.clientOptions);
      return res.market;
    } catch {
      return null;
    }
  };

  // 5a. Conditional ACTIVE -> SETTLEMENT_PENDING only from ACTIVE (when close_time <= asOf)
  const activeContracts = listContractsInLifecycleStates(db, ['ACTIVE']);
  for (const contract of activeContracts) {
    const meta = getLatestMarketSnapshotMeta(db, contract.marketId);
    const closeIso = meta?.closeTimeUtc ?? meta?.expirationTimeUtc ?? null;
    const closeMs = closeIso ? Date.parse(closeIso) : Number.NaN;
    if (Number.isFinite(closeMs) && closeMs <= asOfMs) {
      const transitioned = conditionalTransitionActiveToSettlementPending(db, {
        marketId: contract.marketId,
        reason: 'CLOSE_TIME_PASSED',
        actor,
        ruleVersionId: contract.ruleVersionId,
        transitionedAt: params.asOf,
      });
      if (transitioned) {
        advancedToSettlementPending.push(contract.marketId);
      }
    }
  }

  // 5b. Inspect ACTIVE (for early voiding before close), SETTLEMENT_PENDING, and RESOLVED (for downstream corrections)
  const sweepCandidates = listContractsInLifecycleStates(db, [
    'ACTIVE',
    'SETTLEMENT_PENDING',
    'RESOLVED',
  ]);

  for (const contract of sweepCandidates) {
    const marketId = contract.marketId;
    const currentState = getContractLifecycleState(db, marketId);
    if (!currentState) continue;

    const existingSettlement = db
      .prepare(
        `SELECT settlement_id, outcome, settled_at
         FROM settlements
         WHERE contract_id = ? OR market_ticker = ?
         ORDER BY rowid DESC
         LIMIT 1`
      )
      .get(marketId, marketId) as
      | { settlement_id: string; outcome: SettlementOutcomeCode; settled_at: string }
      | undefined;

    const liveMarket = await lookupMarket(marketId);
    if (!liveMarket) continue;

    const reportedOutcome = parseKalshiMarketOutcomeForEe04(liveMarket);
    if (!reportedOutcome) continue;

    const settledAt =
      (typeof liveMarket.settlement_ts === 'string' &&
      Number.isFinite(Date.parse(liveMarket.settlement_ts))
        ? new Date(Date.parse(liveMarket.settlement_ts)).toISOString()
        : null) ?? params.asOf;

    // Case 1: Settlement ALREADY written -> immutable; flag downstream correction if Kalshi disagrees
    if (existingSettlement) {
      if (existingSettlement.outcome !== reportedOutcome) {
        const alreadyFlagged = db
          .prepare(
            `SELECT 1 AS found
             FROM ee04_cycle_events
             WHERE experiment_id = ?
               AND event_type = 'SETTLEMENT_CORRECTED_DOWNSTREAM'
               AND contract_id = ?
               AND json_extract(details_json, '$.originalOutcome') = ?
               AND json_extract(details_json, '$.kalshiReportedOutcome') = ?
             LIMIT 1`
          )
          .get(
            params.experimentId,
            marketId,
            existingSettlement.outcome,
            reportedOutcome
          ) as { found: number } | undefined;

        if (!alreadyFlagged) {
          recordEe04CycleEvent(db, {
            experimentId: params.experimentId,
            cycleId: params.cycleId,
            eventType: 'SETTLEMENT_CORRECTED_DOWNSTREAM',
            eventId: liveMarket.event_ticker ?? null,
            contractId: marketId,
            details: {
              contractId: marketId,
              originalSettlementId: existingSettlement.settlement_id,
              originalOutcome: existingSettlement.outcome,
              kalshiReportedOutcome: reportedOutcome,
              observedAt: params.asOf,
            },
            recordedAt: params.asOf,
          });
        }
        downstreamCorrectionFlaggedMarkets.push(marketId);
      }
      continue;
    }

    // Case 2: Kalshi VOID / CANCELLED BEFORE any settlement is written -> VOIDED, NO settlements row!
    if (reportedOutcome === 'VOID' || reportedOutcome === 'CANCELLED') {
      if (currentState === 'ACTIVE' || currentState === 'SETTLEMENT_PENDING') {
        transitionContractLifecycle(db, {
          marketId,
          toState: 'VOIDED',
          reason: `KALSHI_${reportedOutcome}_BEFORE_SETTLEMENT`,
          actor,
          ruleVersionId: contract.ruleVersionId,
          transitionedAt: settledAt,
        });
        voidedBeforeSettlementMarkets.push(marketId);
      }
      continue;
    }

    // Case 3: Binary YES/NO settlement on SETTLEMENT_PENDING (or ACTIVE with passed close/settled API)
    if (currentState === 'ACTIVE') {
      const transitioned = conditionalTransitionActiveToSettlementPending(db, {
        marketId,
        reason: 'KALSHI_SETTLEMENT_REPORTED',
        actor,
        ruleVersionId: contract.ruleVersionId,
        transitionedAt: settledAt,
      });
      if (transitioned) {
        advancedToSettlementPending.push(marketId);
      }
    }

    const stateBeforeSettle = getContractLifecycleState(db, marketId);
    if (stateBeforeSettle === 'SETTLEMENT_PENDING') {
      const meta = getLatestMarketSnapshotMeta(db, marketId);
      const eventTicker =
        (typeof liveMarket.event_ticker === 'string' && liveMarket.event_ticker.trim()) ||
        meta?.eventTicker ||
        marketId;

      recordContractSettlement(db, {
        marketId,
        eventTicker,
        outcome: reportedOutcome,
        settledAt,
        rawSettlementJson: JSON.stringify({
          source: 'kalshi_public_ee04_settlement_sweep',
          cycleId: params.cycleId,
          market: liveMarket,
        }),
        actor,
        ruleVersionId: contract.ruleVersionId,
      });
      settledBinaryMarkets.push(marketId);
    }
  }

  // 5c. Flag SETTLEMENT_STALE on any contract still SETTLEMENT_PENDING beyond its expected
  //     settlement window (expected_expiration_time / expiration_time / close_time + grace window).
  //     Flag only: contract remains in SETTLEMENT_PENDING (no state change).
  const remainingPendingContracts = listContractsInLifecycleStates(db, ['SETTLEMENT_PENDING']);
  for (const contract of remainingPendingContracts) {
    const marketId = contract.marketId;
    const meta = getLatestMarketSnapshotMeta(db, marketId);

    const closeMs = meta?.closeTimeUtc ? Date.parse(meta.closeTimeUtc) : Number.NaN;
    const expMs = meta?.expirationTimeUtc ? Date.parse(meta.expirationTimeUtc) : Number.NaN;
    const expectedExpMs = meta?.expectedExpirationTimeUtc
      ? Date.parse(meta.expectedExpirationTimeUtc)
      : Number.NaN;

    // Anchor: explicit expected_expiration_time/expected_settlement_time, else expiration_time_utc
    // (when valid and >= close_time_utc or close_time_utc missing), else close_time_utc, else
    // the timestamp the contract entered SETTLEMENT_PENDING.
    let expectedAnchorMs = Number.NaN;
    let anchorSource = 'transitioned_at';
    if (Number.isFinite(expectedExpMs)) {
      expectedAnchorMs = expectedExpMs;
      anchorSource = 'expected_expiration_time';
    } else if (Number.isFinite(expMs) && (!Number.isFinite(closeMs) || expMs >= closeMs)) {
      expectedAnchorMs = expMs;
      anchorSource = 'expiration_time_utc';
    } else if (Number.isFinite(closeMs)) {
      expectedAnchorMs = closeMs;
      anchorSource = 'close_time_utc';
    } else {
      const enteredMs = Date.parse(contract.transitionedAt);
      if (Number.isFinite(enteredMs)) {
        expectedAnchorMs = enteredMs;
        anchorSource = 'settlement_pending_entered_at';
      }
    }

    if (!Number.isFinite(expectedAnchorMs)) {
      continue;
    }

    const expectedDeadlineMs = expectedAnchorMs + graceWindowMs;
    if (asOfMs > expectedDeadlineMs) {
      const flagResult = flagContractSettlementStale(db, {
        marketId,
        actor,
        ruleVersionId: contract.ruleVersionId,
        flaggedAt: params.asOf,
      });
      if (flagResult) {
        staleSettlementFlaggedMarkets.push(marketId);

        const alreadyLogged = db
          .prepare(
            `SELECT 1 AS found
             FROM ee04_cycle_events
             WHERE experiment_id = ?
               AND event_type = 'SETTLEMENT_STALE'
               AND contract_id = ?
             LIMIT 1`
          )
          .get(params.experimentId, marketId) as { found: number } | undefined;

        if (!alreadyLogged) {
          recordEe04CycleEvent(db, {
            experimentId: params.experimentId,
            cycleId: params.cycleId,
            eventType: 'SETTLEMENT_STALE',
            eventId: meta?.eventTicker ?? null,
            contractId: marketId,
            details: {
              contractId: marketId,
              lifecycleState: 'SETTLEMENT_PENDING',
              anchorSource,
              expectedAnchorUtc: new Date(expectedAnchorMs).toISOString(),
              graceWindowHours,
              expectedDeadlineUtc: new Date(expectedDeadlineMs).toISOString(),
              observedAt: params.asOf,
            },
            recordedAt: params.asOf,
          });
        }
      }
    }
  }

  return Object.freeze({
    advancedToSettlementPending: Object.freeze(advancedToSettlementPending),
    settledBinaryMarkets: Object.freeze(settledBinaryMarkets),
    voidedBeforeSettlementMarkets: Object.freeze(voidedBeforeSettlementMarkets),
    downstreamCorrectionFlaggedMarkets: Object.freeze(downstreamCorrectionFlaggedMarkets),
    staleSettlementFlaggedMarkets: Object.freeze(staleSettlementFlaggedMarkets),
  });
}

function runLedgerAuditSnapshot(
  db: DatabaseSync,
  phase: 'PRE_CYCLE' | 'END_OF_CYCLE',
  experimentId: string,
  cycleId: string,
  asOf: string,
  partialWriteVoidedMarkets: readonly string[]
): Ee04AuditSummary {
  const triggerCheck = checkLedgerTriggersIntegrity(db);
  const totalForecastRows = Number(
    (
      db
        .prepare(`SELECT COUNT(*) AS cnt FROM probability_forecasts WHERE experiment_id = ?`)
        .get(experimentId) as { cnt: number }
    )?.cnt ?? 0
  );
  const totalSettlementRows = Number(
    (db.prepare(`SELECT COUNT(*) AS cnt FROM settlements`).get() as { cnt: number })?.cnt ?? 0
  );
  const totalHistoricalOutcomeRows = Number(
    (
      db.prepare(`SELECT COUNT(*) AS cnt FROM historical_family_outcomes`).get() as { cnt: number }
    )?.cnt ?? 0
  );

  // Verify zero VOIDED contracts have a row in settlements
  const voidedWithSettlementViolationCount = Number(
    (
      db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM contract_lifecycle_history l
           INNER JOIN (
             SELECT market_id, MAX(rowid) AS max_rowid
             FROM contract_lifecycle_history
             GROUP BY market_id
           ) latest ON latest.market_id = l.market_id AND latest.max_rowid = l.rowid
           INNER JOIN settlements s ON s.market_ticker = l.market_id
           WHERE l.to_state = 'VOIDED'`
        )
        .get() as { cnt: number }
    )?.cnt ?? 0
  );

  const eventRowId = recordEe04CycleEvent(db, {
    experimentId,
    cycleId,
    eventType: phase === 'PRE_CYCLE' ? 'PRE_CYCLE_AUDIT' : 'END_OF_CYCLE_AUDIT',
    details: {
      phase,
      triggersIntegrityOk: triggerCheck.ok,
      missingTriggerTables: triggerCheck.missingTables,
      partialWriteVoidedMarkets,
      voidedWithSettlementViolationCount,
      totalForecastRows,
      totalSettlementRows,
      totalHistoricalOutcomeRows,
    },
    recordedAt: asOf,
  });

  return Object.freeze({
    phase,
    eventRowId,
    triggersIntegrityOk: triggerCheck.ok,
    missingTriggerTables: triggerCheck.missingTables,
    partialWriteVoidedMarkets: Object.freeze([...partialWriteVoidedMarkets]),
    voidedWithSettlementViolationCount,
    totalForecastRows,
    totalSettlementRows,
    totalHistoricalOutcomeRows,
  });
}

/**
 * Executes one complete `EE-V1-BASERATE-04` ("EE-04") cycle in `OBSERVE` mode under a
 * single-flight cycle lock with strictly ordered steps:
 *   (0) pre-cycle ledger audit (including partial-write voiding)
 *   (1) historical ingest into append-only `historical_family_outcomes`
 *   (2) market discovery & resolution audit
 *   (3) snapshot freeze (with frozen per-event lexicographic ticker lists)
 *   (4) stage forecasts (`p_base`, `p_quant`) + strict 50/50 `p_ensemble` written WITH frozen
 *       snapshots in a SINGLE atomic SQLite transaction (enforcing one-attempt rule and
 *       anti-degeneracy breaker supersession + ensemble cascade inside the same transaction)
 *   (5) settlement sweep (conditional `ACTIVE -> SETTLEMENT_PENDING`, unique `contract_id`,
 *       void-before-settlement -> `VOIDED` with zero `settlements` row, immutable settlement +
 *       `SETTLEMENT_CORRECTED_DOWNSTREAM` flag on later Kalshi corrections)
 *   (6) end-of-cycle audit + EE-07 dashboard assembly.
 *
 * LIVE mode is hard-disabled.
 */
export async function runEe04Cycle(
  db: DatabaseSync,
  input: RunEe04CycleInput
): Promise<Ee04CycleReport> {
  assertLedgerNotWiped('runEe04Cycle');

  const requestedMode = input.mode ?? EE04_FROZEN_SPEC.runMode;
  const nonLiveMode = assertNonLiveMode(requestedMode, 'ee04Runner.runEe04Cycle');
  if (nonLiveMode !== 'OBSERVE') {
    throw new PaperRunnerModeError(
      nonLiveMode,
      'EE-V1-BASERATE-04 strictly permits OBSERVE mode only'
    );
  }

  const experimentId = input.experimentId?.trim() || FOURTH_EXPERIMENT_ID;
  const asOf = input.asOf?.trim() ?? '';
  const asOfMs = Date.parse(asOf);
  if (!Number.isFinite(asOfMs)) {
    throw new Error(`Invalid asOf timestamp "${input.asOf}". Expected ISO-8601 UTC timestamp.`);
  }
  const actor = input.actor?.trim() || DEFAULT_EE04_ACTOR;
  const settledCash = input.settledCash ?? DEFAULT_PAPER_BANKROLL_USD;

  const config =
    input.config ?? createFourthExperimentConfig({ mode: 'OBSERVE', env: input.env ?? process.env });
  const configNonLive = assertNonLiveMode(config.mode, 'ee04Runner.config');
  if (config.liveEnabled !== false) {
    throw new EventEdgeLiveModeDisabledError('ee04Runner.config#liveEnabled');
  }
  if (configNonLive !== 'OBSERVE') {
    throw new PaperRunnerModeError(configNonLive, 'EE-04 config.mode must be OBSERVE');
  }

  const experiment = getExperiment(db, experimentId);
  if (!experiment) {
    throw new ExperimentNotFoundError(experimentId);
  }
  const currentConfigHash = computeEventEdgeConfigHash(config);
  if (currentConfigHash !== experiment.configHash) {
    throw new FrozenConfigMismatchError(experimentId, experiment.configHash, currentConfigHash);
  }

  const cycleId = `ee04cyc_${crypto.randomUUID()}`;
  const lock = acquireEe04SingleFlightLock(db, cycleId, input.lockBasePath);

  try {
    if (input.onLockAcquired) {
      await input.onLockAcquired();
    }

    const stepOrder: Ee04CycleStepName[] = [];

    // -----------------------------------------------------------------------
    // Step (0): Pre-cycle ledger audit
    // -----------------------------------------------------------------------
    stepOrder.push('0_PRE_CYCLE_AUDIT');
    const partialWriteVoided = auditAndRecoverPartialWrites(db, experimentId, cycleId, asOf);
    const preCycleAudit = runLedgerAuditSnapshot(
      db,
      'PRE_CYCLE',
      experimentId,
      cycleId,
      asOf,
      partialWriteVoided
    );
    if (!preCycleAudit.triggersIntegrityOk) {
      throw new Error(
        `Pre-cycle ledger audit failed: missing immutability triggers on [${preCycleAudit.missingTriggerTables.join(', ')}].`
      );
    }

    const usedFixtures = input.fixtures !== undefined;
    const effectiveClientOptions: KalshiPublicClientOptions = usedFixtures
      ? {
          fetchFn: buildFixtureFetch(input.fixtures!),
          rateLimitDelayMs: 0,
          ...input.clientOptions,
        }
      : {
          maxPagesPerEndpoint: config.discovery.maxPagesPerEndpoint,
          pageLimit: config.discovery.pageLimit,
          rateLimitDelayMs: config.discovery.rateLimitDelayMs,
          ...input.clientOptions,
        };

    // -----------------------------------------------------------------------
    // Step (1): Historical ingest (append-only historical_family_outcomes)
    // -----------------------------------------------------------------------
    stepOrder.push('1_HISTORICAL_INGEST');
    const historicalIngest = await ingestHistoricalFamilyOutcomes(db, {
      settledMarkets: input.fixtures?.settledMarkets,
      clientOptions:
        input.fixtures?.settledMarkets === undefined
          ? {
              ...effectiveClientOptions,
              targetSeriesPrefixes: config.discovery.targetSeriesPrefixes,
              targetSeriesTickers: config.discovery.targetSeriesTickers,
              ...input.historicalClientOptions,
            }
          : undefined,
      ingestedAt: asOf,
      eventFamilyDerivationVersion: config.forecasting.eventFamilyDerivationVersion,
    });

    // -----------------------------------------------------------------------
    // Step (2): Market discovery & resolution audit
    // -----------------------------------------------------------------------
    stepOrder.push('2_MARKET_DISCOVERY');
    const catalog = await fetchPublicOpenKalshiCatalog({
      ...effectiveClientOptions,
      targetSeriesPrefixes: config.discovery.targetSeriesPrefixes,
      targetSeriesTickers: config.discovery.targetSeriesTickers,
      targetedOnly: config.discovery.targetedOnly,
    });

    const candidateSnapshots = catalog.markets.map(({ market, event, discoverySource }) =>
      normalizeKalshiMarketToSnapshot(market, event, asOf, { discoverySource })
    );
    const scanResult = scanMarkets(candidateSnapshots, config.discovery, asOfMs);

    // Optional single-market settlement-source enrichment in live (non-fixture) mode
    const enrichedScanned: NormalizedMarketSnapshot[] = [];
    for (const snap of scanResult.matched) {
      const state = getContractLifecycleState(db, snap.marketTicker);
      const needsAudit = state === null || state === 'DISCOVERED' || state === 'AUDIT_PENDING';
      if (
        !usedFixtures &&
        needsAudit &&
        (snap.discoverySource === 'TARGETED' || snap.discoverySource === 'BOTH') &&
        !snapshotHasSettlementSources(snap)
      ) {
        try {
          const fetched = await fetchPublicKalshiMarketByTicker(
            snap.marketTicker,
            effectiveClientOptions
          );
          if (fetched.market) {
            enrichedScanned.push(mergeEnrichedKalshiMarketIntoSnapshot(snap, fetched.market, asOf));
            continue;
          }
        } catch {
          // Fall through with original snapshot
        }
      }
      enrichedScanned.push(snap);
    }

    const outcomesByMarket = new Map<string, Ee04MarketOutcome>();
    for (const excluded of scanResult.excluded) {
      const mId = excluded.snapshot.marketTicker;
      const eId = excluded.snapshot.eventTicker;
      const fam = deriveEventFamilyId(
        eId,
        config.forecasting.eventFamilyDerivationVersion
      ).eventFamilyId;
      outcomesByMarket.set(
        mId,
        Object.freeze({
          marketId: mId,
          eventId: eId,
          eventFamilyId: fam,
          lifecycleState: getContractLifecycleState(db, mId),
          status: 'DISCOVERY_FILTERED',
          reasonCodes: Object.freeze([excluded.reason]),
          pBaseStatus: null,
          pQuantStatus: null,
          pEnsembleStatus: null,
          pBaseProbability: null,
          pQuantProbability: null,
          pEnsembleProbability: null,
          discoverySource: excluded.snapshot.discoverySource,
          dateSource: excluded.snapshot.dateSource,
        })
      );
    }

    let approvedCount = 0;
    let rejectedCount = 0;
    const auditedRuleVersionByMarket = new Map<string, string | null>();

    for (const snap of enrichedScanned) {
      const marketId = snap.marketTicker;
      const eventId = snap.eventTicker;
      const fam = deriveEventFamilyId(
        eventId,
        config.forecasting.eventFamilyDerivationVersion
      ).eventFamilyId;

      let state = getContractLifecycleState(db, marketId);
      if (state === null) {
        registerDiscoveredContract(db, {
          marketId,
          actor,
          reason: 'MARKET_DISCOVERED',
          transitionedAt: asOf,
        });
        transitionContractLifecycle(db, {
          marketId,
          toState: 'AUDIT_PENDING',
          reason: 'QUEUED_FOR_RESOLUTION_AUDIT',
          actor,
          transitionedAt: asOf,
        });
        state = 'AUDIT_PENDING';
      } else if (state === 'DISCOVERED') {
        transitionContractLifecycle(db, {
          marketId,
          toState: 'AUDIT_PENDING',
          reason: 'QUEUED_FOR_RESOLUTION_AUDIT',
          actor,
          transitionedAt: asOf,
        });
        state = 'AUDIT_PENDING';
      }

      if (state === 'AUDIT_PENDING') {
        const auditRes = auditContractInLifecycle(db, snap, { actor, auditedAt: asOf });
        auditedRuleVersionByMarket.set(marketId, auditRes.ruleVersion.ruleVersionId);
        if (auditRes.transition.toState === 'APPROVED') {
          approvedCount += 1;
        } else {
          rejectedCount += 1;
          outcomesByMarket.set(
            marketId,
            Object.freeze({
              marketId,
              eventId,
              eventFamilyId: fam,
              lifecycleState: auditRes.transition.toState,
              status: 'AUDIT_REJECTED',
              reasonCodes: Object.freeze([...auditRes.audit.reasonCodes]),
              pBaseStatus: null,
              pQuantStatus: null,
              pEnsembleStatus: null,
              pBaseProbability: null,
              pQuantProbability: null,
              pEnsembleProbability: null,
              discoverySource: snap.discoverySource,
              dateSource: snap.dateSource,
            })
          );
        }
      } else if (state === 'REJECTED') {
        outcomesByMarket.set(
          marketId,
          Object.freeze({
            marketId,
            eventId,
            eventFamilyId: fam,
            lifecycleState: 'REJECTED',
            status: 'AUDIT_REJECTED',
            reasonCodes: Object.freeze(['ALREADY_REJECTED']),
            pBaseStatus: null,
            pQuantStatus: null,
            pEnsembleStatus: null,
            pBaseProbability: null,
            pQuantProbability: null,
            pEnsembleProbability: null,
            discoverySource: snap.discoverySource,
            dateSource: snap.dateSource,
          })
        );
      } else if (state === 'RESOLVED' || state === 'DISPUTED' || state === 'VOIDED') {
        outcomesByMarket.set(
          marketId,
          Object.freeze({
            marketId,
            eventId,
            eventFamilyId: fam,
            lifecycleState: state,
            status: 'TERMINAL_STATE',
            reasonCodes: Object.freeze([`TERMINAL_${state}`]),
            pBaseStatus: null,
            pQuantStatus: null,
            pEnsembleStatus: null,
            pBaseProbability: null,
            pQuantProbability: null,
            pEnsembleProbability: null,
            discoverySource: snap.discoverySource,
            dateSource: snap.dateSource,
          })
        );
      }
    }

    // -----------------------------------------------------------------------
    // Step (3): Snapshot freeze (immutable in-memory freeze, per-event ticker lists & strike sets)
    // -----------------------------------------------------------------------
    stepOrder.push('3_SNAPSHOT_FREEZE');
    const frozenSnapshotsByMarket = new Map<string, NormalizedMarketSnapshot>();
    const frozenEventTickersMap = new Map<string, Set<string>>();
    const frozenEventStrikesByTickerMap = new Map<string, Map<string, number>>();

    const recordEventSnapshotMeta = (snap: NormalizedMarketSnapshot) => {
      const set = frozenEventTickersMap.get(snap.eventTicker) ?? new Set<string>();
      set.add(snap.marketTicker);
      frozenEventTickersMap.set(snap.eventTicker, set);

      const strikeVal = extractNumericStrikeFromSnapshot(snap);
      if (strikeVal !== null) {
        const strikeMap =
          frozenEventStrikesByTickerMap.get(snap.eventTicker) ?? new Map<string, number>();
        strikeMap.set(snap.marketTicker, strikeVal);
        frozenEventStrikesByTickerMap.set(snap.eventTicker, strikeMap);
      }
    };

    for (const snap of candidateSnapshots) {
      recordEventSnapshotMeta(snap);
    }
    for (const snap of enrichedScanned) {
      frozenSnapshotsByMarket.set(snap.marketTicker, snap);
      recordEventSnapshotMeta(snap);
    }

    const sortedFrozenEventTickers = new Map<string, readonly string[]>();
    for (const [evId, tickerSet] of frozenEventTickersMap.entries()) {
      sortedFrozenEventTickers.set(
        evId,
        Object.freeze([...tickerSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
      );
    }

    const sortedFrozenEventStrikes = new Map<string, readonly number[]>();
    for (const [evId, strikeMap] of frozenEventStrikesByTickerMap.entries()) {
      sortedFrozenEventStrikes.set(
        evId,
        Object.freeze([...strikeMap.values()].sort((a, b) => a - b))
      );
    }

    // -----------------------------------------------------------------------
    // Step (4): Atomic transaction writing frozen snapshots + stage forecasts + ensemble
    //           + one-attempt rule + anti-degeneracy breaker supersession & cascade
    // -----------------------------------------------------------------------
    stepOrder.push('4_ATOMIC_SNAPSHOT_AND_FORECASTS');

    // Existing attempt set (ONE-ATTEMPT RULE: ANY prior row including ABSTAINED prevents re-evaluation)
    const existingForecasts = getForecastsForExperiment(db, experimentId);
    const attemptedMarkets = new Set<string>();
    const latestEnsembleByMarket = new Map<string, ForecastRecord>();
    for (const rec of existingForecasts) {
      attemptedMarkets.add(rec.marketId);
      if (rec.forecastStage === 'p_ensemble') {
        latestEnsembleByMarket.set(rec.marketId, rec as ForecastRecord);
      }
    }

    let evaluatedCount = 0;
    let forecastedCount = 0;
    let abstainedCount = 0;
    let skippedAlreadyAttemptedCount = 0;
    let trippedDegeneracyGroups: readonly QuantDegeneracyGroup[] = Object.freeze([]);
    let degeneracyVoidedMarketCount = 0;

    // Sort deterministically by marketTicker
    const scannedSorted = [...enrichedScanned].sort((a, b) =>
      a.marketTicker < b.marketTicker ? -1 : a.marketTicker > b.marketTicker ? 1 : 0
    );

    db.exec('BEGIN IMMEDIATE');
    try {
      // Persist all frozen discovery snapshots atomically alongside forecasts
      const persistedSnapIds = new Set<string>();
      for (const snap of candidateSnapshots) {
        const finalSnap = frozenSnapshotsByMarket.get(snap.marketTicker) ?? snap;
        if (!persistedSnapIds.has(finalSnap.snapshotId)) {
          persistMarketSnapshot(db, finalSnap);
          persistedSnapIds.add(finalSnap.snapshotId);
        }
      }

      const cycleQuantCandidates: QuantDegeneracyCandidate[] = [];
      const cycleOutcomesTemp = new Map<
        string,
        {
          readonly snap: NormalizedMarketSnapshot;
          readonly family: string;
          readonly pBase: ForecastRecord;
          readonly pQuant: ForecastRecord;
          readonly pEnsemble: ForecastRecord;
        }
      >();

      for (const snap of scannedSorted) {
        const marketId = snap.marketTicker;
        const eventId = snap.eventTicker;
        const family = deriveEventFamilyId(
          snap.seriesTicker ?? eventId,
          config.forecasting.eventFamilyDerivationVersion
        ).eventFamilyId;

        const currentState = getContractLifecycleState(db, marketId);
        if (currentState !== 'APPROVED' && currentState !== 'ACTIVE') {
          continue;
        }

        const ruleVersionId =
          auditedRuleVersionByMarket.get(marketId) ?? getLatestRuleVersionIdForMarket(db, marketId);

        // ONE-ATTEMPT RULE: never re-evaluate a market that already has a forecast or ABSTAINED row
        if (attemptedMarkets.has(marketId)) {
          skippedAlreadyAttemptedCount += 1;
          let stateAfter: ContractLifecycleState = currentState;
          if (stateAfter === 'APPROVED') {
            transitionContractLifecycleInTx(db, {
              marketId,
              toState: 'ACTIVE',
              reason: 'ONE_ATTEMPT_ALREADY_RECORDED',
              actor,
              ruleVersionId,
              transitionedAt: asOf,
            });
            stateAfter = 'ACTIVE';
          }
          const prevEns = latestEnsembleByMarket.get(marketId) ?? null;
          outcomesByMarket.set(
            marketId,
            Object.freeze({
              marketId,
              eventId,
              eventFamilyId: family,
              lifecycleState: stateAfter,
              status: 'ALREADY_ATTEMPTED',
              reasonCodes: Object.freeze(['ONE_ATTEMPT_RULE_EXISTING_EVALUATION']),
              pBaseStatus: null,
              pQuantStatus: null,
              pEnsembleStatus: prevEns?.status ?? null,
              pBaseProbability: null,
              pQuantProbability: null,
              pEnsembleProbability: prevEns?.probability ?? null,
              discoverySource: snap.discoverySource,
              dateSource: snap.dateSource,
            })
          );
          continue;
        }

        const historical = resolvePointInTimeHistoricalOutcomes(db, {
          family,
          forecastTimestamp: asOf,
          excludeEventId: eventId,
        });

        const context = buildEe04SnapshotContext(
          snap,
          family,
          sortedFrozenEventTickers.get(eventId) ?? [marketId],
          ruleVersionId,
          sortedFrozenEventStrikes.get(eventId)
        );

        const baseEval = evaluateEe04BaseRate({
          experimentId,
          context,
          historical,
          config,
          forecastTimestamp: asOf,
          codeCommitHash: input.codeCommitHash,
        });

        const quantEval = input.quantEvaluatorOverride
          ? input.quantEvaluatorOverride({
              experimentId,
              context,
              historical,
              config,
              forecastTimestamp: asOf,
              codeCommitHash: input.codeCommitHash,
            })
          : evaluateEe04Quant({
              experimentId,
              context,
              historical,
              config,
              forecastTimestamp: asOf,
              codeCommitHash: input.codeCommitHash,
            });

        const ensembleEval = evaluateEe04Ensemble({
          experimentId,
          pBase: baseEval.record,
          pQuant: quantEval.record,
          config,
          forecastTimestamp: asOf,
          codeCommitHash: input.codeCommitHash,
        });

        // Write p_base, p_quant, p_ensemble with strict two-stage write-time invariant
        saveForecast(db, baseEval.record, { requireBothForecastStages: true });
        saveForecast(db, quantEval.record, { requireBothForecastStages: true });
        saveForecast(db, ensembleEval.record, { requireBothForecastStages: true });

        attemptedMarkets.add(marketId);
        evaluatedCount += 1;

        cycleQuantCandidates.push({
          marketId,
          eventId,
          quantForecast: quantEval.record,
          ensembleForecast: ensembleEval.record,
          linearPredictor: quantEval.linearPredictor,
          features: quantEval.features,
        });

        cycleOutcomesTemp.set(marketId, {
          snap,
          family,
          pBase: baseEval.record,
          pQuant: quantEval.record,
          pEnsemble: ensembleEval.record,
        });

        if (currentState === 'APPROVED') {
          transitionContractLifecycleInTx(db, {
            marketId,
            toState: 'ACTIVE',
            reason: 'EE04_FORECAST_ATTEMPT_RECORDED',
            actor,
            ruleVersionId,
            transitionedAt: asOf,
          });
        }
      }

      // Anti-degeneracy circuit breaker inside the SAME atomic transaction:
      // >= 3 markets in one event with full float-precision identical p_quant AND linearPredictor
      // AND differing feature vectors (identical outputs from identical inputs are NOT voided).
      trippedDegeneracyGroups = detectQuantDegeneracyGroups(cycleQuantCandidates);
      const voidedByBreakerMarkets = new Set<string>();

      for (const group of trippedDegeneracyGroups) {
        const affectedMarketIds = group.members.map((m) => m.marketId);
        const detail =
          `Anti-degeneracy circuit breaker (DEGENERATE_CONSTANT) tripped in event "${group.eventId}": ` +
          `${group.members.length} markets with differing feature vectors produced identical ` +
          `p_quant=${group.probability} and identical linearPredictor=${group.linearPredictor}.`;

        for (const member of group.members) {
          const voidedQuant = buildSupersededAbstainedForecast({
            original: member.quantForecast,
            reasonCode: 'DEGENERATE_CONSTANT',
            reasonDetail: detail,
            supersededAt: asOf,
            extraFeatureMetadata: {
              cycleId,
              degeneracyGroupSize: group.members.length,
              degeneracyProbability: group.probability,
              degeneracyLinearPredictor: group.linearPredictor,
            },
          });
          saveForecast(db, voidedQuant, { requireBothForecastStages: true });

          if (member.ensembleForecast) {
            const voidedEnsemble = buildSupersededAbstainedForecast({
              original: member.ensembleForecast,
              reasonCode: 'DEGENERATE_CONSTANT',
              reasonDetail: `Cascaded void from degenerate p_quant (DEGENERATE_CONSTANT): ${detail}`,
              supersededAt: asOf,
              extraFeatureMetadata: {
                cycleId,
                cascadedFromQuantForecastId: voidedQuant.forecastId,
              },
            });
            saveForecast(db, voidedEnsemble, { requireBothForecastStages: true });
          }

          voidedByBreakerMarkets.add(member.marketId);
          degeneracyVoidedMarketCount += 1;
        }

        recordEe04CycleEvent(db, {
          experimentId,
          cycleId,
          eventType: 'DEGENERACY_BREAKER_TRIP',
          eventId: group.eventId,
          details: {
            eventId: group.eventId,
            voidReason: 'DEGENERATE_CONSTANT',
            marketIds: affectedMarketIds,
            marketCount: group.members.length,
            probability: group.probability,
            linearPredictor: group.linearPredictor,
          },
          recordedAt: asOf,
        });
      }

      db.exec('COMMIT');

      // Finalize per-market outcomes after commit
      for (const [marketId, item] of cycleOutcomesTemp.entries()) {
        const wasBreakerVoided = voidedByBreakerMarkets.has(marketId);
        if (wasBreakerVoided) {
          abstainedCount += 1;
          outcomesByMarket.set(
            marketId,
            Object.freeze({
              marketId,
              eventId: item.snap.eventTicker,
              eventFamilyId: item.family,
              lifecycleState: getContractLifecycleState(db, marketId),
              status: 'DEGENERACY_VOIDED',
              reasonCodes: Object.freeze(['DEGENERATE_CONSTANT']),
              pBaseStatus: item.pBase.status,
              pQuantStatus: 'ABSTAINED',
              pEnsembleStatus: 'ABSTAINED',
              pBaseProbability: item.pBase.probability,
              pQuantProbability: null,
              pEnsembleProbability: null,
              discoverySource: item.snap.discoverySource,
              dateSource: item.snap.dateSource,
            })
          );
        } else if (item.pEnsemble.status === 'FORECAST') {
          forecastedCount += 1;
          outcomesByMarket.set(
            marketId,
            Object.freeze({
              marketId,
              eventId: item.snap.eventTicker,
              eventFamilyId: item.family,
              lifecycleState: getContractLifecycleState(db, marketId),
              status: 'FORECASTED',
              reasonCodes: Object.freeze([]),
              pBaseStatus: item.pBase.status,
              pQuantStatus: item.pQuant.status,
              pEnsembleStatus: item.pEnsemble.status,
              pBaseProbability: item.pBase.probability,
              pQuantProbability: item.pQuant.probability,
              pEnsembleProbability: item.pEnsemble.probability,
              discoverySource: item.snap.discoverySource,
              dateSource: item.snap.dateSource,
            })
          );
        } else {
          abstainedCount += 1;
          outcomesByMarket.set(
            marketId,
            Object.freeze({
              marketId,
              eventId: item.snap.eventTicker,
              eventFamilyId: item.family,
              lifecycleState: getContractLifecycleState(db, marketId),
              status: 'ABSTAINED',
              reasonCodes: Object.freeze(item.pEnsemble.abstentionReasons.map((r) => r.code)),
              pBaseStatus: item.pBase.status,
              pQuantStatus: item.pQuant.status,
              pEnsembleStatus: item.pEnsemble.status,
              pBaseProbability: item.pBase.probability,
              pQuantProbability: item.pQuant.probability,
              pEnsembleProbability: null,
              discoverySource: item.snap.discoverySource,
              dateSource: item.snap.dateSource,
            })
          );
        }
      }
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }

    // -----------------------------------------------------------------------
    // Step (5): Settlement sweep
    // -----------------------------------------------------------------------
    stepOrder.push('5_SETTLEMENT_SWEEP');
    const settlementSweep = await runEe04SettlementSweep(db, {
      experimentId,
      cycleId,
      asOf,
      actor,
      clientOptions: effectiveClientOptions,
      marketByTicker: input.fixtures?.marketByTicker,
    });

    // -----------------------------------------------------------------------
    // Step (6): End-of-cycle audit + EE-07 dashboard
    // -----------------------------------------------------------------------
    stepOrder.push('6_END_OF_CYCLE_AUDIT');
    const endOfCycleAudit = runLedgerAuditSnapshot(
      db,
      'END_OF_CYCLE',
      experimentId,
      cycleId,
      asOf,
      []
    );
    if (!endOfCycleAudit.triggersIntegrityOk) {
      throw new Error(
        `End-of-cycle ledger audit failed: missing immutability triggers on [${endOfCycleAudit.missingTriggerTables.join(', ')}].`
      );
    }
    if (endOfCycleAudit.voidedWithSettlementViolationCount > 0) {
      throw new Error(
        `End-of-cycle ledger audit failed: ${endOfCycleAudit.voidedWithSettlementViolationCount} VOIDED contract(s) have a settlements row.`
      );
    }

    const dashboard = buildDashboard(db, experimentId, asOf, {
      settledCash,
      config,
    });

    const marketOutcomes = [...outcomesByMarket.values()].sort((a, b) =>
      a.marketId.localeCompare(b.marketId)
    );

    return Object.freeze({
      cycleId,
      experimentId,
      mode: 'OBSERVE' as const,
      asOf,
      configHash: currentConfigHash,
      stepOrder: Object.freeze(stepOrder),
      preCycleAudit,
      historicalIngest,
      discovery: Object.freeze({
        fetchedCount: candidateSnapshots.length,
        scannedCount: enrichedScanned.length,
        filteredOutCount: scanResult.excluded.length,
        approvedCount,
        rejectedCount,
        frozenSnapshotCount: candidateSnapshots.length,
      }),
      forecasting: Object.freeze({
        evaluatedCount,
        forecastedCount,
        abstainedCount,
        skippedAlreadyAttemptedCount,
        degeneracyGroupsTripped: trippedDegeneracyGroups,
        degeneracyVoidedMarketCount,
      }),
      settlementSweep,
      endOfCycleAudit,
      marketOutcomes: Object.freeze(marketOutcomes),
      dashboard,
    });
  } finally {
    lock.release();
  }
}
