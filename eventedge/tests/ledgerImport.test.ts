/**
 * EventEdge Ledger Import Endpoint Verification Suite
 *
 * Verifies POST /api/eventedge/ledger/import:
 *  1) Enforces existing app authentication (401 without token or with invalid token).
 *  2) Round-trip test: import a valid snapshot into an empty ledger -> HTTP 200 with
 *     exact imported counts -> subsequent export produces the IDENTICAL checksum_sha256
 *     and identical rows, and all append-only BEFORE DELETE triggers remain intact.
 *  3) Corrupted checksum is rejected with HTTP 400 (CHECKSUM_MISMATCH) and leaves
 *     both empty and populated ledgers completely untouched.
 *  4) Mismatched schema_version and mismatched counts are rejected with HTTP 400
 *     and leave the ledger untouched.
 *  5) Overwrite safety rule: importing into a ledger with non-empty experiments is
 *     refused with HTTP 409 unless confirm_overwrite: true is explicitly supplied;
 *     with confirm_overwrite: true, atomically replaces all four tables, round-trips
 *     identically, and preserves all immutability triggers.
 *
 * Run with: npx tsx eventedge/tests/ledgerImport.test.ts
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  EVENTEDGE_LEDGER_EXPORT_SCHEMA_VERSION,
  exportEventEdgeLedgerFromPath,
  initializeEventEdgeLedger,
  registerExperiment,
  saveForecast,
  type EventEdgeLedgerExportPayload,
  type EventEdgeLedgerImportResult,
} from '../index';

const tempEnvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eventedge-import-env-'));
process.env.QUANTPULSE_TEST_MODE = 'true';
process.env.QUANTPULSE_VAULT_LEDGER_PATH = path.join(tempEnvDir, 'vault-ledger.json');
process.env.QUANTPULSE_EXEC_IDEMPOTENCY_PATH = path.join(tempEnvDir, 'exec-idempotency.json');
process.env.QUANTPULSE_RISK_GUARD_PATH = path.join(tempEnvDir, 'risk-guard-ledger.json');
delete process.env.STRICT_API_AUTH_REQUIRED;

function seedSampleLedger(
  dbPath: string,
  suffix: string
): EventEdgeLedgerExportPayload {
  const { db } = initializeEventEdgeLedger(dbPath);
  try {
    const exp = registerExperiment(db, {
      experimentId: `EE-IMPORT-${suffix}`,
      title: `Import Round-Trip Experiment ${suffix}`,
      hypothesis: `Hypothesis ${suffix} for ledger import verification.`,
      killCriteria: `Kill criteria ${suffix}.`,
      sampleDefinition: `Sample definition ${suffix}.`,
      modelVersion: 'ee-ensemble-v1.0.0',
      configHash: (suffix.toLowerCase().repeat(64)).slice(0, 64),
      notes: `Seeded ${suffix}`,
      supersedes: null,
      voidReason: null,
      registeredAt: '2026-11-30T11:00:00.000Z',
    });

    db.prepare(
      `INSERT INTO contract_lifecycle_history (
        transition_id, market_id, from_state, to_state, reason, actor, rule_version_id, transitioned_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      `lch_import_${suffix}`,
      `KXTEST-${suffix}-YES`,
      'AUDIT_PENDING',
      'APPROVED',
      `Seeded approved contract ${suffix}`,
      'import_test_seed',
      null,
      '2026-11-30T11:01:00.000Z'
    );

    saveForecast(db, {
      forecastId: `fc_import_${suffix}`,
      experimentId: exp.experimentId,
      marketId: `KXTEST-${suffix}-YES`,
      eventId: `KXTEST-${suffix}`,
      eventFamilyId: 'KXTEST',
      eventFamilyDerivationVersion: 'ee-family-v1',
      forecastStage: 'p_ensemble',
      status: 'FORECAST',
      probability: suffix === 'A' ? 0.64 : 0.37,
      uncertaintyInterval: {
        lower: 0.25,
        upper: 0.75,
        method: 'beta_credible_95',
      },
      extremeProbabilityJustified: false,
      extremeProbabilityJustification: null,
      abstentionReasons: [],
      modelVersion: 'ee-ensemble-v1.0.0',
      configHash: exp.configHash,
      codeCommitHash: 'commit_import_test',
      dataSnapshotId: `snap_import_${suffix}`,
      baseRateVersion: 'ee-baserate-v1.0.0',
      ensembleVersion: 'ee-ensemble-v1.0.0',
      ruleVersionId: null,
      componentForecastIds: [],
      ensembleMetadata: null,
      referenceClass: null,
      featureMetadata: { batch: suffix },
      forecastTimestamp: '2026-11-30T11:02:00.000Z',
    });

    db.prepare(
      `INSERT INTO settlements (
        settlement_id, venue, event_ticker, market_ticker, rule_version_id,
        outcome, settlement_price_usd, settled_contracts, payout_usd,
        raw_settlement_json, settled_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      `settle_import_${suffix}`,
      'KALSHI',
      `KXTEST-${suffix}`,
      `KXTEST-${suffix}-YES`,
      null,
      suffix === 'A' ? 'YES' : 'NO',
      suffix === 'A' ? 1.0 : 0.0,
      5,
      suffix === 'A' ? 5.0 : 0.0,
      `{"result":"${suffix === 'A' ? 'yes' : 'no'}"}`,
      '2026-11-30T11:03:00.000Z'
    );
  } finally {
    db.close();
  }

  return exportEventEdgeLedgerFromPath(dbPath);
}

function assertDeleteTriggersIntact(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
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
    assert.equal(
      triggers.length,
      8,
      `Expected all 7 BEFORE DELETE immutability triggers + lifecycle revision hook intact, found ${triggers.length}`
    );

    assert.throws(
      () => db.exec(`DELETE FROM experiments`),
      /immutable: DELETE forbidden/i,
      'experiments BEFORE DELETE trigger must still block DELETE after import'
    );
  } finally {
    db.close();
  }
}

async function runSuite(): Promise<void> {
  const { setCustomTokenVerifier } = await import('../../src/server/phase1Security');
  const { app } = await import('../../server');

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert(address && typeof address === 'object', 'Failed to bind ephemeral test port');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const validToken = 'eventedge-import-test-valid-token';
  setCustomTokenVerifier(async (token: string) => {
    if (token === validToken) {
      return { uid: 'test-operator-uid', email: 'operator@eventedge.test' } as any;
    }
    return null;
  });

  const previousLedgerEnv = process.env.EVENTEDGE_LEDGER_DB;
  const latestSchemaVersion = EVENTEDGE_LEDGER_EXPORT_SCHEMA_VERSION;

  try {
    // Prepare two distinct valid exported snapshots (A and B)
    const snapshotA = seedSampleLedger(path.join(tempEnvDir, 'source_a.sqlite'), 'A');
    const snapshotB = seedSampleLedger(path.join(tempEnvDir, 'source_b.sqlite'), 'B');
    assert.notEqual(snapshotA.checksum_sha256, snapshotB.checksum_sha256);

    // Target empty ledger initialized at current schema
    const targetDbPath = path.join(tempEnvDir, 'target_ledger.sqlite');
    const initTarget = initializeEventEdgeLedger(targetDbPath);
    initTarget.db.close();
    process.env.EVENTEDGE_LEDGER_DB = targetDbPath;

    // -------------------------------------------------------------------------
    // 1) Auth enforcement: 401 without token or invalid token
    // -------------------------------------------------------------------------
    const noAuthRes = await fetch(`${baseUrl}/api/eventedge/ledger/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(snapshotA),
    });
    assert.equal(noAuthRes.status, 401);
    const noAuthBody = (await noAuthRes.json()) as Record<string, unknown>;
    assert.equal(noAuthBody.code, 'FIREBASE_ID_TOKEN_REQUIRED');

    const badAuthRes = await fetch(`${baseUrl}/api/eventedge/ledger/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer bad-token',
      },
      body: JSON.stringify(snapshotA),
    });
    assert.equal(badAuthRes.status, 401);
    console.log('  [PASS] 1) POST /api/eventedge/ledger/import enforces Firebase ID token auth (401 on missing/invalid token)');

    // -------------------------------------------------------------------------
    // 2) Corrupted checksum rejected (400) & leaves empty ledger untouched
    // -------------------------------------------------------------------------
    const corruptedChecksumSnapshot = {
      ...snapshotA,
      checksum_sha256: snapshotA.checksum_sha256.replace(/^[0-9a-f]/, (ch) =>
        ch === '0' ? '1' : '0'
      ),
    };
    const corruptRes = await fetch(`${baseUrl}/api/eventedge/ledger/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${validToken}`,
      },
      body: JSON.stringify(corruptedChecksumSnapshot),
    });
    assert.equal(corruptRes.status, 400);
    const corruptBody = (await corruptRes.json()) as Record<string, unknown>;
    assert.equal(corruptBody.code, 'CHECKSUM_MISMATCH');

    const afterCorruptExport = exportEventEdgeLedgerFromPath(targetDbPath);
    assert.deepEqual(afterCorruptExport.counts, {
      experiments: 0,
      forecasts: 0,
      contracts: 0,
      settlements: 0,
      market_snapshots: 0,
      settlement_rule_versions: 0,
      experiment_status_history: 0,
    });
    console.log('  [PASS] 2) Corrupted checksum rejected with HTTP 400 (CHECKSUM_MISMATCH) and left empty ledger untouched');

    // -------------------------------------------------------------------------
    // 3) Schema version mismatch and counts mismatch rejected (400)
    // -------------------------------------------------------------------------
    const wrongSchemaRes = await fetch(`${baseUrl}/api/eventedge/ledger/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${validToken}`,
      },
      body: JSON.stringify({
        ...snapshotA,
        schema_version: latestSchemaVersion - 1,
      }),
    });
    assert.equal(wrongSchemaRes.status, 400);
    assert.equal(((await wrongSchemaRes.json()) as Record<string, unknown>).code, 'SCHEMA_VERSION_MISMATCH');

    const wrongCountsRes = await fetch(`${baseUrl}/api/eventedge/ledger/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${validToken}`,
      },
      body: JSON.stringify({
        ...snapshotA,
        counts: { ...snapshotA.counts, forecasts: 99 },
      }),
    });
    assert.equal(wrongCountsRes.status, 400);
    assert.equal(((await wrongCountsRes.json()) as Record<string, unknown>).code, 'COUNTS_MISMATCH');
    console.log('  [PASS] 3) Schema version mismatch and counts mismatch rejected with HTTP 400');

    // -------------------------------------------------------------------------
    // 4) Round-trip: import snapshotA into empty ledger -> export matches checksum
    // -------------------------------------------------------------------------
    const importARes = await fetch(`${baseUrl}/api/eventedge/ledger/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${validToken}`,
      },
      body: JSON.stringify(snapshotA),
    });
    assert.equal(importARes.status, 200);
    const importABody = (await importARes.json()) as EventEdgeLedgerImportResult;
    assert.equal(importABody.imported, true);
    assert.equal(importABody.schema_version, latestSchemaVersion);
    assert.deepEqual(importABody.counts, {
      experiments: 1,
      forecasts: 1,
      contracts: 1,
      settlements: 1,
      market_snapshots: 0,
      settlement_rule_versions: 0,
      experiment_status_history: 0,
    });
    assert.equal(importABody.checksum_sha256, snapshotA.checksum_sha256);

    const exportAfterARes = await fetch(`${baseUrl}/api/eventedge/ledger/export`, {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    assert.equal(exportAfterARes.status, 200);
    const exportAfterA = (await exportAfterARes.json()) as EventEdgeLedgerExportPayload;
    assert.equal(
      exportAfterA.checksum_sha256,
      snapshotA.checksum_sha256,
      'Export after import must produce the exact identical checksum_sha256'
    );
    assert.deepEqual(exportAfterA.counts, snapshotA.counts);
    assert.deepEqual(exportAfterA.experiments, snapshotA.experiments);
    assert.deepEqual(exportAfterA.forecasts, snapshotA.forecasts);
    assert.deepEqual(exportAfterA.contracts, snapshotA.contracts);
    assert.deepEqual(exportAfterA.settlements, snapshotA.settlements);
    assertDeleteTriggersIntact(targetDbPath);
    console.log('  [PASS] 4) Round-trip import into empty ledger succeeded and export produced identical checksum_sha256');

    // -------------------------------------------------------------------------
    // 5) Corrupted checksum on populated ledger rejected (400) & leaves A intact
    // -------------------------------------------------------------------------
    const tamperedPayloadB = {
      ...snapshotB,
      experiments: [{ ...snapshotB.experiments[0], title: 'Tampered Title' }],
      // checksum_sha256 intentionally kept from untampered snapshotB
    };
    const tamperedRes = await fetch(`${baseUrl}/api/eventedge/ledger/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${validToken}`,
      },
      body: JSON.stringify({ ...tamperedPayloadB, confirm_overwrite: true }),
    });
    assert.equal(tamperedRes.status, 400);
    assert.equal(((await tamperedRes.json()) as Record<string, unknown>).code, 'CHECKSUM_MISMATCH');
    const afterTamperedExport = exportEventEdgeLedgerFromPath(targetDbPath);
    assert.equal(afterTamperedExport.checksum_sha256, snapshotA.checksum_sha256);
    console.log('  [PASS] 5) Tampered payload rejected with HTTP 400 and left populated ledger untouched');

    // -------------------------------------------------------------------------
    // 6) Overwrite guard: 409 without confirm_overwrite: true; 200 with it
    // -------------------------------------------------------------------------
    const conflictRes = await fetch(`${baseUrl}/api/eventedge/ledger/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${validToken}`,
      },
      body: JSON.stringify(snapshotB),
    });
    assert.equal(conflictRes.status, 409);
    const conflictBody = (await conflictRes.json()) as Record<string, unknown>;
    assert.equal(conflictBody.code, 'LEDGER_OVERWRITE_CONFLICT');
    assert.equal(exportEventEdgeLedgerFromPath(targetDbPath).checksum_sha256, snapshotA.checksum_sha256);

    const overwriteRes = await fetch(`${baseUrl}/api/eventedge/ledger/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${validToken}`,
      },
      body: JSON.stringify({ ...snapshotB, confirm_overwrite: true }),
    });
    assert.equal(overwriteRes.status, 200);
    const overwriteBody = (await overwriteRes.json()) as EventEdgeLedgerImportResult;
    assert.deepEqual(overwriteBody.counts, snapshotB.counts);
    assert.equal(overwriteBody.checksum_sha256, snapshotB.checksum_sha256);

    const exportAfterB = exportEventEdgeLedgerFromPath(targetDbPath);
    assert.equal(exportAfterB.checksum_sha256, snapshotB.checksum_sha256);
    assert.deepEqual(exportAfterB.experiments, snapshotB.experiments);
    assertDeleteTriggersIntact(targetDbPath);
    console.log('  [PASS] 6) Overwrite guard refused with HTTP 409 without confirm_overwrite, succeeded with confirm_overwrite: true, and kept triggers intact');

    console.log('ALL EVENTEDGE LEDGER IMPORT TESTS PASSED.');
  } finally {
    if (previousLedgerEnv === undefined) {
      delete process.env.EVENTEDGE_LEDGER_DB;
    } else {
      process.env.EVENTEDGE_LEDGER_DB = previousLedgerEnv;
    }
    setCustomTokenVerifier(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tempEnvDir, { recursive: true, force: true });
  }
}

runSuite().catch((err) => {
  console.error('EVENTEDGE LEDGER IMPORT TEST FAILED:', err);
  process.exit(1);
});
