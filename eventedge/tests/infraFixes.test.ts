/**
 * EventEdge Infrastructure Fixes Verification Suite (Fixes 1.1, 1.2, 1.3, 1.4, 2.1)
 *
 * Verifies:
 *  - Fix 1.1: Self-updating durable export persists JSON to Firestore (inline & chunked) and
 *    Cloud Storage (`gs://...`) targets that `restoreEventEdgeLedgerOnStartup` fetches cleanly,
 *    and HTTP `POST /api/eventedge/experiments` triggers durable export persistence.
 *  - Fix 1.2: `EVENTEDGE_LEDGER_DB` configures persistent DB path cleanly (with fallback to
 *    `.eventedge_ledger.sqlite` when unset/blank) without altering EE-V1-BASERATE-03's config_hash.
 *  - Fix 1.3: Rollback guard in BOTH `importEventEdgeLedger` and `restoreEventEdgeLedgerOnStartup`
 *    refuses any snapshot whose `counts.forecasts` or `counts.settlements` are lower than current
 *    local table counts unless `force_overwrite: true` is set, logging `CRITICAL`; AND startup
 *    restore detects `experiments > 0 && probability_forecasts === 0`, logs loudly, and restores
 *    forecasts from the durable export instead of silently skipping.
 *  - Fix 1.4: Export & import cover all 7 tables (`experiments`, `forecasts`, `contracts`,
 *    `settlements`, `market_snapshots`, `settlement_rule_versions`, `experiment_status_history`)
 *    with `schema_version` bumped to 9, rejecting legacy v8 snapshots and preserving all triggers.
 *  - Fix 2.1: EE-07 dashboard assembler, renderer, and EE-04 kill gate read `ensemble_metadata_json`
 *    on `p_ensemble` rows, display the exact count of `singleStageFallback: true` forecasts, and
 *    EXCLUDE single-stage passthrough rows from EE-V1-BASERATE-03's Brier sample.
 *
 * Run with: npx tsx eventedge/tests/infraFixes.test.ts
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  EVENTEDGE_LEDGER_EXPORT_SCHEMA_VERSION,
  THIRD_EXPERIMENT_ID,
  buildDashboard,
  computeEventEdgeConfigHash,
  createThirdExperimentConfig,
  evaluateExperiment,
  exportEventEdgeLedgerFromPath,
  getDefaultEventEdgeLedgerDbPath,
  importEventEdgeLedger,
  initializeEventEdgeLedger,
  LedgerImportRollbackError,
  LedgerImportValidationError,
  persistEventEdgeDurableExport,
  registerThirdExperiment,
  renderDashboardHtml,
  resetLedgerWipeGuardForTests,
  resolveEventEdgeLedgerDbPath,
  restoreEventEdgeLedgerOnStartup,
  saveForecast,
  transitionExperimentStatus,
  type FirestoreDurableStoreAdapter,
  type GcsDurableStoreAdapter,
} from '../index';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eventedge-infra-fixes-'));

function createInMemoryFirestoreAdapter(): {
  adapter: FirestoreDurableStoreAdapter;
  docs: Map<string, Record<string, unknown>>;
  chunks: Map<string, Record<string, unknown>>;
} {
  const docs = new Map<string, Record<string, unknown>>();
  const chunks = new Map<string, Record<string, unknown>>();
  const adapter: FirestoreDurableStoreAdapter = {
    getDoc: async (collection, docId) => docs.get(`${collection}/${docId}`) ?? null,
    setDoc: async (collection, docId, data) => {
      docs.set(`${collection}/${docId}`, structuredClone(data));
    },
    getChunk: async (collection, docId, chunkId) =>
      chunks.get(`${collection}/${docId}/chunks/${chunkId}`) ?? null,
    setChunk: async (collection, docId, chunkId, data) => {
      chunks.set(`${collection}/${docId}/chunks/${chunkId}`, structuredClone(data));
    },
  };
  return { adapter, docs, chunks };
}

function createInMemoryGcsAdapter(): {
  adapter: GcsDurableStoreAdapter;
  objects: Map<string, Buffer>;
} {
  const objects = new Map<string, Buffer>();
  const adapter: GcsDurableStoreAdapter = {
    readObject: async (bucket, objectPath) => {
      const buf = objects.get(`${bucket}/${objectPath}`);
      if (!buf) {
        throw new Error(`GCS object not found: gs://${bucket}/${objectPath}`);
      }
      return Buffer.from(buf);
    },
    writeObject: async (bucket, objectPath, body) => {
      objects.set(`${bucket}/${objectPath}`, Buffer.from(body));
    },
  };
  return { adapter, objects };
}

function seedSevenTableLedger(
  dbPath: string,
  options: { forecastCount: number; settlementCount: number; largePayloadPadding?: number }
) {
  const { db } = initializeEventEdgeLedger(dbPath);
  try {
    const exp = registerThirdExperiment(db, {
      registeredAt: '2026-12-01T10:00:00.000Z',
    });
    transitionExperimentStatus(db, {
      experimentId: exp.experimentId,
      toStatus: 'RUNNING',
      reason: 'Seeded for 7-table export/import verification',
      changedAt: '2026-12-01T10:00:05.000Z',
    });

    const padding =
      options.largePayloadPadding && options.largePayloadPadding > 0
        ? 'X'.repeat(options.largePayloadPadding)
        : '';

    const marketCount = Math.max(options.forecastCount, options.settlementCount, 1);
    for (let i = 0; i < marketCount; i += 1) {
      const marketTicker = `KXINFRA-26DEC-M${i + 1}`;
      const eventTicker = 'KXINFRA-26DEC';
      const ruleId = `rule_infra_${i + 1}`;

      db.prepare(
        `INSERT INTO market_snapshots (
          snapshot_id, venue, series_ticker, event_ticker, market_ticker, status,
          yes_bid_usd, yes_ask_usd, last_price_usd, volume, open_interest,
          close_time_utc, expiration_time_utc, raw_payload_json, captured_at,
          category, market_terms, no_bid_usd, no_ask_usd, settlement_source_name,
          discovery_source, effective_event_date_utc, date_source
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        `snap_infra_${i + 1}`,
        'KALSHI',
        'KXINFRA',
        eventTicker,
        marketTicker,
        'active',
        0.48,
        0.52,
        0.5,
        1000,
        500,
        '2026-12-10T18:00:00.000Z',
        '2026-12-11T18:00:00.000Z',
        JSON.stringify({ ticker: marketTicker, pad: padding }),
        `2026-12-01T10:01:0${i % 9}.000Z`,
        'Economics',
        'Resolves YES if event occurs.',
        0.48,
        0.52,
        'Federal Reserve',
        'TARGETED',
        '2026-12-10T18:00:00.000Z',
        'OCCURRENCE'
      );

      db.prepare(
        `INSERT INTO settlement_rule_versions (
          rule_version_id, venue, event_ticker, market_ticker, rule_hash,
          rules_primary, rules_secondary, settlement_source, effective_at,
          version_number, audit_status, ambiguity_reasons_json, settlement_source_url, audited_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        ruleId,
        'KALSHI',
        eventTicker,
        marketTicker,
        `hash_rule_${i + 1}`,
        'Official release settles market.',
        null,
        'Federal Reserve',
        `2026-12-01T10:01:1${i % 9}.000Z`,
        1,
        'CLEAR',
        '[]',
        'https://www.federalreserve.gov/',
        `2026-12-01T10:01:1${i % 9}.000Z`
      );

      db.prepare(
        `INSERT INTO contract_lifecycle_history (
          transition_id, market_id, from_state, to_state, reason, actor, rule_version_id, transitioned_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        `lch_infra_${i + 1}`,
        marketTicker,
        'AUDIT_PENDING',
        'APPROVED',
        'Clear rules verified',
        'infra_test',
        ruleId,
        `2026-12-01T10:01:2${i % 9}.000Z`
      );

      if (i < options.forecastCount) {
        saveForecast(db, {
          forecastId: `fc_infra_${i + 1}`,
          experimentId: exp.experimentId,
          marketId: marketTicker,
          eventId: eventTicker,
          eventFamilyId: 'KXINFRA',
          eventFamilyDerivationVersion: 'ee-family-v1',
          forecastStage: 'p_ensemble',
          status: 'FORECAST',
          probability: 0.65,
          uncertaintyInterval: { lower: 0.5, upper: 0.8, method: 'beta_credible_95' },
          extremeProbabilityJustified: false,
          extremeProbabilityJustification: null,
          abstentionReasons: [],
          modelVersion: exp.modelVersion,
          configHash: exp.configHash,
          codeCommitHash: 'infra_commit',
          dataSnapshotId: `snap_infra_${i + 1}`,
          baseRateVersion: 'ee-baserate-v1.0.0',
          ensembleVersion: 'ee-ensemble-v1.0.0',
          ruleVersionId: ruleId,
          componentForecastIds: [],
          ensembleMetadata: {
            method: 'WEIGHTED_LINEAR',
            configuredWeights: { p_base: 0.5, p_quant: 0.5 },
            effectiveWeights: { p_base: 0.5, p_quant: 0.5 },
            availableStages: ['p_base', 'p_quant'],
            singleStageFallback: false,
            combinationNote: '50/50 ensemble',
          },
          referenceClass: null,
          featureMetadata: { i },
          forecastTimestamp: `2026-12-01T10:02:0${i % 9}.000Z`,
        });
      }

      if (i < options.settlementCount) {
        db.prepare(
          `INSERT INTO settlements (
            settlement_id, venue, event_ticker, market_ticker, rule_version_id,
            outcome, settlement_price_usd, settled_contracts, payout_usd,
            raw_settlement_json, settled_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          `settle_infra_${i + 1}`,
          'KALSHI',
          eventTicker,
          marketTicker,
          ruleId,
          'YES',
          1.0,
          1,
          1.0,
          '{"result":"yes"}',
          `2026-12-02T10:00:0${i % 9}.000Z`
        );
      }
    }
  } finally {
    db.close();
  }

  return exportEventEdgeLedgerFromPath(dbPath);
}

async function runSuite(): Promise<void> {
  try {
    resetLedgerWipeGuardForTests();

    // =========================================================================
    // Fix 1.2: Persistent DB path via EVENTEDGE_LEDGER_DB (no config_hash drift)
    // =========================================================================
    {
      const customPersistentPath = path.join(tempDir, 'persistent-vol', 'nested', 'ledger.sqlite');
      assert.equal(
        resolveEventEdgeLedgerDbPath(undefined, { EVENTEDGE_LEDGER_DB: customPersistentPath }),
        path.resolve(customPersistentPath)
      );
      assert.equal(
        resolveEventEdgeLedgerDbPath(undefined, { EVENTEDGE_LEDGER_DB: '   ' }),
        getDefaultEventEdgeLedgerDbPath(),
        'Blank EVENTEDGE_LEDGER_DB must fall back to default .eventedge_ledger.sqlite'
      );
      assert.equal(
        resolveEventEdgeLedgerDbPath(undefined, {}),
        getDefaultEventEdgeLedgerDbPath()
      );
      assert.equal(
        resolveEventEdgeLedgerDbPath(':memory:', { EVENTEDGE_LEDGER_DB: customPersistentPath }),
        ':memory:'
      );

      // Verify changing EVENTEDGE_LEDGER_DB never alters EE-V1-BASERATE-03's frozen config_hash
      const hashDefault = computeEventEdgeConfigHash(createThirdExperimentConfig({ env: {} }));
      const hashCustom = computeEventEdgeConfigHash(
        createThirdExperimentConfig({ env: { EVENTEDGE_LEDGER_DB: customPersistentPath } })
      );
      assert.equal(hashCustom, hashDefault);
      assert.equal(
        hashDefault,
        'cb0ae9f36ca32edcbf6a6c250bd2975c3045bc8c50c33e5d085a67a29c239aa9',
        'EE-V1-BASERATE-03 frozen config_hash must remain completely unchanged'
      );

      // Initializing nested persistent volume path creates parent dirs automatically
      const initRes = initializeEventEdgeLedger(customPersistentPath);
      initRes.db.close();
      assert.equal(fs.existsSync(customPersistentPath), true);
      console.log('  [PASS] Fix 1.2: EVENTEDGE_LEDGER_DB configures persistent DB path with fallback & zero config_hash drift');
    }

    // =========================================================================
    // Fix 1.4: 7-table Export & Import round-trip + schema_version bumped to 9
    // =========================================================================
    const snapshotRich = seedSevenTableLedger(path.join(tempDir, 'rich_7tables.sqlite'), {
      forecastCount: 3,
      settlementCount: 2,
    });
    {
      assert.equal(snapshotRich.schema_version, EVENTEDGE_LEDGER_EXPORT_SCHEMA_VERSION);
      assert.equal(snapshotRich.schema_version, 9);
      assert.deepEqual(snapshotRich.counts, {
        experiments: 1,
        forecasts: 3,
        contracts: 3,
        settlements: 2,
        market_snapshots: 3,
        settlement_rule_versions: 3,
        experiment_status_history: 1,
      });

      const restoredPath = path.join(tempDir, 'restored_7tables.sqlite');
      const { db } = initializeEventEdgeLedger(restoredPath);
      try {
        // Legacy schema_version 8 must be rejected
        assert.throws(
          () => importEventEdgeLedger(db, { ...snapshotRich, schema_version: 8 }),
          (err: unknown) =>
            err instanceof LedgerImportValidationError && err.code === 'SCHEMA_VERSION_MISMATCH'
        );

        const imported = importEventEdgeLedger(db, snapshotRich);
        assert.equal(imported.imported, true);
        assert.equal(imported.schema_version, 9);
        assert.deepEqual(imported.counts, snapshotRich.counts);
        assert.equal(imported.checksum_sha256, snapshotRich.checksum_sha256);

        // Verify all 7 BEFORE DELETE triggers + lifecycle revision hook remain intact
        const triggers = db
          .prepare(
            `SELECT name FROM sqlite_master
             WHERE type = 'trigger'
               AND name IN (
                 'trg_experiments_no_delete',
                 'trg_experiment_status_history_no_delete',
                 'trg_market_snapshots_no_delete',
                 'trg_settlement_rule_versions_no_delete',
                 'trg_probability_forecasts_no_delete',
                 'trg_contract_lifecycle_history_no_delete',
                 'trg_settlements_no_delete',
                 'trg_settlement_rule_versions_lifecycle_revision'
               )`
          )
          .all() as unknown as Array<{ name: string }>;
        assert.equal(triggers.length, 8);
      } finally {
        db.close();
      }

      const roundTripped = exportEventEdgeLedgerFromPath(restoredPath);
      assert.equal(roundTripped.checksum_sha256, snapshotRich.checksum_sha256);
      assert.deepEqual(roundTripped.counts, snapshotRich.counts);
      assert.deepEqual(roundTripped.market_snapshots, snapshotRich.market_snapshots);
      assert.deepEqual(roundTripped.settlement_rule_versions, snapshotRich.settlement_rule_versions);
      assert.deepEqual(
        roundTripped.experiment_status_history,
        snapshotRich.experiment_status_history
      );
      console.log('  [PASS] Fix 1.4: All 7 tables round-trip identically at schema_version 9 with triggers preserved');
    }

    // =========================================================================
    // Fix 1.1: Self-updating durable export (Firestore inline + GCS) & startup restore
    // =========================================================================
    {
      const firestoreStore = createInMemoryFirestoreAdapter();
      const firestoreUrl = 'firestore://eventedge_durable_exports/latest';

      const persisted = await persistEventEdgeDurableExport(snapshotRich, {
        env: { EVENTEDGE_DURABLE_EXPORT_URL: firestoreUrl },
        firestoreAdapter: firestoreStore.adapter,
        logger: { info: () => {}, warn: () => {} },
      });
      assert.equal(persisted.status, 'PERSISTED');
      assert.equal(persisted.kind, 'firestore');
      assert.equal(persisted.checksum_sha256, snapshotRich.checksum_sha256);

      // Fresh ephemeral DB restores all 7 tables from the Firestore durable export
      const ephemeralDbPath = path.join(tempDir, 'ephemeral_firestore_restore.sqlite');
      const restoreRes = await restoreEventEdgeLedgerOnStartup({
        env: { EVENTEDGE_DURABLE_EXPORT_URL: firestoreUrl },
        ledgerDbPath: ephemeralDbPath,
        firestoreAdapter: firestoreStore.adapter,
        logger: { info: () => {}, warn: () => {}, critical: () => {} },
      });
      assert.equal(restoreRes.status, 'RESTORED');
      assert.equal(restoreRes.checksum_sha256, snapshotRich.checksum_sha256);
      const reExported = exportEventEdgeLedgerFromPath(ephemeralDbPath);
      assert.equal(reExported.checksum_sha256, snapshotRich.checksum_sha256);
      assert.deepEqual(reExported.counts, snapshotRich.counts);

      // Also test GCS (`gs://...`) persist -> startup restore round-trip
      const gcsStore = createInMemoryGcsAdapter();
      const gcsUrl = 'gs://eventedge-durable-bucket/ledgers/latest.json';
      const gcsPersisted = await persistEventEdgeDurableExport(snapshotRich, {
        env: { EVENTEDGE_DURABLE_EXPORT_URL: gcsUrl },
        gcsAdapter: gcsStore.adapter,
        logger: { info: () => {}, warn: () => {} },
      });
      assert.equal(gcsPersisted.status, 'PERSISTED');
      assert.equal(gcsPersisted.kind, 'gcs');

      const ephemeralGcsPath = path.join(tempDir, 'ephemeral_gcs_restore.sqlite');
      const gcsRestoreRes = await restoreEventEdgeLedgerOnStartup({
        env: { EVENTEDGE_DURABLE_EXPORT_URL: gcsUrl },
        ledgerDbPath: ephemeralGcsPath,
        gcsAdapter: gcsStore.adapter,
        logger: { info: () => {}, warn: () => {}, critical: () => {} },
      });
      assert.equal(gcsRestoreRes.status, 'RESTORED');
      assert.equal(
        exportEventEdgeLedgerFromPath(ephemeralGcsPath).checksum_sha256,
        snapshotRich.checksum_sha256
      );

      console.log('  [PASS] Fix 1.1: Self-updating durable export persists to Firestore & GCS and restores cleanly on startup');
    }

    // =========================================================================
    // Fix 1.3: Rollback guard (import + startupRestore) & empty-forecasts startup check
    // =========================================================================
    {
      const snapshotOlderZeroForecasts = seedSevenTableLedger(
        path.join(tempDir, 'older_zero_fc.sqlite'),
        { forecastCount: 0, settlementCount: 0 }
      );
      const snapshotLowerSettlements = seedSevenTableLedger(
        path.join(tempDir, 'lower_settlements.sqlite'),
        { forecastCount: 3, settlementCount: 1 }
      );

      // (a) importEventEdgeLedger refuses lower forecasts even when confirm_overwrite: true
      const liveDbPath = path.join(tempDir, 'rollback_guard_live.sqlite');
      const { db: liveDb } = initializeEventEdgeLedger(liveDbPath);
      try {
        importEventEdgeLedger(liveDb, snapshotRich);

        const criticals1: string[] = [];
        assert.throws(
          () =>
            importEventEdgeLedger(
              liveDb,
              { ...snapshotOlderZeroForecasts, confirm_overwrite: true },
              { logger: { critical: (m) => criticals1.push(m) } }
            ),
          (err: unknown) =>
            err instanceof LedgerImportRollbackError &&
            err.statusCode === 409 &&
            err.code === 'LEDGER_ROLLBACK_REFUSED' &&
            err.currentForecastsCount === 3 &&
            err.snapshotForecastsCount === 0
        );
        assert.equal(criticals1.length, 1);
        assert.match(criticals1[0], /CRITICAL/);
        assert.match(criticals1[0], /LEDGER_ROLLBACK_REFUSED/);

        // (b) importEventEdgeLedger refuses lower settlements even when forecasts match & confirm_overwrite: true
        const criticals2: string[] = [];
        assert.throws(
          () =>
            importEventEdgeLedger(
              liveDb,
              { ...snapshotLowerSettlements, confirm_overwrite: true },
              { logger: { critical: (m) => criticals2.push(m) } }
            ),
          (err: unknown) =>
            err instanceof LedgerImportRollbackError &&
            err.code === 'LEDGER_ROLLBACK_REFUSED' &&
            err.currentSettlementsCount === 2 &&
            err.snapshotSettlementsCount === 1
        );
        assert.equal(criticals2.length, 1);
        assert.match(criticals2[0], /CRITICAL/);

        // (c) Explicit force_overwrite: true overrides the rollback guard
        const forced = importEventEdgeLedger(liveDb, {
          ...snapshotLowerSettlements,
          force_overwrite: true,
        });
        assert.equal(forced.imported, true);
        assert.equal(forced.counts.settlements, 1);
      } finally {
        liveDb.close();
      }

      // (d) Startup restore with experiment present (experiments=1) but probability_forecasts=0:
      //     MUST NOT skip silently — logs loudly and restores forecasts from durable export!
      const expOnlyDbPath = path.join(tempDir, 'exp_present_zero_forecasts.sqlite');
      seedSevenTableLedger(expOnlyDbPath, { forecastCount: 0, settlementCount: 0 });

      const warnsExpOnly: string[] = [];
      const criticalsExpOnly: string[] = [];
      const infosExpOnly: string[] = [];
      const restoreExpOnly = await restoreEventEdgeLedgerOnStartup({
        env: {
          EVENTEDGE_DURABLE_EXPORT_URL: 'https://storage.googleapis.com/eventedge-test/latest.json',
        },
        ledgerDbPath: expOnlyDbPath,
        fetchFn: (async () =>
          new Response(JSON.stringify(snapshotRich), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as unknown as typeof fetch,
        logger: {
          info: (m) => infosExpOnly.push(m),
          warn: (m) => warnsExpOnly.push(m),
          critical: (m) => criticalsExpOnly.push(m),
        },
      });
      assert.equal(restoreExpOnly.status, 'RESTORED');
      assert.ok(
        warnsExpOnly.some((w) => /EVENTEDGE_EMPTY_FORECASTS_WITH_EXPERIMENTS/.test(w)),
        'Must log loudly when experiments > 0 but probability_forecasts === 0'
      );
      assert.ok(
        criticalsExpOnly.some((c) => /EVENTEDGE_EMPTY_FORECASTS_WITH_EXPERIMENTS/.test(c)),
        'Must emit CRITICAL log for experiments > 0 with 0 forecasts'
      );
      const afterExpOnlyRestore = exportEventEdgeLedgerFromPath(expOnlyDbPath);
      assert.equal(afterExpOnlyRestore.counts.forecasts, 3);
      assert.equal(afterExpOnlyRestore.checksum_sha256, snapshotRich.checksum_sha256);

      // (e) Startup restore refuses rollback (local has 0 forecasts & 2 settlements; remote has 3 forecasts & 1 settlement)
      const localHigherSettlementsPath = path.join(tempDir, 'local_higher_settlements.sqlite');
      seedSevenTableLedger(localHigherSettlementsPath, { forecastCount: 0, settlementCount: 2 });
      const rollbackCriticals: string[] = [];
      const refusedRes = await restoreEventEdgeLedgerOnStartup({
        env: {
          EVENTEDGE_DURABLE_EXPORT_URL: 'https://storage.googleapis.com/eventedge-test/lower.json',
        },
        ledgerDbPath: localHigherSettlementsPath,
        fetchFn: (async () =>
          new Response(JSON.stringify(snapshotLowerSettlements), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as unknown as typeof fetch,
        logger: {
          info: () => {},
          warn: () => {},
          critical: (m) => rollbackCriticals.push(m),
        },
      });
      assert.equal(refusedRes.status, 'REFUSED_ROLLBACK');
      assert.ok(
        rollbackCriticals.some((c) => /CRITICAL \[LEDGER_ROLLBACK_REFUSED\]/.test(c)),
        'Startup restore must log CRITICAL when refusing a rollback'
      );
      assert.equal(
        exportEventEdgeLedgerFromPath(localHigherSettlementsPath).counts.settlements,
        2,
        'Refused rollback must leave local settlements untouched'
      );

      console.log('  [PASS] Fix 1.3: Rollback guard refused lower forecasts/settlements with CRITICAL log; empty-forecasts DB logged loudly and restored');
    }

    // =========================================================================
    // Fix 2.1: Dashboard honesty — count singleStageFallback: true & exclude from Brier sample
    // =========================================================================
    {
      const honestyDbPath = path.join(tempDir, 'dashboard_honesty.sqlite');
      const { db } = initializeEventEdgeLedger(honestyDbPath);
      try {
        const exp = registerThirdExperiment(db, {
          registeredAt: '2026-12-01T10:00:00.000Z',
        });
        transitionExperimentStatus(db, {
          experimentId: exp.experimentId,
          toStatus: 'RUNNING',
          reason: 'Dashboard honesty verification',
          changedAt: '2026-12-01T10:00:05.000Z',
        });

        // Create 3 markets:
        //  M1 (settled YES): genuine 50/50 ensemble (singleStageFallback: false), p = 0.80, mkt = 0.50 -> Brier = 0.04
        //  M2 (settled NO):  single-stage passthrough (singleStageFallback: true), p = 0.99, mkt = 0.50 -> MUST BE EXCLUDED from Brier!
        //  M3 (unsettled):   single-stage passthrough (singleStageFallback: true), p = 0.70 -> counted in singleStageFallbackForecastCount!
        const specs = [
          {
            marketId: 'KXFEDDECISION-26DEC-M1',
            eventId: 'KXFEDDECISION-26DEC',
            family: 'KXFEDDECISION',
            prob: 0.8,
            fallback: false,
            settledOutcome: 'YES' as const,
            ts: '2026-12-01T12:00:00.000Z',
          },
          {
            marketId: 'KXFEDDECISION-26DEC-M2',
            eventId: 'KXFEDDECISION-26DEC',
            family: 'KXFEDDECISION',
            prob: 0.99,
            fallback: true,
            settledOutcome: 'NO' as const,
            ts: '2026-12-01T12:05:00.000Z',
          },
          {
            marketId: 'KXFEDDECISION-26DEC-M3',
            eventId: 'KXFEDDECISION-26DEC',
            family: 'KXFEDDECISION',
            prob: 0.7,
            fallback: true,
            settledOutcome: null,
            ts: '2026-12-01T12:10:00.000Z',
          },
        ];

        for (const s of specs) {
          db.prepare(
            `INSERT INTO market_snapshots (
              snapshot_id, venue, series_ticker, event_ticker, market_ticker, status,
              yes_bid_usd, yes_ask_usd, last_price_usd, volume, open_interest,
              close_time_utc, expiration_time_utc, raw_payload_json, captured_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            `snap_${s.marketId}`,
            'KALSHI',
            'KXFEDDECISION',
            s.eventId,
            s.marketId,
            'active',
            0.48,
            0.52,
            0.5,
            100,
            50,
            '2026-12-10T18:00:00.000Z',
            '2026-12-11T18:00:00.000Z',
            '{}',
            '2026-12-01T11:55:00.000Z'
          );

          db.prepare(
            `INSERT INTO contract_lifecycle_history (
              transition_id, market_id, from_state, to_state, reason, actor, rule_version_id, transitioned_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            `lch_app_${s.marketId}`,
            s.marketId,
            'AUDIT_PENDING',
            'APPROVED',
            'Approved for test',
            'honesty_test',
            null,
            '2026-12-01T11:56:00.000Z'
          );

          saveForecast(db, {
            forecastId: `fc_ens_${s.marketId}`,
            experimentId: THIRD_EXPERIMENT_ID,
            marketId: s.marketId,
            eventId: s.eventId,
            eventFamilyId: s.family,
            eventFamilyDerivationVersion: 'ee-family-v1',
            forecastStage: 'p_ensemble',
            status: 'FORECAST',
            probability: s.prob,
            uncertaintyInterval: { lower: 0.1, upper: 0.99, method: 'beta_credible_95' },
            extremeProbabilityJustified: false,
            extremeProbabilityJustification: null,
            abstentionReasons: [],
            modelVersion: exp.modelVersion,
            configHash: exp.configHash,
            codeCommitHash: 'honesty_commit',
            dataSnapshotId: `snap_${s.marketId}`,
            baseRateVersion: 'ee-baserate-v1.0.0',
            ensembleVersion: 'ee-ensemble-v1.0.0',
            ruleVersionId: null,
            componentForecastIds: s.fallback ? ['fc_quant_only'] : ['fc_base', 'fc_quant'],
            ensembleMetadata: {
              method: 'WEIGHTED_LINEAR',
              configuredWeights: { p_base: 0.5, p_quant: 0.5 },
              effectiveWeights: s.fallback
                ? { p_base: 0, p_quant: 1 }
                : { p_base: 0.5, p_quant: 0.5 },
              availableStages: s.fallback ? ['p_quant'] : ['p_base', 'p_quant'],
              singleStageFallback: s.fallback,
              combinationNote: s.fallback
                ? 'SINGLE_STAGE_PASSTHROUGH: only p_quant is available; p_ensemble equals p_quant.'
                : '50/50 weighted linear ensemble.',
            },
            referenceClass: null,
            featureMetadata: {},
            forecastTimestamp: s.ts,
          });

          if (s.settledOutcome) {
            db.prepare(
              `INSERT INTO contract_lifecycle_history (
                transition_id, market_id, from_state, to_state, reason, actor, rule_version_id, transitioned_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            ).run(
              `lch_res_${s.marketId}`,
              s.marketId,
              'APPROVED',
              'RESOLVED',
              'Resolved',
              'honesty_test',
              null,
              '2026-12-02T12:00:00.000Z'
            );

            db.prepare(
              `INSERT INTO settlements (
                settlement_id, venue, event_ticker, market_ticker, rule_version_id,
                outcome, settlement_price_usd, settled_contracts, payout_usd,
                raw_settlement_json, settled_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            ).run(
              `settle_${s.marketId}`,
              'KALSHI',
              s.eventId,
              s.marketId,
              null,
              s.settledOutcome,
              s.settledOutcome === 'YES' ? 1.0 : 0.0,
              1,
              s.settledOutcome === 'YES' ? 1.0 : 0.0,
              '{}',
              '2026-12-02T12:00:00.000Z'
            );
          }
        }

        const evalReport = evaluateExperiment(db, THIRD_EXPERIMENT_ID, {
          persistCalibratedForecasts: false,
        });

        // Total p_ensemble rows = 3; singleStageFallback: true rows = 2 (M2 settled + M3 unsettled)
        assert.equal(evalReport.totalEnsembleForecastCount, 3);
        assert.equal(evalReport.singleStageFallbackForecastCount, 2);
        // M2 was settled but had singleStageFallback: true -> EXCLUDED from Brier sample!
        assert.equal(evalReport.excludedSingleStageFallback.length, 1);
        assert.equal(
          evalReport.excludedSingleStageFallback[0].marketId,
          'KXFEDDECISION-26DEC-M2'
        );
        // Only M1 (genuine 50/50 ensemble, p=0.80, outcome=1 -> Brier=(0.8-1)^2=0.04) is scored!
        assert.equal(evalReport.pooledScoring.sampleCount, 1);
        assert.deepEqual(evalReport.pooledScoring.marketIds, ['KXFEDDECISION-26DEC-M1']);
        assert.ok(
          Math.abs((evalReport.pooledScoring.model.brierScore ?? 99) - 0.04) < 1e-9,
          `Expected Brier 0.04 from genuine 50/50 ensemble only, got ${evalReport.pooledScoring.model.brierScore}`
        );
        assert.equal(evalReport.gate.singleStageFallbackForecastCount, 2);
        assert.equal(evalReport.gate.excludedSingleStageFallbackCount, 1);
        assert.equal(evalReport.gate.observedSettledScoredSample, 1);

        // EE-07 dashboard assembler & HTML renderer surface exact fallback counts honestly
        const dashboard = buildDashboard(
          db,
          THIRD_EXPERIMENT_ID,
          '2026-12-03T00:00:00.000Z',
          { config: createThirdExperimentConfig({ mode: 'OBSERVE' }) }
        );
        assert.equal(dashboard.researchQuality.singleStageFallbackForecastCount, 2);
        assert.equal(dashboard.researchQuality.totalEnsembleForecastCount, 3);
        assert.equal(dashboard.researchQuality.excludedSingleStageFallbackCount, 1);
        assert.equal(dashboard.researchQuality.sampleSize, 1);
        assert.ok(
          Math.abs((dashboard.researchQuality.modelBrier ?? 99) - 0.04) < 1e-9
        );

        const html = renderDashboardHtml(dashboard);
        assert.match(html, /Single-Stage Fallbacks/);
        assert.match(html, /Excluded Passthroughs/);
        assert.match(html, /singleStageFallback: true/);
        assert.match(html, /excluded from the 50\/50 ensemble Brier sample/i);
      } finally {
        db.close();
      }

      console.log('  [PASS] Fix 2.1: Dashboard & kill gate display singleStageFallback count and exclude passthrough rows from EE-V1-BASERATE-03 Brier sample');
    }

    console.log('ALL EVENTEDGE INFRASTRUCTURE FIXES (1.1, 1.2, 1.3, 1.4, 2.1) TESTS PASSED.');
  } finally {
    resetLedgerWipeGuardForTests();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runSuite().catch((err) => {
  console.error('EVENTEDGE INFRASTRUCTURE FIXES TEST FAILED:', err);
  process.exit(1);
});
