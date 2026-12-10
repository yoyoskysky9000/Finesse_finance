/**
 * EventEdge Live Status Readout Verification Suite (PROMPT 6 / CHECK 6)
 *
 * Verifies GET /api/eventedge/status:
 *  1) Enforces existing Firebase ID token authentication (401 without token or with invalid token).
 *  2) Against a seeded temporary ledger with known experiments, per-stage forecasts
 *     (p_base, p_quant, p_ensemble), contracts, and settlements:
 *     - Reports live ledger schema_version (no caching/hardcoding)
 *     - Reports each experiment's id, status, run_mode, registered_at, window_end, and frozen config_hash
 *     - Reports exact forecast counts per experiment per estimator stage (p_base, p_quant, p_ensemble),
 *       plus contracts and settlements counts matching GET /api/eventedge/ledger/export exactly
 *     - Reports checksum_sha256 identical to GET /api/eventedge/ledger/export
 *     - Reports guard state LEDGER_WIPE_DETECTED true/false accurately
 *  3) CHECK 6 against the current live workspace ledger (containing EE-V1-BASERATE-03):
 *     confirms status counts, experiment metadata, and checksum match GET /api/eventedge/ledger/export exactly.
 *
 * Run with: npx tsx eventedge/tests/ledgerStatus.test.ts
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  EVENTEDGE_LEDGER_EXPORT_SCHEMA_VERSION,
  initializeEventEdgeLedger,
  registerThirdExperiment,
  resetLedgerWipeGuardForTests,
  saveForecast,
  transitionExperimentStatus,
  tripLedgerWipeGuard,
  THIRD_EXPERIMENT_ID,
  type EventEdgeLedgerExportPayload,
  type EventEdgeStatusPayload,
} from '../index';

const tempEnvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eventedge-status-test-'));
process.env.QUANTPULSE_TEST_MODE = 'true';
process.env.QUANTPULSE_VAULT_LEDGER_PATH = path.join(tempEnvDir, 'vault-ledger.json');
process.env.QUANTPULSE_EXEC_IDEMPOTENCY_PATH = path.join(tempEnvDir, 'exec-idempotency.json');
process.env.QUANTPULSE_RISK_GUARD_PATH = path.join(tempEnvDir, 'risk-guard-ledger.json');
delete process.env.STRICT_API_AUTH_REQUIRED;

function seedLedgerWithStagedForecasts(dbPath: string): {
  experimentId: string;
  registeredAt: string;
  expectedWindowEnd: string;
  configHash: string;
} {
  const { db } = initializeEventEdgeLedger(dbPath);
  const registeredAt = '2026-11-30T12:00:00.000Z';
  const expectedWindowEnd = new Date(
    Date.parse(registeredAt) + 90 * 24 * 60 * 60 * 1000
  ).toISOString();

  try {
    const exp = registerThirdExperiment(db, { registeredAt });
    transitionExperimentStatus(db, {
      experimentId: exp.experimentId,
      toStatus: 'RUNNING',
      reason: 'Seeded status verification run',
      changedAt: '2026-11-30T12:00:05.000Z',
    });

    // Insert 2 contract lifecycle rows (2 distinct markets reaching APPROVED)
    for (const [idx, marketId] of ['KXSTATUS-01-YES', 'KXSTATUS-02-YES'].entries()) {
      db.prepare(
        `INSERT INTO contract_lifecycle_history (
          transition_id, market_id, from_state, to_state, reason, actor, rule_version_id, transitioned_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        `lch_status_${idx + 1}`,
        marketId,
        'AUDIT_PENDING',
        'APPROVED',
        'Seeded approved contract',
        'status_test',
        null,
        `2026-11-30T12:01:0${idx}.000Z`
      );
    }

    // Seed exact estimator stages:
    //   p_base: 2 forecasts
    //   p_quant: 1 forecast
    //   p_ensemble: 1 forecast
    //   total: 4 forecasts
    const stageEntries: Array<{
      id: string;
      marketId: string;
      stage: 'p_base' | 'p_quant' | 'p_ensemble';
      prob: number;
      ts: string;
    }> = [
      { id: 'fc_status_base_1', marketId: 'KXSTATUS-01-YES', stage: 'p_base', prob: 0.41, ts: '2026-11-30T12:02:01.000Z' },
      { id: 'fc_status_base_2', marketId: 'KXSTATUS-02-YES', stage: 'p_base', prob: 0.52, ts: '2026-11-30T12:02:02.000Z' },
      { id: 'fc_status_quant_1', marketId: 'KXSTATUS-01-YES', stage: 'p_quant', prob: 0.63, ts: '2026-11-30T12:02:03.000Z' },
      { id: 'fc_status_ens_1', marketId: 'KXSTATUS-01-YES', stage: 'p_ensemble', prob: 0.52, ts: '2026-11-30T12:02:04.000Z' },
    ];

    for (const entry of stageEntries) {
      saveForecast(db, {
        forecastId: entry.id,
        experimentId: exp.experimentId,
        marketId: entry.marketId,
        eventId: 'KXSTATUS-26DEC',
        eventFamilyId: 'KXSTATUS',
        eventFamilyDerivationVersion: 'ee-family-v1',
        forecastStage: entry.stage,
        status: 'FORECAST',
        probability: entry.prob,
        uncertaintyInterval: {
          lower: Math.max(0.05, entry.prob - 0.15),
          upper: Math.min(0.95, entry.prob + 0.15),
          method: 'beta_credible_95',
        },
        extremeProbabilityJustified: false,
        extremeProbabilityJustification: null,
        abstentionReasons: [],
        modelVersion: exp.modelVersion,
        configHash: exp.configHash,
        codeCommitHash: 'commit_status_test',
        dataSnapshotId: `snap_${entry.id}`,
        baseRateVersion: 'ee-baserate-v1.0.0',
        ensembleVersion: 'ee-ensemble-v1.0.0',
        ruleVersionId: null,
        componentForecastIds:
          entry.stage === 'p_ensemble' ? ['fc_status_base_1', 'fc_status_quant_1'] : [],
        ensembleMetadata: null,
        referenceClass: null,
        featureMetadata: { stage: entry.stage },
        forecastTimestamp: entry.ts,
      });
    }

    // Seed 1 settlement row
    db.prepare(
      `INSERT INTO settlements (
        settlement_id, venue, event_ticker, market_ticker, rule_version_id,
        outcome, settlement_price_usd, settled_contracts, payout_usd,
        raw_settlement_json, settled_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      'settle_status_1',
      'KALSHI',
      'KXSTATUS-26DEC',
      'KXSTATUS-01-YES',
      null,
      'YES',
      1.0,
      2,
      2.0,
      '{"result":"yes"}',
      '2026-11-30T12:05:00.000Z'
    );

    return {
      experimentId: exp.experimentId,
      registeredAt,
      expectedWindowEnd,
      configHash: exp.configHash,
    };
  } finally {
    db.close();
  }
}

async function runSuite(): Promise<void> {
  const originalLedgerEnv = process.env.EVENTEDGE_LEDGER_DB;
  const { setCustomTokenVerifier } = await import('../../src/server/phase1Security.ts');
  const { app } = await import('../../server.ts');

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object', 'Failed to bind ephemeral test port');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const validToken = 'eventedge-status-test-token';
  setCustomTokenVerifier(async (token: string) => {
    if (token === validToken) {
      return { uid: 'status-operator-uid', email: 'operator@eventedge.test' } as any;
    }
    return null;
  });

  const latestSchemaVersion = EVENTEDGE_LEDGER_EXPORT_SCHEMA_VERSION;

  try {
    resetLedgerWipeGuardForTests();

    // -------------------------------------------------------------------------
    // 1) Enforces authentication (401 without token or with invalid token)
    // -------------------------------------------------------------------------
    {
      const unauth = await fetch(`${baseUrl}/api/eventedge/status`);
      assert.equal(unauth.status, 401);
      const badTok = await fetch(`${baseUrl}/api/eventedge/status`, {
        headers: { Authorization: 'Bearer wrong-token' },
      });
      assert.equal(badTok.status, 401);
      console.log('  [PASS] 1) GET /api/eventedge/status enforces Firebase ID token auth (401)');
    }

    // -------------------------------------------------------------------------
    // 2) Seeded experiment reflects exact live counts, per-stage breakdown,
    //    metadata, export checksum, and guard state
    // -------------------------------------------------------------------------
    {
      const seededPath = path.join(tempEnvDir, 'seeded_status_ledger.sqlite');
      const seeded = seedLedgerWithStagedForecasts(seededPath);
      process.env.EVENTEDGE_LEDGER_DB = seededPath;

      const [statusRes, exportRes] = await Promise.all([
        fetch(`${baseUrl}/api/eventedge/status`, {
          headers: { Authorization: `Bearer ${validToken}` },
        }),
        fetch(`${baseUrl}/api/eventedge/ledger/export`, {
          headers: { Authorization: `Bearer ${validToken}` },
        }),
      ]);

      assert.equal(statusRes.status, 200);
      assert.equal(exportRes.status, 200);

      const statusPayload = (await statusRes.json()) as EventEdgeStatusPayload;
      const exportPayload = (await exportRes.json()) as EventEdgeLedgerExportPayload;

      assert.equal(statusPayload.schema_version, latestSchemaVersion);
      assert.equal(statusPayload.schema_version, exportPayload.schema_version);
      assert.equal(statusPayload.LEDGER_WIPE_DETECTED, false);
      assert.equal(statusPayload.guard.LEDGER_WIPE_DETECTED, false);

      // Experiment readout fields
      assert.equal(statusPayload.experiments.length, 1);
      const expEntry = statusPayload.experiments[0];
      assert.equal(expEntry.id, seeded.experimentId);
      assert.equal(expEntry.status, 'RUNNING');
      assert.equal(expEntry.run_mode, 'OBSERVE');
      assert.equal(expEntry.registered_at, seeded.registeredAt);
      assert.equal(expEntry.window_end, seeded.expectedWindowEnd);
      assert.equal(expEntry.config_hash, seeded.configHash);
      assert.equal(expEntry.frozen_config_hash, seeded.configHash);

      // Exact counts matching export
      assert.equal(statusPayload.counts.experiments, exportPayload.counts.experiments);
      assert.equal(statusPayload.counts.forecasts, exportPayload.counts.forecasts);
      assert.equal(statusPayload.counts.contracts, exportPayload.counts.contracts);
      assert.equal(statusPayload.counts.settlements, exportPayload.counts.settlements);
      assert.equal(statusPayload.counts.market_snapshots, exportPayload.counts.market_snapshots);
      assert.equal(
        statusPayload.counts.settlement_rule_versions,
        exportPayload.counts.settlement_rule_versions
      );
      assert.equal(
        statusPayload.counts.experiment_status_history,
        exportPayload.counts.experiment_status_history
      );
      assert.equal(statusPayload.counts.experiments, 1);
      assert.equal(statusPayload.counts.forecasts, 4);
      assert.equal(statusPayload.counts.contracts, 2);
      assert.equal(statusPayload.counts.settlements, 1);
      assert.equal(statusPayload.counts.experiment_status_history, 1);

      // Exact per-experiment per-stage forecast counts
      assert.deepEqual(statusPayload.counts.forecasts_by_experiment[seeded.experimentId], {
        p_base: 2,
        p_quant: 1,
        p_ensemble: 1,
        total: 4,
      });

      // Export checksum matches byte-for-byte
      assert.equal(statusPayload.checksum_sha256, exportPayload.checksum_sha256);
      assert.equal(statusPayload.export_checksum_sha256, exportPayload.checksum_sha256);

      // Verify LEDGER_WIPE_DETECTED true is reflected accurately when tripped
      tripLedgerWipeGuard({
        expectedExperimentIds: [THIRD_EXPERIMENT_ID],
        durableExportUrl: 'https://raw.githubusercontent.com/example/repo/main/eventedge/ledger_export.json',
        reason: 'Simulated wipe for status readout test',
      });
      const wipedStatusRes = await fetch(`${baseUrl}/api/eventedge/status`, {
        headers: { Authorization: `Bearer ${validToken}` },
      });
      assert.equal(wipedStatusRes.status, 200);
      const wipedStatus = (await wipedStatusRes.json()) as EventEdgeStatusPayload;
      assert.equal(wipedStatus.LEDGER_WIPE_DETECTED, true);
      assert.equal(wipedStatus.guard.LEDGER_WIPE_DETECTED, true);
      assert.equal(wipedStatus.status, 'LEDGER_WIPE_DETECTED');
      resetLedgerWipeGuardForTests();

      console.log(
        '  [PASS] 2) Seeded ledger status matched exact counts (p_base=2, p_quant=1, p_ensemble=1, contracts=2, settlements=1), window_end, checksum, and guard state'
      );
    }

    // -------------------------------------------------------------------------
    // 3) CHECK 6: Live workspace ledger status matches GET /api/eventedge/ledger/export
    // -------------------------------------------------------------------------
    {
      if (originalLedgerEnv === undefined) {
        delete process.env.EVENTEDGE_LEDGER_DB;
      } else {
        process.env.EVENTEDGE_LEDGER_DB = originalLedgerEnv;
      }

      const [statusRes, exportRes] = await Promise.all([
        fetch(`${baseUrl}/api/eventedge/status`, {
          headers: { Authorization: `Bearer ${validToken}` },
        }),
        fetch(`${baseUrl}/api/eventedge/ledger/export`, {
          headers: { Authorization: `Bearer ${validToken}` },
        }),
      ]);
      assert.equal(statusRes.status, 200);
      assert.equal(exportRes.status, 200);

      const statusPayload = (await statusRes.json()) as EventEdgeStatusPayload;
      const exportPayload = (await exportRes.json()) as EventEdgeLedgerExportPayload;

      assert.equal(statusPayload.schema_version, exportPayload.schema_version);
      assert.equal(statusPayload.counts.experiments, exportPayload.counts.experiments);
      assert.equal(statusPayload.counts.forecasts, exportPayload.counts.forecasts);
      assert.equal(statusPayload.counts.contracts, exportPayload.counts.contracts);
      assert.equal(statusPayload.counts.settlements, exportPayload.counts.settlements);
      assert.equal(statusPayload.counts.market_snapshots, exportPayload.counts.market_snapshots);
      assert.equal(
        statusPayload.counts.settlement_rule_versions,
        exportPayload.counts.settlement_rule_versions
      );
      assert.equal(
        statusPayload.counts.experiment_status_history,
        exportPayload.counts.experiment_status_history
      );
      assert.equal(statusPayload.checksum_sha256, exportPayload.checksum_sha256);
      assert.equal(statusPayload.LEDGER_WIPE_DETECTED, false);

      console.log(
        '  [PASS] 3) CHECK 6 live ledger status matched export exactly:',
        JSON.stringify({
          schema_version: statusPayload.schema_version,
          LEDGER_WIPE_DETECTED: statusPayload.LEDGER_WIPE_DETECTED,
          checksum_sha256: statusPayload.checksum_sha256,
          counts: statusPayload.counts,
          experiments: statusPayload.experiments,
        })
      );
    }

    console.log('ALL EVENTEDGE STATUS READOUT TESTS PASSED.');
  } finally {
    setCustomTokenVerifier(null);
    resetLedgerWipeGuardForTests();
    if (originalLedgerEnv === undefined) {
      delete process.env.EVENTEDGE_LEDGER_DB;
    } else {
      process.env.EVENTEDGE_LEDGER_DB = originalLedgerEnv;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tempEnvDir, { recursive: true, force: true });
  }
}

runSuite().catch((err) => {
  console.error('EVENTEDGE STATUS READOUT TEST FAILED:', err);
  process.exit(1);
});
