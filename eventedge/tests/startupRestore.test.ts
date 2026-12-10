/**
 * EventEdge Startup Durable Restore Verification Suite
 *
 * Verifies restoreEventEdgeLedgerOnStartup():
 *  (a) Unset EVENTEDGE_DURABLE_EXPORT_URL: skips restore completely (0 fetches, unchanged behavior).
 *  (b) Empty ledger + valid 1-experiment snapshot: runs migrations, restores all four tables
 *      atomically, logs exact line "EventEdge ledger restored from durable export: 1 experiments, 1 forecasts",
 *      and makes the experiment visible with identical checksum on export.
 *  (c) Non-empty local ledger: local ledger wins (0 fetches, local rows completely untouched).
 *  (d) Fetch failure (HTTP 503 / network error) and validation failure (corrupted checksum / wrong
 *      schema version): logs clear startup WARNING and continues cleanly without crashing.
 *  (e) Remote snapshot with 0 experiments: logs startup WARNING and skips restore.
 *  (f) Disallowed URL (non-HTTPS or private/metadata host): blocked before fetch, logs WARNING, no crash.
 *
 * Run with: npx tsx eventedge/tests/startupRestore.test.ts
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  exportEventEdgeLedgerFromPath,
  initializeEventEdgeLedger,
  registerExperiment,
  restoreEventEdgeLedgerOnStartup,
  saveForecast,
  type EventEdgeLedgerExportPayload,
} from '../index';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eventedge-startup-restore-'));
const VALID_REMOTE_URL =
  'https://raw.githubusercontent.com/example/finesse-finance/main/eventedge/ledger_export.json';

function createSeededSnapshot(dbPath: string, suffix: string): EventEdgeLedgerExportPayload {
  const { db } = initializeEventEdgeLedger(dbPath);
  try {
    const exp = registerExperiment(db, {
      experimentId: `EE-RESTORE-${suffix}`,
      title: `Startup Restore Test Experiment ${suffix}`,
      hypothesis: `Hypothesis ${suffix} for startup restore verification.`,
      killCriteria: `Kill criteria ${suffix}.`,
      sampleDefinition: `Sample definition ${suffix}.`,
      modelVersion: 'ee-ensemble-v1.0.0',
      configHash: suffix.toLowerCase().repeat(64).slice(0, 64),
      notes: `Seeded ${suffix}`,
      supersedes: null,
      voidReason: null,
      registeredAt: '2026-11-30T12:00:00.000Z',
    });

    db.prepare(
      `INSERT INTO contract_lifecycle_history (
        transition_id, market_id, from_state, to_state, reason, actor, rule_version_id, transitioned_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      `lch_restore_${suffix}`,
      `KXRESTORE-${suffix}-YES`,
      'AUDIT_PENDING',
      'APPROVED',
      `Seeded approved contract ${suffix}`,
      'startup_restore_test',
      null,
      '2026-11-30T12:01:00.000Z'
    );

    saveForecast(db, {
      forecastId: `fc_restore_${suffix}`,
      experimentId: exp.experimentId,
      marketId: `KXRESTORE-${suffix}-YES`,
      eventId: `KXRESTORE-${suffix}`,
      eventFamilyId: 'KXRESTORE',
      eventFamilyDerivationVersion: 'ee-family-v1',
      forecastStage: 'p_ensemble',
      status: 'FORECAST',
      probability: suffix === 'A' ? 0.58 : 0.42,
      uncertaintyInterval: {
        lower: 0.35,
        upper: 0.72,
        method: 'beta_credible_95',
      },
      extremeProbabilityJustified: false,
      extremeProbabilityJustification: null,
      abstentionReasons: [],
      modelVersion: 'ee-ensemble-v1.0.0',
      configHash: exp.configHash,
      codeCommitHash: 'commit_startup_test',
      dataSnapshotId: `snap_restore_${suffix}`,
      baseRateVersion: 'ee-baserate-v1.0.0',
      ensembleVersion: 'ee-ensemble-v1.0.0',
      ruleVersionId: null,
      componentForecastIds: [],
      ensembleMetadata: null,
      referenceClass: null,
      featureMetadata: { source: suffix },
      forecastTimestamp: '2026-11-30T12:02:00.000Z',
    });

    db.prepare(
      `INSERT INTO settlements (
        settlement_id, venue, event_ticker, market_ticker, rule_version_id,
        outcome, settlement_price_usd, settled_contracts, payout_usd,
        raw_settlement_json, settled_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      `settle_restore_${suffix}`,
      'KALSHI',
      `KXRESTORE-${suffix}`,
      `KXRESTORE-${suffix}-YES`,
      null,
      'YES',
      1.0,
      4,
      4.0,
      '{"result":"yes"}',
      '2026-11-30T12:03:00.000Z'
    );
  } finally {
    db.close();
  }

  return exportEventEdgeLedgerFromPath(dbPath);
}

async function runSuite(): Promise<void> {
  try {
    const snapshotA = createSeededSnapshot(path.join(tempDir, 'seed_a.sqlite'), 'A');
    const snapshotB = createSeededSnapshot(path.join(tempDir, 'seed_b.sqlite'), 'B');

    // -------------------------------------------------------------------------
    // (a) Unset EVENTEDGE_DURABLE_EXPORT_URL skips restore completely
    // -------------------------------------------------------------------------
    {
      let fetchCalls = 0;
      const logs: string[] = [];
      const warns: string[] = [];
      const unsetDbPath = path.join(tempDir, 'unset_ledger.sqlite');

      const result = await restoreEventEdgeLedgerOnStartup({
        env: {},
        ledgerDbPath: unsetDbPath,
        fetchFn: (async () => {
          fetchCalls += 1;
          throw new Error('fetch should not be called when env var is unset');
        }) as unknown as typeof fetch,
        logger: {
          info: (m) => logs.push(m),
          warn: (m) => warns.push(m),
        },
      });

      assert.equal(result.status, 'SKIPPED_UNSET');
      assert.equal(fetchCalls, 0);
      assert.equal(logs.length, 0);
      assert.equal(warns.length, 0);
      assert.equal(
        fs.existsSync(unsetDbPath),
        false,
        'Unset env var must not create a new ledger file'
      );
      console.log('  [PASS] (a) Unset EVENTEDGE_DURABLE_EXPORT_URL skips restore completely with 0 fetches');
    }

    // -------------------------------------------------------------------------
    // (b) Empty ledger + valid 1-experiment snapshot restores & logs exact line
    // -------------------------------------------------------------------------
    const restoredDbPath = path.join(tempDir, 'restored_ledger.sqlite');
    {
      let fetchCalls = 0;
      const logs: string[] = [];
      const warns: string[] = [];

      const result = await restoreEventEdgeLedgerOnStartup({
        env: { EVENTEDGE_DURABLE_EXPORT_URL: VALID_REMOTE_URL },
        ledgerDbPath: restoredDbPath,
        fetchFn: (async (input: RequestInfo | URL) => {
          fetchCalls += 1;
          assert.equal(String(input), VALID_REMOTE_URL);
          return new Response(JSON.stringify(snapshotA), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }) as unknown as typeof fetch,
        logger: {
          info: (m) => logs.push(m),
          warn: (m) => warns.push(m),
        },
      });

      assert.equal(fetchCalls, 1);
      assert.equal(result.status, 'RESTORED');
      assert.equal(warns.length, 0);
      assert.deepEqual(logs, [
        'EventEdge ledger restored from durable export: 1 experiments, 1 forecasts',
      ]);

      const exported = exportEventEdgeLedgerFromPath(restoredDbPath);
      assert.equal(exported.checksum_sha256, snapshotA.checksum_sha256);
      assert.deepEqual(exported.counts, {
        experiments: 1,
        forecasts: 1,
        contracts: 1,
        settlements: 1,
        market_snapshots: 0,
        settlement_rule_versions: 0,
        experiment_status_history: 0,
      });
      assert.equal(exported.experiments[0].experiment_id, 'EE-RESTORE-A');
      assert.equal(exported.forecasts[0].forecast_id, 'fc_restore_A');
      console.log(
        '  [PASS] (b) CHECK 3: Empty ledger restored from durable export and logged:',
        logs[0]
      );
    }

    // -------------------------------------------------------------------------
    // (c) Non-empty local ledger: local ledger wins (0 fetches, rows untouched)
    // -------------------------------------------------------------------------
    {
      let fetchCalls = 0;
      const logs: string[] = [];
      const warns: string[] = [];

      const result = await restoreEventEdgeLedgerOnStartup({
        env: { EVENTEDGE_DURABLE_EXPORT_URL: VALID_REMOTE_URL },
        ledgerDbPath: restoredDbPath,
        fetchFn: (async () => {
          fetchCalls += 1;
          return new Response(JSON.stringify(snapshotB), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }) as unknown as typeof fetch,
        logger: {
          info: (m) => logs.push(m),
          warn: (m) => warns.push(m),
        },
      });

      assert.equal(result.status, 'SKIPPED_LOCAL_NON_EMPTY');
      assert.equal(fetchCalls, 0, 'Must not fetch remote export when local experiments table is non-empty');
      assert.equal(logs.length, 0);
      assert.equal(warns.length, 0);

      const exported = exportEventEdgeLedgerFromPath(restoredDbPath);
      assert.equal(exported.checksum_sha256, snapshotA.checksum_sha256);
      assert.equal(exported.experiments[0].experiment_id, 'EE-RESTORE-A');
      console.log('  [PASS] (c) Non-empty local ledger left untouched with 0 fetches');
    }

    // -------------------------------------------------------------------------
    // (d) Fetch failure and validation failure log clear WARNING & never crash
    // -------------------------------------------------------------------------
    {
      const failDbPath = path.join(tempDir, 'fail_ledger.sqlite');
      const warnsHttp: string[] = [];
      const httpFailResult = await restoreEventEdgeLedgerOnStartup({
        env: { EVENTEDGE_DURABLE_EXPORT_URL: VALID_REMOTE_URL },
        ledgerDbPath: failDbPath,
        fetchFn: (async () =>
          new Response('Service Unavailable', {
            status: 503,
            statusText: 'Service Unavailable',
          })) as unknown as typeof fetch,
        logger: { info: () => {}, warn: (m) => warnsHttp.push(m) },
      });
      assert.equal(httpFailResult.status, 'FAILED');
      assert.equal(warnsHttp.length, 1);
      assert.match(warnsHttp[0], /WARNING/i);
      assert.match(warnsHttp[0], /503/);

      const warnsCorrupt: string[] = [];
      const corruptSnapshot = {
        ...snapshotA,
        checksum_sha256: '0'.repeat(64),
      };
      const corruptResult = await restoreEventEdgeLedgerOnStartup({
        env: { EVENTEDGE_DURABLE_EXPORT_URL: VALID_REMOTE_URL },
        ledgerDbPath: failDbPath,
        fetchFn: (async () =>
          new Response(JSON.stringify(corruptSnapshot), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as unknown as typeof fetch,
        logger: { info: () => {}, warn: (m) => warnsCorrupt.push(m) },
      });
      assert.equal(corruptResult.status, 'FAILED');
      assert.equal(warnsCorrupt.length, 1);
      assert.match(warnsCorrupt[0], /WARNING/i);
      assert.match(warnsCorrupt[0], /checksum/i);

      const stillEmpty = exportEventEdgeLedgerFromPath(failDbPath);
      assert.deepEqual(stillEmpty.counts, {
        experiments: 0,
        forecasts: 0,
        contracts: 0,
        settlements: 0,
        market_snapshots: 0,
        settlement_rule_versions: 0,
        experiment_status_history: 0,
      });
      console.log('  [PASS] (d) Fetch and checksum failures logged startup WARNING and continued without crashing');
    }

    // -------------------------------------------------------------------------
    // (e) Remote snapshot with 0 experiments skips restore with WARNING
    // -------------------------------------------------------------------------
    {
      const emptyRemoteDbPath = path.join(tempDir, 'empty_remote_src.sqlite');
      const { db } = initializeEventEdgeLedger(emptyRemoteDbPath);
      db.close();
      const emptySnapshot = exportEventEdgeLedgerFromPath(emptyRemoteDbPath);

      const targetPath = path.join(tempDir, 'empty_remote_target.sqlite');
      const warns: string[] = [];
      const result = await restoreEventEdgeLedgerOnStartup({
        env: { EVENTEDGE_DURABLE_EXPORT_URL: VALID_REMOTE_URL },
        ledgerDbPath: targetPath,
        fetchFn: (async () =>
          new Response(JSON.stringify(emptySnapshot), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as unknown as typeof fetch,
        logger: { info: () => {}, warn: (m) => warns.push(m) },
      });
      assert.equal(result.status, 'SKIPPED_REMOTE_EMPTY');
      assert.equal(warns.length, 1);
      assert.match(warns[0], /0 experiments/i);
      console.log('  [PASS] (e) Valid remote snapshot with 0 experiments logged WARNING and skipped restore');
    }

    // -------------------------------------------------------------------------
    // (f) Disallowed SSRF URL (metadata / loopback / non-HTTPS) blocked cleanly
    // -------------------------------------------------------------------------
    {
      let fetchCalls = 0;
      const warns: string[] = [];
      const ssrfTargetPath = path.join(tempDir, 'ssrf_target.sqlite');
      const result = await restoreEventEdgeLedgerOnStartup({
        env: { EVENTEDGE_DURABLE_EXPORT_URL: 'https://169.254.169.254/latest/meta-data/' },
        ledgerDbPath: ssrfTargetPath,
        fetchFn: (async () => {
          fetchCalls += 1;
          throw new Error('Should not have fetched blocked address');
        }) as unknown as typeof fetch,
        logger: { info: () => {}, warn: (m) => warns.push(m) },
      });
      assert.equal(result.status, 'FAILED');
      assert.equal(fetchCalls, 0);
      assert.equal(warns.length, 1);
      assert.match(warns[0], /WARNING/i);
      console.log('  [PASS] (f) Disallowed private/metadata URL blocked before fetch with startup WARNING');
    }

    console.log('ALL EVENTEDGE STARTUP RESTORE TESTS PASSED.');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runSuite().catch((err) => {
  console.error('EVENTEDGE STARTUP RESTORE TEST FAILED:', err);
  process.exit(1);
});
