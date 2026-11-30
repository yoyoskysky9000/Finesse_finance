/**
 * EventEdge Ledger-Wipe Guard Verification Suite (PROMPT 4 / CHECK 4)
 *
 * Verifies:
 *  1) Auth enforcement on new /api/eventedge/{status,cycles/*,experiments} endpoints (401 without token).
 *  2) Wiped state simulation: empty local ledger + durable export listing EE-V1-BASERATE-02 +
 *     restore forced to fail -> sets internal LEDGER_WIPE_DETECTED state and logs a CRITICAL
 *     startup line naming EE-V1-BASERATE-02.
 *  3) While LEDGER_WIPE_DETECTED is active:
 *     - Every cycle-run endpoint (weekly, event, manual, run) is refused with HTTP 503 naming
 *       LEDGER_WIPE_DETECTED and instructing restoration via POST /api/eventedge/ledger/import.
 *     - Direct runPaperCycle(...) also refuses with LedgerWipeDetectedError (statusCode 503).
 *     - Registering a NEW experiment (POST /api/eventedge/experiments and direct registerExperiment)
 *       is refused with HTTP 503 LEDGER_WIPE_DETECTED (never papers over a wipe).
 *     - Read-only endpoints (GET /api/eventedge/status and GET /api/eventedge/ledger/export)
 *       continue working (HTTP 200).
 *     - Importing an empty (0-experiment) snapshot does NOT clear LEDGER_WIPE_DETECTED.
 *  4) Guard recovery via POST /api/eventedge/ledger/import with >= 1 experiment clears
 *     LEDGER_WIPE_DETECTED immediately and restores normal operation.
 *  5) Independently, requesting a cycle for a non-existent experiment ID fails with explicit
 *     ExperimentNotFoundError (HTTP 404) and NEVER auto-creates or auto-registers an experiment.
 *  6) Normal operation (populated ledger, guard clear) is unaffected: new experiment registration
 *     succeeds (HTTP 201), fixture-backed runPaperCycle succeeds, and startup restore recovery
 *     clears LEDGER_WIPE_DETECTED when it populates the experiments table.
 *
 * Run with: npx tsx eventedge/tests/ledgerWipeGuard.test.ts
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  computeEventEdgeConfigHash,
  createEventEdgeConfig,
  createSecondExperimentConfig,
  exportEventEdgeLedgerFromPath,
  getLedgerWipeGuardState,
  initializeEventEdgeLedger,
  LedgerWipeDetectedError,
  registerExperiment,
  registerSecondExperiment,
  resetLedgerWipeGuardForTests,
  restoreEventEdgeLedgerOnStartup,
  runPaperCycle,
  SECOND_EXPERIMENT_ID,
  type EventEdgeLedgerExportPayload,
} from '../index';

const tempEnvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eventedge-wipe-guard-'));
process.env.QUANTPULSE_TEST_MODE = 'true';
process.env.QUANTPULSE_VAULT_LEDGER_PATH = path.join(tempEnvDir, 'vault-ledger.json');
process.env.QUANTPULSE_EXEC_IDEMPOTENCY_PATH = path.join(tempEnvDir, 'exec-idempotency.json');
process.env.QUANTPULSE_RISK_GUARD_PATH = path.join(tempEnvDir, 'risk-guard-ledger.json');
delete process.env.STRICT_API_AUTH_REQUIRED;

const VALID_REMOTE_URL =
  'https://raw.githubusercontent.com/example/finesse-finance/main/eventedge/ledger_export.json';

function createDurableSnapshotWithSecondExperiment(dbPath: string): EventEdgeLedgerExportPayload {
  const { db } = initializeEventEdgeLedger(dbPath);
  try {
    registerSecondExperiment(db);
  } finally {
    db.close();
  }
  return exportEventEdgeLedgerFromPath(dbPath);
}

function createEmptyValidSnapshot(dbPath: string): EventEdgeLedgerExportPayload {
  const { db } = initializeEventEdgeLedger(dbPath);
  db.close();
  return exportEventEdgeLedgerFromPath(dbPath);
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

  const validToken = 'eventedge-wipe-guard-test-token';
  setCustomTokenVerifier(async (token: string) => {
    if (token === validToken) {
      return { uid: 'test-operator-uid', email: 'operator@eventedge.test' } as any;
    }
    return null;
  });

  const authGetHeaders = {
    authorization: `Bearer ${validToken}`,
  };
  const authHeaders = {
    authorization: `Bearer ${validToken}`,
    'content-type': 'application/json',
  };

  try {
    resetLedgerWipeGuardForTests();

    const seedSnapshot = createDurableSnapshotWithSecondExperiment(
      path.join(tempEnvDir, 'seed_durable.sqlite')
    );
    assert.equal(seedSnapshot.counts.experiments, 1);
    assert.equal(seedSnapshot.experiments[0].experiment_id, SECOND_EXPERIMENT_ID);

    const emptyValidSnapshot = createEmptyValidSnapshot(
      path.join(tempEnvDir, 'empty_valid_src.sqlite')
    );

    const liveTempLedgerPath = path.join(tempEnvDir, 'wiped_local_ledger.sqlite');
    process.env.EVENTEDGE_LEDGER_DB = liveTempLedgerPath;

    // -------------------------------------------------------------------------
    // 1) Auth enforcement on new EventEdge routes (401 without token)
    // -------------------------------------------------------------------------
    {
      const unauthStatus = await fetch(`${baseUrl}/api/eventedge/status`);
      assert.equal(unauthStatus.status, 401, 'GET /api/eventedge/status must require auth');

      const unauthCycle = await fetch(`${baseUrl}/api/eventedge/cycles/manual`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ experiment_id: SECOND_EXPERIMENT_ID }),
      });
      assert.equal(unauthCycle.status, 401, 'POST /api/eventedge/cycles/manual must require auth');

      const unauthRegister = await fetch(`${baseUrl}/api/eventedge/experiments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ experiment_id: 'EE-UNAUTH-01' }),
      });
      assert.equal(unauthRegister.status, 401, 'POST /api/eventedge/experiments must require auth');
      console.log('  [PASS] 1) New /api/eventedge/{status,cycles/*,experiments} endpoints enforce auth (401)');
    }

    // -------------------------------------------------------------------------
    // 2) Simulate wiped state: empty local ledger + durable export with 1 experiment
    //    + restore forced to fail -> LEDGER_WIPE_DETECTED + CRITICAL log line
    // -------------------------------------------------------------------------
    {
      const criticalLogs: string[] = [];
      const warnLogs: string[] = [];
      const infoLogs: string[] = [];

      const restoreResult = await restoreEventEdgeLedgerOnStartup({
        env: { EVENTEDGE_DURABLE_EXPORT_URL: VALID_REMOTE_URL },
        ledgerDbPath: liveTempLedgerPath,
        fetchFn: (async () =>
          new Response(JSON.stringify(seedSnapshot), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as unknown as typeof fetch,
        importFn: () => {
          throw new Error('Simulated disk/SQLite write failure during startup restore');
        },
        logger: {
          info: (m) => infoLogs.push(m),
          warn: (m) => warnLogs.push(m),
          critical: (m) => criticalLogs.push(m),
        },
      });

      assert.equal(restoreResult.status, 'FAILED');
      assert.equal(restoreResult.ledgerWipeDetected, true);
      assert.deepEqual(restoreResult.expectedExperimentIds, [SECOND_EXPERIMENT_ID]);
      assert.equal(infoLogs.length, 0);
      assert.equal(warnLogs.length, 1);
      assert.equal(criticalLogs.length, 1, 'Expected exactly one CRITICAL startup line');
      assert.match(criticalLogs[0], /CRITICAL/);
      assert.match(criticalLogs[0], /LEDGER_WIPE_DETECTED/);
      assert.ok(
        criticalLogs[0].includes(SECOND_EXPERIMENT_ID),
        `CRITICAL startup log must name ${SECOND_EXPERIMENT_ID}`
      );
      assert.match(criticalLogs[0], /POST \/api\/eventedge\/ledger\/import/);

      const guardState = getLedgerWipeGuardState();
      assert.equal(guardState.state, 'LEDGER_WIPE_DETECTED');
      assert.equal(guardState.detected, true);
      assert.deepEqual(guardState.expectedExperimentIds, [SECOND_EXPERIMENT_ID]);
      console.log(
        `  [PASS] 2) Startup wipe detected & logged CRITICAL naming ${SECOND_EXPERIMENT_ID}`
      );
    }

    // -------------------------------------------------------------------------
    // 3) While LEDGER_WIPE_DETECTED is active:
    //    - All cycle endpoints (weekly, event, manual, run) refused with 503
    //    - Experiment registration refused with 503
    //    - Read-only status & export endpoints keep working (200)
    //    - Importing a 0-experiment snapshot does NOT clear the guard
    // -------------------------------------------------------------------------
    {
      for (const endpoint of [
        '/api/eventedge/cycles/weekly',
        '/api/eventedge/cycles/event',
        '/api/eventedge/cycles/manual',
        '/api/eventedge/cycles/run',
      ]) {
        const res = await fetch(`${baseUrl}${endpoint}`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            experiment_id: SECOND_EXPERIMENT_ID,
            mode: 'OBSERVE',
          }),
        });
        assert.equal(res.status, 503, `${endpoint} must return HTTP 503 when wipe detected`);
        const body = (await res.json()) as Record<string, unknown>;
        assert.equal(body.state, 'LEDGER_WIPE_DETECTED');
        assert.equal(body.code, 'LEDGER_WIPE_DETECTED');
        assert.equal(body.error, 'LEDGER_WIPE_DETECTED');
        assert.equal(body.restore_endpoint, 'POST /api/eventedge/ledger/import');
        assert.match(String(body.message), /POST \/api\/eventedge\/ledger\/import/);
        assert.deepEqual(body.expected_experiment_ids, [SECOND_EXPERIMENT_ID]);
      }

      // Direct runPaperCycle also refuses with LedgerWipeDetectedError (503)
      {
        const { db } = initializeEventEdgeLedger(liveTempLedgerPath);
        try {
          await assert.rejects(
            () =>
              runPaperCycle(db, {
                experimentId: SECOND_EXPERIMENT_ID,
                mode: 'OBSERVE',
                asOf: '2026-11-30T15:00:00.000Z',
              }),
            (err: unknown) =>
              err instanceof LedgerWipeDetectedError &&
              err.statusCode === 503 &&
              err.code === 'LEDGER_WIPE_DETECTED'
          );
        } finally {
          db.close();
        }
      }

      // Registering a NEW experiment via HTTP is refused with 503 LEDGER_WIPE_DETECTED
      for (const regEndpoint of ['/api/eventedge/experiments', '/api/eventedge/experiments/register']) {
        const regRes = await fetch(`${baseUrl}${regEndpoint}`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            experiment_id: 'EE-FRESH-PAPER-OVER-01',
            title: 'Attempt to paper over wipe',
            hypothesis: 'Should be refused.',
            kill_criteria: 'N/A',
            sample_definition: 'N/A',
            model_version: 'ee-ensemble-v1.0.0',
            config_hash: 'a'.repeat(64),
          }),
        });
        assert.equal(regRes.status, 503, `${regEndpoint} must return HTTP 503 when wipe detected`);
        const regBody = (await regRes.json()) as Record<string, unknown>;
        assert.equal(regBody.state, 'LEDGER_WIPE_DETECTED');
        assert.equal(regBody.code, 'LEDGER_WIPE_DETECTED');
        assert.match(String(regBody.message), /POST \/api\/eventedge\/ledger\/import/);
      }

      // Direct registerExperiment also refuses with LedgerWipeDetectedError
      {
        const { db } = initializeEventEdgeLedger(liveTempLedgerPath);
        try {
          assert.throws(
            () =>
              registerExperiment(db, {
                experimentId: 'EE-DIRECT-PAPER-OVER-01',
                title: 'Direct attempt',
                hypothesis: 'Should fail.',
                killCriteria: 'N/A',
                sampleDefinition: 'N/A',
                modelVersion: 'ee-ensemble-v1.0.0',
                configHash: 'b'.repeat(64),
              }),
            (err: unknown) =>
              err instanceof LedgerWipeDetectedError && err.code === 'LEDGER_WIPE_DETECTED'
          );
        } finally {
          db.close();
        }
      }

      // Read-only status endpoint keeps working and exposes LEDGER_WIPE_DETECTED
      const statusRes = await fetch(`${baseUrl}/api/eventedge/status`, {
        headers: authGetHeaders,
      });
      assert.equal(statusRes.status, 200);
      const statusBody = (await statusRes.json()) as Record<string, unknown>;
      assert.equal(statusBody.status, 'LEDGER_WIPE_DETECTED');
      assert.equal(statusBody.ledger_wipe_detected, true);
      assert.deepEqual((statusBody.counts as Record<string, number>).experiments, 0);

      // Read-only export endpoint keeps working
      const exportRes = await fetch(`${baseUrl}/api/eventedge/ledger/export`, {
        headers: authGetHeaders,
      });
      assert.equal(exportRes.status, 200);
      const exportBody = (await exportRes.json()) as EventEdgeLedgerExportPayload;
      assert.equal(exportBody.counts.experiments, 0);
      assert.match(exportBody.checksum_sha256, /^[0-9a-f]{64}$/);

      // Importing a valid snapshot with 0 experiments must NOT clear LEDGER_WIPE_DETECTED
      const emptyImportRes = await fetch(`${baseUrl}/api/eventedge/ledger/import`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(emptyValidSnapshot),
      });
      assert.equal(emptyImportRes.status, 200);
      assert.equal(
        getLedgerWipeGuardState().state,
        'LEDGER_WIPE_DETECTED',
        'Guard must remain set until experiments table becomes non-empty'
      );

      console.log(
        '  [PASS] 3) Cycle endpoints (weekly/event/manual/run) and registration refused with 503 LEDGER_WIPE_DETECTED; status & export kept working'
      );
    }

    // -------------------------------------------------------------------------
    // 4) Recovery via POST /api/eventedge/ledger/import clears guard state
    // -------------------------------------------------------------------------
    {
      const restoreImportRes = await fetch(`${baseUrl}/api/eventedge/ledger/import`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(seedSnapshot),
      });
      assert.equal(restoreImportRes.status, 200);
      const importBody = (await restoreImportRes.json()) as Record<string, unknown>;
      assert.equal(importBody.imported, true);
      assert.equal((importBody.counts as Record<string, number>).experiments, 1);

      const statusRes = await fetch(`${baseUrl}/api/eventedge/status`, {
        headers: authGetHeaders,
      });
      assert.equal(statusRes.status, 200);
      const statusBody = (await statusRes.json()) as Record<string, unknown>;
      assert.equal(statusBody.status, 'OK');
      assert.equal(statusBody.ledger_wipe_detected, false);
      assert.equal((statusBody.counts as Record<string, number>).experiments, 1);

      console.log('  [PASS] 4) Successful import of non-empty snapshot cleared LEDGER_WIPE_DETECTED');
    }

    // -------------------------------------------------------------------------
    // 5) Independently: cycle request for missing experiment ID fails explicitly
    //    with ExperimentNotFoundError (HTTP 404) and never auto-creates anything
    // -------------------------------------------------------------------------
    {
      const missingExpId = 'EE-NONEXISTENT-999';
      const missingRes = await fetch(`${baseUrl}/api/eventedge/cycles/manual`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          experiment_id: missingExpId,
          mode: 'OBSERVE',
          as_of: '2026-11-30T15:00:00.000Z',
        }),
      });
      assert.equal(missingRes.status, 404);
      const missingBody = (await missingRes.json()) as Record<string, unknown>;
      assert.equal(missingBody.error, 'ExperimentNotFoundError');
      assert.equal(missingBody.code, 'EVENTEDGE_EXPERIMENT_NOT_FOUND');
      assert.equal(missingBody.experiment_id, missingExpId);
      assert.match(String(missingBody.message), /does not exist/i);

      // Confirm nothing was auto-created or auto-registered
      const afterMissingExport = exportEventEdgeLedgerFromPath(liveTempLedgerPath);
      assert.equal(afterMissingExport.counts.experiments, 1);
      assert.equal(afterMissingExport.experiments[0].experiment_id, SECOND_EXPERIMENT_ID);
      console.log(
        '  [PASS] 5) Missing experiment ID returned explicit ExperimentNotFoundError (404) with 0 auto-created records'
      );
    }

    // -------------------------------------------------------------------------
    // 6) Normal operation (populated ledger, guard clear) is completely unaffected,
    //    and successful startup restore also clears LEDGER_WIPE_DETECTED
    // -------------------------------------------------------------------------
    {
      // Register a new experiment via HTTP when ledger is healthy -> HTTP 201
      const freshConfig = createEventEdgeConfig({ mode: 'OBSERVE' }, {});
      const regRes = await fetch(`${baseUrl}/api/eventedge/experiments`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          experiment_id: 'EE-NORMAL-OP-01',
          title: 'Normal operation verification experiment',
          hypothesis: 'Registration succeeds normally when ledger is populated and guard is clear.',
          kill_criteria: 'Standard kill criteria.',
          sample_definition: 'Targeted families sample.',
          model_version: 'ee-ensemble-v1.0.0',
          config_hash: computeEventEdgeConfigHash(freshConfig),
        }),
      });
      assert.equal(regRes.status, 201);
      const regBody = (await regRes.json()) as Record<string, unknown>;
      assert.equal(regBody.registered, true);

      // Run a normal fixture-backed cycle against restored EE-V1-BASERATE-02
      const { db } = initializeEventEdgeLedger(liveTempLedgerPath);
      try {
        const cycleReport = await runPaperCycle(db, {
          experimentId: SECOND_EXPERIMENT_ID,
          mode: 'PAPER',
          asOf: '2026-11-30T15:00:00.000Z',
          config: createSecondExperimentConfig({ mode: 'PAPER' }),
          fixtures: {
            series: [],
            eventsBySeries: {},
            orderbooksByMarket: {},
          },
        });
        assert.equal(cycleReport.experimentId, SECOND_EXPERIMENT_ID);
        assert.equal(cycleReport.mode, 'PAPER');
      } finally {
        db.close();
      }

      // Also verify that a validation failure (corrupted checksum) trips LEDGER_WIPE_DETECTED,
      // and a subsequent successful startup restore clears it.
      const secondWipedPath = path.join(tempEnvDir, 'second_wiped_ledger.sqlite');
      const criticalLogs2: string[] = [];
      const corruptSnap = { ...seedSnapshot, checksum_sha256: '0'.repeat(64) };
      const failRes = await restoreEventEdgeLedgerOnStartup({
        env: { EVENTEDGE_DURABLE_EXPORT_URL: VALID_REMOTE_URL },
        ledgerDbPath: secondWipedPath,
        fetchFn: (async () =>
          new Response(JSON.stringify(corruptSnap), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as unknown as typeof fetch,
        logger: {
          info: () => {},
          warn: () => {},
          critical: (m) => criticalLogs2.push(m),
        },
      });
      assert.equal(failRes.status, 'FAILED');
      assert.equal(getLedgerWipeGuardState().state, 'LEDGER_WIPE_DETECTED');
      assert.equal(criticalLogs2.length, 1);
      assert.ok(criticalLogs2[0].includes(SECOND_EXPERIMENT_ID));

      const okRes = await restoreEventEdgeLedgerOnStartup({
        env: { EVENTEDGE_DURABLE_EXPORT_URL: VALID_REMOTE_URL },
        ledgerDbPath: secondWipedPath,
        fetchFn: (async () =>
          new Response(JSON.stringify(seedSnapshot), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as unknown as typeof fetch,
        logger: { info: () => {}, warn: () => {}, critical: () => {} },
      });
      assert.equal(okRes.status, 'RESTORED');
      assert.equal(getLedgerWipeGuardState().state, 'OK');

      console.log(
        '  [PASS] 6) CHECK 4: Normal populated operation unaffected and startup restore recovery clears guard'
      );
    }

    console.log('ALL EVENTEDGE LEDGER WIPE GUARD TESTS PASSED.');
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
  console.error('EVENTEDGE LEDGER WIPE GUARD TEST FAILED:', err);
  process.exit(1);
});
