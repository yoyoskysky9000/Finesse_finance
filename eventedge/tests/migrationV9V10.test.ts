import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  MIGRATION_V9_LEGACY_EDITED_CHECKSUM,
  MIGRATION_V9_ORIGINAL_CHECKSUM,
  applyEventEdgeMigrations,
  computeMigrationChecksum,
  getAppliedMigrations,
  initializeEventEdgeLedger,
  openEventEdgeDatabase,
} from '../db/migrations';
import { EVENTEDGE_MIGRATIONS, type EventEdgeMigration } from '../db/schema';

const EXPECTED_V9_ORIGINAL_CHECKSUM =
  '132f8fbad3fe99cf4e6040bacada45cc98b291337cfcc858210e3aa30bbc4dd9';
const EXPECTED_V9_LEGACY_EDITED_CHECKSUM =
  '0036dd38d10f1fa976af37474cf652a5de13370f614588def263d622713a2058';

interface SqliteMasterRow {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}

interface TableInfoRow {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

function snapshotNormalizedSchema(db: DatabaseSync): {
  master: SqliteMasterRow[];
  ee04CycleEventsCols: TableInfoRow[];
} {
  const master = db
    .prepare(
      `SELECT type, name, tbl_name, sql
       FROM sqlite_master
       WHERE name NOT LIKE 'sqlite_%'
       ORDER BY type ASC, name ASC`
    )
    .all() as unknown as SqliteMasterRow[];

  const ee04CycleEventsCols = db
    .prepare('PRAGMA table_info(ee04_cycle_events)')
    .all() as unknown as TableInfoRow[];

  return { master, ee04CycleEventsCols };
}

function buildLegacyEditedV9Migration(): EventEdgeMigration {
  const restoredV9 = EVENTEDGE_MIGRATIONS.find((m) => m.version === 9);
  assert.ok(restoredV9, 'Migration v9 must exist in EVENTEDGE_MIGRATIONS');

  let replaced = false;
  const editedStatements = restoredV9.statements.map((stmt) => {
    if (stmt.includes('CREATE TABLE IF NOT EXISTS ee04_cycle_events')) {
      const target = "        'SETTLEMENT_CORRECTED_DOWNSTREAM',\n        'PARTIAL_WRITE_VOIDED'";
      assert.ok(stmt.includes(target), 'Restored v9 ee04_cycle_events DDL must match original text');
      replaced = true;
      return stmt.replace(
        target,
        "        'SETTLEMENT_CORRECTED_DOWNSTREAM',\n        'SETTLEMENT_STALE',\n        'PARTIAL_WRITE_VOIDED'"
      );
    }
    return stmt;
  });
  assert.equal(replaced, true);

  return Object.freeze({
    version: restoredV9.version,
    name: restoredV9.name,
    statements: Object.freeze(editedStatements),
  });
}

describe('EventEdge migration v9 immutability restoration and v10 SETTLEMENT_STALE rebuild', () => {
  it('restored v9 checksum equals original aec48ef digest and legacy edited variant equals 0036dd38…', () => {
    assert.equal(MIGRATION_V9_ORIGINAL_CHECKSUM, EXPECTED_V9_ORIGINAL_CHECKSUM);
    assert.equal(MIGRATION_V9_LEGACY_EDITED_CHECKSUM, EXPECTED_V9_LEGACY_EDITED_CHECKSUM);

    const v9 = EVENTEDGE_MIGRATIONS.find((m) => m.version === 9);
    assert.ok(v9, 'Migration v9 must exist');
    assert.equal(v9.name, '009_ee04_historical_outcomes_supersession_and_settlement_constraints');
    assert.equal(computeMigrationChecksum(v9), EXPECTED_V9_ORIGINAL_CHECKSUM);

    const legacyEditedV9 = buildLegacyEditedV9Migration();
    assert.equal(computeMigrationChecksum(legacyEditedV9), EXPECTED_V9_LEGACY_EDITED_CHECKSUM);

    const v10 = EVENTEDGE_MIGRATIONS.find((m) => m.version === 10);
    assert.ok(v10, 'Migration v10 must exist');
    assert.equal(v10.name, '010_ee04_cycle_events_settlement_stale_event_type');
  });

  it('(a) original v9 DB migrates cleanly to v10, preserves rows, and admits SETTLEMENT_STALE', () => {
    const db = openEventEdgeDatabase(':memory:');
    try {
      const v1ThroughV9 = EVENTEDGE_MIGRATIONS.filter((m) => m.version <= 9);
      const firstRun = applyEventEdgeMigrations(db, v1ThroughV9);
      assert.equal(firstRun.currentVersion, 9);

      const v9RecordBefore = getAppliedMigrations(db).find((r) => r.version === 9);
      assert.ok(v9RecordBefore);
      assert.equal(v9RecordBefore.checksum, EXPECTED_V9_ORIGINAL_CHECKSUM);

      // Original v9 rejects SETTLEMENT_STALE
      assert.throws(
        () => {
          db.prepare(
            `INSERT INTO ee04_cycle_events (
              event_row_id, experiment_id, cycle_id, event_type, event_id, contract_id, details_json, recorded_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            'ev_rejected_v9',
            'EE-V1-BASERATE-04',
            'cyc_1',
            'SETTLEMENT_STALE',
            'EVT-1',
            'MKT-1',
            '{}',
            '2026-12-10T00:00:00.000Z'
          );
        },
        /CHECK constraint failed/i
      );

      // Seed an existing row before upgrading to v10
      db.prepare(
        `INSERT INTO ee04_cycle_events (
          event_row_id, experiment_id, cycle_id, event_type, event_id, contract_id, details_json, recorded_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'ev_pre_v10_audit',
        'EE-V1-BASERATE-04',
        'cyc_1',
        'PRE_CYCLE_AUDIT',
        null,
        null,
        '{"ok":true}',
        '2026-12-10T00:00:00.000Z',
        '2026-12-10T00:00:01.000Z'
      );

      // Upgrade to v10
      const secondRun = applyEventEdgeMigrations(db);
      assert.equal(secondRun.currentVersion, 10);
      assert.deepEqual(secondRun.appliedVersions, [10]);
      assert.ok(secondRun.alreadyAppliedVersions.includes(9));

      // Stored v9 checksum remains original
      const v9RecordAfter = getAppliedMigrations(db).find((r) => r.version === 9);
      assert.equal(v9RecordAfter?.checksum, EXPECTED_V9_ORIGINAL_CHECKSUM);

      // Pre-existing row preserved identically
      const preserved = db
        .prepare('SELECT * FROM ee04_cycle_events WHERE event_row_id = ?')
        .get('ev_pre_v10_audit') as Record<string, unknown> | undefined;
      assert.ok(preserved);
      assert.equal(preserved.event_type, 'PRE_CYCLE_AUDIT');
      assert.equal(preserved.details_json, '{"ok":true}');
      assert.equal(preserved.created_at, '2026-12-10T00:00:01.000Z');

      // SETTLEMENT_STALE is now admitted
      db.prepare(
        `INSERT INTO ee04_cycle_events (
          event_row_id, experiment_id, cycle_id, event_type, event_id, contract_id, details_json, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'ev_stale_v10',
        'EE-V1-BASERATE-04',
        'cyc_2',
        'SETTLEMENT_STALE',
        'EVT-1',
        'MKT-1',
        '{"staleHoursAfterClose":168}',
        '2026-12-17T22:00:00.000Z'
      );

      // Invalid event_type is still rejected
      assert.throws(
        () => {
          db.prepare(
            `INSERT INTO ee04_cycle_events (
              event_row_id, experiment_id, cycle_id, event_type, event_id, contract_id, details_json, recorded_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            'ev_invalid',
            'EE-V1-BASERATE-04',
            'cyc_2',
            'NOT_A_VALID_EVENT',
            null,
            null,
            '{}',
            '2026-12-17T22:00:00.000Z'
          );
        },
        /CHECK constraint failed/i
      );

      // Immutability triggers remain active after table rebuild
      assert.throws(
        () => {
          db.prepare("UPDATE ee04_cycle_events SET details_json = '{}' WHERE event_row_id = ?").run(
            'ev_stale_v10'
          );
        },
        /UPDATE forbidden/i
      );
      assert.throws(
        () => {
          db.prepare('DELETE FROM ee04_cycle_events WHERE event_row_id = ?').run('ev_stale_v10');
        },
        /DELETE forbidden/i
      );
    } finally {
      db.close();
    }
  });

  it('(b) legacy edited v9 DB (0036dd38…) is accepted without rewriting schema_migrations and migrates cleanly to v10', () => {
    const db = openEventEdgeDatabase(':memory:');
    try {
      const v1ThroughV8 = EVENTEDGE_MIGRATIONS.filter((m) => m.version <= 8);
      const legacyEditedV9 = buildLegacyEditedV9Migration();

      const firstRun = applyEventEdgeMigrations(db, [...v1ThroughV8, legacyEditedV9]);
      assert.equal(firstRun.currentVersion, 9);

      const v9RecordBefore = getAppliedMigrations(db).find((r) => r.version === 9);
      assert.ok(v9RecordBefore);
      assert.equal(v9RecordBefore.checksum, EXPECTED_V9_LEGACY_EDITED_CHECKSUM);

      // Seed both a regular row AND an existing SETTLEMENT_STALE row
      db.prepare(
        `INSERT INTO ee04_cycle_events (
          event_row_id, experiment_id, cycle_id, event_type, event_id, contract_id, details_json, recorded_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'ev_legacy_audit',
        'EE-V1-BASERATE-04',
        'cyc_legacy_1',
        'PRE_CYCLE_AUDIT',
        null,
        null,
        '{"phase":"pre"}',
        '2026-12-10T00:00:00.000Z',
        '2026-12-10T00:00:01.000Z'
      );
      db.prepare(
        `INSERT INTO ee04_cycle_events (
          event_row_id, experiment_id, cycle_id, event_type, event_id, contract_id, details_json, recorded_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'ev_legacy_stale',
        'EE-V1-BASERATE-04',
        'cyc_legacy_1',
        'SETTLEMENT_STALE',
        'EVT-LEGACY',
        'MKT-LEGACY',
        '{"staleHoursAfterClose":168}',
        '2026-12-17T22:00:00.000Z',
        '2026-12-17T22:00:01.000Z'
      );

      // Run standard migrations against the legacy-v9 DB
      const secondRun = applyEventEdgeMigrations(db);
      assert.equal(secondRun.currentVersion, 10);
      assert.deepEqual(secondRun.appliedVersions, [10]);
      assert.ok(secondRun.alreadyAppliedVersions.includes(9));

      // Stored v9 checksum MUST NOT be rewritten
      const v9RecordAfter = getAppliedMigrations(db).find((r) => r.version === 9);
      assert.ok(v9RecordAfter);
      assert.equal(v9RecordAfter.checksum, EXPECTED_V9_LEGACY_EDITED_CHECKSUM);
      assert.equal(v9RecordAfter.applied_at, v9RecordBefore.applied_at);

      // Both pre-existing rows preserved intact
      const rows = (
        db
          .prepare('SELECT event_row_id, event_type, details_json, created_at FROM ee04_cycle_events ORDER BY event_row_id ASC')
          .all() as Array<{
          event_row_id: string;
          event_type: string;
          details_json: string;
          created_at: string;
        }>
      ).map((r) => ({ ...r }));
      assert.deepEqual(rows, [
        {
          event_row_id: 'ev_legacy_audit',
          event_type: 'PRE_CYCLE_AUDIT',
          details_json: '{"phase":"pre"}',
          created_at: '2026-12-10T00:00:01.000Z',
        },
        {
          event_row_id: 'ev_legacy_stale',
          event_type: 'SETTLEMENT_STALE',
          details_json: '{"staleHoursAfterClose":168}',
          created_at: '2026-12-17T22:00:01.000Z',
        },
      ]);

      // Immutability triggers remain active
      assert.throws(
        () => {
          db.prepare("UPDATE ee04_cycle_events SET details_json = '{}' WHERE event_row_id = ?").run(
            'ev_legacy_stale'
          );
        },
        /UPDATE forbidden/i
      );
      assert.throws(
        () => {
          db.prepare('DELETE FROM ee04_cycle_events WHERE event_row_id = ?').run('ev_legacy_stale');
        },
        /DELETE forbidden/i
      );
    } finally {
      db.close();
    }
  });

  it('(c) final schema after original v9 -> v10, legacy edited v9 -> v10, and fresh v1..v10 is byte-for-byte identical', () => {
    const dbOriginalPath = openEventEdgeDatabase(':memory:');
    const dbLegacyPath = openEventEdgeDatabase(':memory:');
    const { db: dbFresh } = initializeEventEdgeLedger(':memory:');
    try {
      // Path (a): original v1..v9 then v10
      applyEventEdgeMigrations(
        dbOriginalPath,
        EVENTEDGE_MIGRATIONS.filter((m) => m.version <= 9)
      );
      applyEventEdgeMigrations(dbOriginalPath);

      // Path (b): v1..v8 + legacy edited v9 then v10
      applyEventEdgeMigrations(dbLegacyPath, [
        ...EVENTEDGE_MIGRATIONS.filter((m) => m.version <= 8),
        buildLegacyEditedV9Migration(),
      ]);
      applyEventEdgeMigrations(dbLegacyPath);

      const schemaOriginal = snapshotNormalizedSchema(dbOriginalPath);
      const schemaLegacy = snapshotNormalizedSchema(dbLegacyPath);
      const schemaFresh = snapshotNormalizedSchema(dbFresh);

      assert.deepEqual(schemaOriginal, schemaLegacy);
      assert.deepEqual(schemaOriginal, schemaFresh);
    } finally {
      dbOriginalPath.close();
      dbLegacyPath.close();
      dbFresh.close();
    }
  });

  it('keeps strict checksum rejection for unknown v9 checksums and for all non-v9 migrations', () => {
    const dbBadV9 = openEventEdgeDatabase(':memory:');
    const dbBadV8 = openEventEdgeDatabase(':memory:');
    try {
      applyEventEdgeMigrations(dbBadV9);
      dbBadV9.prepare("UPDATE schema_migrations SET checksum = 'deadbeef' WHERE version = 9").run();
      assert.throws(() => applyEventEdgeMigrations(dbBadV9), /migration v9.*checksum mismatch/i);

      applyEventEdgeMigrations(dbBadV8);
      dbBadV8
        .prepare(`UPDATE schema_migrations SET checksum = ? WHERE version = 8`)
        .run(EXPECTED_V9_LEGACY_EDITED_CHECKSUM);
      assert.throws(() => applyEventEdgeMigrations(dbBadV8), /migration v8.*checksum mismatch/i);
    } finally {
      dbBadV9.close();
      dbBadV8.close();
    }
  });
});
