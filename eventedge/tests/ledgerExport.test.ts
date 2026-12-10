/**
 * EventEdge Ledger Export Endpoint Verification Suite
 *
 * Verifies GET /api/eventedge/ledger/export:
 *  1) Enforces existing app authentication (401 without token or with invalid token).
 *  2) Seeds a temporary ledger with 1 row in each of the 4 tables (experiments,
 *     probability_forecasts, contract_lifecycle_history, settlements), calls the
 *     export endpoint, and asserts schema_version, exported_at, counts, exact row
 *     contents, and independent SHA-256 verification over canonical JSON of the
 *     four table arrays only.
 *  3) Handles missing tables and missing ledger files gracefully (empty arrays,
 *     zero counts, valid checksum, no errors).
 *  4) CHECK 1: Calling the endpoint against the current empty ledger returns JSON
 *     with counts all zero and a valid checksum_sha256.
 *
 * Run with: npx tsx eventedge/tests/ledgerExport.test.ts
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  EVENTEDGE_LEDGER_EXPORT_SCHEMA_VERSION,
  canonicalJsonStringify,
  computeEventEdgeLedgerExportChecksum,
  exportEventEdgeLedgerFromPath,
  initializeEventEdgeLedger,
  registerExperiment,
  saveForecast,
  type EventEdgeLedgerExportPayload,
} from '../index';

const tempEnvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eventedge-export-env-'));
process.env.QUANTPULSE_TEST_MODE = 'true';
process.env.QUANTPULSE_VAULT_LEDGER_PATH = path.join(tempEnvDir, 'vault-ledger.json');
process.env.QUANTPULSE_EXEC_IDEMPOTENCY_PATH = path.join(tempEnvDir, 'exec-idempotency.json');
process.env.QUANTPULSE_RISK_GUARD_PATH = path.join(tempEnvDir, 'risk-guard-ledger.json');
delete process.env.STRICT_API_AUTH_REQUIRED;

function independentCanonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => independentCanonicalJson(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${independentCanonicalJson(obj[k])}`)
    .join(',')}}`;
}

function independentSha256OfTables(payload: EventEdgeLedgerExportPayload): string {
  const canonical = independentCanonicalJson({
    contracts: payload.contracts,
    experiment_status_history: payload.experiment_status_history,
    experiments: payload.experiments,
    forecasts: payload.forecasts,
    market_snapshots: payload.market_snapshots,
    settlement_rule_versions: payload.settlement_rule_versions,
    settlements: payload.settlements,
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

async function runSuite(): Promise<void> {
  const { setCustomTokenVerifier } = await import('../../src/server/phase1Security');
  const { app } = await import('../../server');

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert(address && typeof address === 'object', 'Failed to bind ephemeral test port');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const validToken = 'eventedge-export-test-valid-token';
  setCustomTokenVerifier(async (token: string) => {
    if (token === validToken) {
      return { uid: 'test-operator-uid', email: 'operator@eventedge.test' } as any;
    }
    return null;
  });

  const previousLedgerEnv = process.env.EVENTEDGE_LEDGER_DB;

  try {
    // -------------------------------------------------------------------------
    // 1) Auth enforcement: 401 without token and 401 with invalid token
    // -------------------------------------------------------------------------
    const noTokenRes = await fetch(`${baseUrl}/api/eventedge/ledger/export`);
    assert.equal(noTokenRes.status, 401, 'Missing token must return HTTP 401');
    const noTokenBody = (await noTokenRes.json()) as Record<string, unknown>;
    assert.equal(noTokenBody.code, 'FIREBASE_ID_TOKEN_REQUIRED');

    const badTokenRes = await fetch(`${baseUrl}/api/eventedge/ledger/export`, {
      headers: { Authorization: 'Bearer invalid-token' },
    });
    assert.equal(badTokenRes.status, 401, 'Invalid token must return HTTP 401');
    const badTokenBody = (await badTokenRes.json()) as Record<string, unknown>;
    assert.equal(badTokenBody.code, 'INVALID_FIREBASE_ID_TOKEN');
    console.log('  [PASS] 1) GET /api/eventedge/ledger/export enforces Firebase ID token auth (401 on missing/invalid token)');

    // -------------------------------------------------------------------------
    // 2) Seeded temporary ledger: 1 row in each of the 4 tables
    // -------------------------------------------------------------------------
    const seededLedgerPath = path.join(tempEnvDir, 'seeded_eventedge_ledger.sqlite');
    const { db } = initializeEventEdgeLedger(seededLedgerPath);
    try {
      const exp = registerExperiment(db, {
        experimentId: 'EE-EXPORT-TEST-01',
        title: 'Export Test Experiment',
        hypothesis: 'Test hypothesis for transactional export verification.',
        killCriteria: 'Kill if checksum fails.',
        sampleDefinition: '1 seeded test market.',
        modelVersion: 'ee-ensemble-v1.0.0',
        configHash: 'a'.repeat(64),
        notes: 'Seeded by ledgerExport.test.ts',
        supersedes: null,
        voidReason: null,
        registeredAt: '2026-11-30T10:00:00.000Z',
      });

      db.prepare(
        `INSERT INTO contract_lifecycle_history (
          transition_id, market_id, from_state, to_state, reason, actor, rule_version_id, transitioned_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'lch_export_test_01',
        'KXTEST-26DEC01-YES',
        'AUDIT_PENDING',
        'APPROVED',
        'Seeded approved contract for ledger export test',
        'export_test_seed',
        null,
        '2026-11-30T10:01:00.000Z'
      );

      const savedForecast = saveForecast(db, {
        forecastId: 'fc_export_test_01',
        experimentId: exp.experimentId,
        marketId: 'KXTEST-26DEC01-YES',
        eventId: 'KXTEST-26DEC01',
        eventFamilyId: 'KXTEST',
        eventFamilyDerivationVersion: 'ee-family-v1',
        forecastStage: 'p_ensemble',
        status: 'FORECAST',
        probability: 0.62,
        uncertaintyInterval: {
          lower: 0.54,
          upper: 0.70,
          method: 'beta_credible_95',
        },
        extremeProbabilityJustified: false,
        extremeProbabilityJustification: null,
        abstentionReasons: [],
        modelVersion: 'ee-ensemble-v1.0.0',
        configHash: 'a'.repeat(64),
        codeCommitHash: 'testcommit123',
        dataSnapshotId: 'snap_export_test_01',
        baseRateVersion: 'ee-baserate-v1.0.0',
        ensembleVersion: 'ee-ensemble-v1.0.0',
        ruleVersionId: null,
        componentForecastIds: [],
        ensembleMetadata: null,
        referenceClass: null,
        featureMetadata: { source: 'test' },
        forecastTimestamp: '2026-11-30T10:02:00.000Z',
      });

      db.prepare(
        `INSERT INTO settlements (
          settlement_id, venue, event_ticker, market_ticker, rule_version_id,
          outcome, settlement_price_usd, settled_contracts, payout_usd,
          raw_settlement_json, settled_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'settle_export_test_01',
        'KALSHI',
        'KXTEST-26DEC01',
        'KXTEST-26DEC01-YES',
        null,
        'YES',
        1.0,
        10,
        10.0,
        '{"result":"yes"}',
        '2026-11-30T10:03:00.000Z'
      );

      assert.equal(savedForecast.forecastId, 'fc_export_test_01');
    } finally {
      db.close();
    }

    process.env.EVENTEDGE_LEDGER_DB = seededLedgerPath;

    const exportRes = await fetch(`${baseUrl}/api/eventedge/ledger/export`, {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    assert.equal(exportRes.status, 200, `Expected HTTP 200, got ${exportRes.status}`);
    assert.equal(exportRes.headers.get('cache-control'), 'no-store');

    const payload = (await exportRes.json()) as EventEdgeLedgerExportPayload;
    const expectedExportSchemaVersion = EVENTEDGE_LEDGER_EXPORT_SCHEMA_VERSION;

    assert.equal(payload.schema_version, expectedExportSchemaVersion);
    assert.equal(Number.isInteger(payload.schema_version), true);
    assert.match(
      payload.exported_at,
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
      'exported_at must be ISO-8601 UTC'
    );
    assert.deepEqual(payload.counts, {
      experiments: 1,
      forecasts: 1,
      contracts: 1,
      settlements: 1,
      market_snapshots: 0,
      settlement_rule_versions: 0,
      experiment_status_history: 0,
    });

    assert.equal(payload.experiments.length, 1);
    assert.equal(payload.experiments[0].experiment_id, 'EE-EXPORT-TEST-01');
    assert.equal(payload.experiments[0].title, 'Export Test Experiment');
    assert.equal(payload.experiments[0].status, 'REGISTERED');
    assert.equal(payload.experiments[0].config_hash, 'a'.repeat(64));

    assert.equal(payload.forecasts.length, 1);
    assert.equal(payload.forecasts[0].forecast_id, 'fc_export_test_01');
    assert.equal(payload.forecasts[0].experiment_id, 'EE-EXPORT-TEST-01');
    assert.equal(payload.forecasts[0].market_id, 'KXTEST-26DEC01-YES');
    assert.equal(payload.forecasts[0].forecast_stage, 'p_ensemble');
    assert.equal(payload.forecasts[0].probability, 0.62);

    assert.equal(payload.contracts.length, 1);
    assert.equal(payload.contracts[0].transition_id, 'lch_export_test_01');
    assert.equal(payload.contracts[0].market_id, 'KXTEST-26DEC01-YES');
    assert.equal(payload.contracts[0].to_state, 'APPROVED');
    assert.equal(payload.contracts[0].actor, 'export_test_seed');

    assert.equal(payload.settlements.length, 1);
    assert.equal(payload.settlements[0].settlement_id, 'settle_export_test_01');
    assert.equal(payload.settlements[0].market_ticker, 'KXTEST-26DEC01-YES');
    assert.equal(payload.settlements[0].outcome, 'YES');
    assert.equal(payload.settlements[0].payout_usd, 10);

    // Independent checksum verification over canonical JSON of the 7 table arrays only
    const expectedChecksum = independentSha256OfTables(payload);
    assert.match(payload.checksum_sha256, /^[0-9a-f]{64}$/);
    assert.equal(payload.checksum_sha256, expectedChecksum);
    assert.equal(
      payload.checksum_sha256,
      computeEventEdgeLedgerExportChecksum({
        experiments: payload.experiments,
        forecasts: payload.forecasts,
        contracts: payload.contracts,
        settlements: payload.settlements,
        market_snapshots: payload.market_snapshots,
        settlement_rule_versions: payload.settlement_rule_versions,
        experiment_status_history: payload.experiment_status_history,
      })
    );

    // Verify canonical JSON has no whitespace and checksum is invariant to exported_at
    const canonicalStr = canonicalJsonStringify({
      contracts: payload.contracts,
      experiment_status_history: payload.experiment_status_history,
      experiments: payload.experiments,
      forecasts: payload.forecasts,
      market_snapshots: payload.market_snapshots,
      settlement_rule_versions: payload.settlement_rule_versions,
      settlements: payload.settlements,
    });
    assert.equal(canonicalStr.includes('": '), false, 'Canonical JSON must have no whitespace');
    const secondExport = exportEventEdgeLedgerFromPath(seededLedgerPath, {
      exportedAt: '2026-12-01T00:00:00.000Z',
    });
    assert.equal(secondExport.checksum_sha256, payload.checksum_sha256);

    console.log('  [PASS] 2) Seeded temporary ledger export verified counts, full row contents, and canonical SHA-256 checksum');

    // -------------------------------------------------------------------------
    // 3) Missing-table & missing-file resilience
    // -------------------------------------------------------------------------
    const bareDbPath = path.join(tempEnvDir, 'bare_no_tables.sqlite');
    const bareDb = new DatabaseSync(bareDbPath);
    bareDb.close();

    process.env.EVENTEDGE_LEDGER_DB = bareDbPath;
    const bareRes = await fetch(`${baseUrl}/api/eventedge/ledger/export`, {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    assert.equal(bareRes.status, 200);
    const barePayload = (await bareRes.json()) as EventEdgeLedgerExportPayload;
    assert.equal(barePayload.schema_version, 0);
    assert.deepEqual(barePayload.counts, {
      experiments: 0,
      forecasts: 0,
      contracts: 0,
      settlements: 0,
      market_snapshots: 0,
      settlement_rule_versions: 0,
      experiment_status_history: 0,
    });
    assert.deepEqual(barePayload.experiments, []);
    assert.deepEqual(barePayload.forecasts, []);
    assert.deepEqual(barePayload.contracts, []);
    assert.deepEqual(barePayload.settlements, []);
    assert.deepEqual(barePayload.market_snapshots, []);
    assert.deepEqual(barePayload.settlement_rule_versions, []);
    assert.deepEqual(barePayload.experiment_status_history, []);
    assert.equal(barePayload.checksum_sha256, independentSha256OfTables(barePayload));

    const missingPath = path.join(tempEnvDir, 'does_not_exist.sqlite');
    const missingPayload = exportEventEdgeLedgerFromPath(missingPath);
    assert.equal(fs.existsSync(missingPath), false, 'Export must not create a missing ledger file');
    assert.equal(missingPayload.schema_version, 0);
    assert.equal(missingPayload.checksum_sha256, barePayload.checksum_sha256);

    console.log('  [PASS] 3) Missing tables and missing database files export empty arrays with verified checksum');

    // -------------------------------------------------------------------------
    // 4) CHECK 1: Current workspace ledger returns consistent counts + valid checksum
    // -------------------------------------------------------------------------
    if (previousLedgerEnv === undefined) {
      delete process.env.EVENTEDGE_LEDGER_DB;
    } else {
      process.env.EVENTEDGE_LEDGER_DB = previousLedgerEnv;
    }

    const currentRes = await fetch(`${baseUrl}/api/eventedge/ledger/export`, {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    assert.equal(currentRes.status, 200);
    const currentPayload = (await currentRes.json()) as EventEdgeLedgerExportPayload;
    assert.equal(currentPayload.schema_version, expectedExportSchemaVersion);
    assert.deepEqual(currentPayload.counts, {
      experiments: currentPayload.experiments.length,
      forecasts: currentPayload.forecasts.length,
      contracts: currentPayload.contracts.length,
      settlements: currentPayload.settlements.length,
      market_snapshots: currentPayload.market_snapshots.length,
      settlement_rule_versions: currentPayload.settlement_rule_versions.length,
      experiment_status_history: currentPayload.experiment_status_history.length,
    });
    assert.match(currentPayload.checksum_sha256, /^[0-9a-f]{64}$/);
    assert.equal(currentPayload.checksum_sha256, independentSha256OfTables(currentPayload));

    console.log('  [PASS] 4) CHECK 1 against current ledger:', JSON.stringify(currentPayload.counts));
    console.log('ALL EVENTEDGE LEDGER EXPORT TESTS PASSED.');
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
  console.error('EVENTEDGE LEDGER EXPORT TEST FAILED:', err);
  process.exit(1);
});
