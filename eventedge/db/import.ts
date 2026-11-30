import crypto from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { getDefaultEventEdgeLedgerDbPath } from '../config/index';
import {
  computeEventEdgeLedgerExportChecksum,
  type EventEdgeLedgerExportCounts,
  type EventEdgeLedgerExportPayload,
  type EventEdgeLedgerExportRow,
} from './export';
import { initializeEventEdgeLedger } from './migrations';
import { EVENTEDGE_MIGRATIONS } from './schema';
import { clearLedgerWipeGuardIfPopulated } from './wipeGuard';

export type LedgerImportValidationErrorCode =
  | 'INVALID_SNAPSHOT_FORMAT'
  | 'SCHEMA_VERSION_MISMATCH'
  | 'COUNTS_MISMATCH'
  | 'CHECKSUM_MISMATCH'
  | 'INVALID_COLUMN_NAME'
  | 'LEDGER_IMPORT_CONSTRAINT_VIOLATION';

export class LedgerImportValidationError extends Error {
  public readonly statusCode = 400 as const;
  public readonly code: LedgerImportValidationErrorCode;

  constructor(code: LedgerImportValidationErrorCode, message: string) {
    super(message);
    this.name = 'LedgerImportValidationError';
    this.code = code;
  }
}

export class LedgerImportConflictError extends Error {
  public readonly statusCode = 409 as const;
  public readonly code = 'LEDGER_OVERWRITE_CONFLICT' as const;
  public readonly existingExperimentsCount: number;

  constructor(existingExperimentsCount: number) {
    super(
      `Refusing to overwrite non-empty EventEdge ledger (${existingExperimentsCount} experiment(s) present). Set "confirm_overwrite": true to explicitly replace existing rows.`
    );
    this.name = 'LedgerImportConflictError';
    this.existingExperimentsCount = existingExperimentsCount;
  }
}

export interface ValidatedEventEdgeLedgerImportPayload extends EventEdgeLedgerExportPayload {
  readonly confirm_overwrite: boolean;
}

export interface EventEdgeLedgerImportResult {
  readonly imported: true;
  readonly schema_version: number;
  readonly counts: EventEdgeLedgerExportCounts;
  readonly checksum_sha256: string;
}

const IMPORT_TABLE_SPECS = [
  {
    payloadKey: 'experiments' as const,
    tableName: 'experiments' as const,
    noDeleteTriggerName: 'trg_experiments_no_delete' as const,
  },
  {
    payloadKey: 'forecasts' as const,
    tableName: 'probability_forecasts' as const,
    noDeleteTriggerName: 'trg_probability_forecasts_no_delete' as const,
  },
  {
    payloadKey: 'contracts' as const,
    tableName: 'contract_lifecycle_history' as const,
    noDeleteTriggerName: 'trg_contract_lifecycle_history_no_delete' as const,
  },
  {
    payloadKey: 'settlements' as const,
    tableName: 'settlements' as const,
    noDeleteTriggerName: 'trg_settlements_no_delete' as const,
  },
] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateRowArray(
  raw: unknown,
  fieldName: 'experiments' | 'forecasts' | 'contracts' | 'settlements'
): readonly EventEdgeLedgerExportRow[] {
  if (!Array.isArray(raw)) {
    throw new LedgerImportValidationError(
      'INVALID_SNAPSHOT_FORMAT',
      `Snapshot field "${fieldName}" must be an array.`
    );
  }
  const rows: EventEdgeLedgerExportRow[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isPlainRecord(item)) {
      throw new LedgerImportValidationError(
        'INVALID_SNAPSHOT_FORMAT',
        `Snapshot field "${fieldName}[${i}]" must be a JSON object.`
      );
    }
    rows.push({ ...item });
  }
  return rows;
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const normA = a.trim().toLowerCase();
  const normB = b.trim().toLowerCase();
  if (normA.length !== normB.length || !/^[0-9a-f]{64}$/.test(normA) || !/^[0-9a-f]{64}$/.test(normB)) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(normA, 'utf8'), Buffer.from(normB, 'utf8'));
}

export function getCurrentEventEdgeSchemaVersion(): number {
  return EVENTEDGE_MIGRATIONS[EVENTEDGE_MIGRATIONS.length - 1].version;
}

/**
 * Validates a ledger import snapshot before any database write occurs:
 *  1) Structural shape (all export fields present and well-typed)
 *  2) schema_version equals the app's current ledger schema version
 *  3) counts match actual array lengths
 *  4) checksum_sha256 matches SHA-256 of canonical JSON of the four table arrays only
 */
export function validateEventEdgeLedgerImportPayload(
  rawBody: unknown,
  expectedSchemaVersion: number = getCurrentEventEdgeSchemaVersion()
): ValidatedEventEdgeLedgerImportPayload {
  if (!isPlainRecord(rawBody)) {
    throw new LedgerImportValidationError(
      'INVALID_SNAPSHOT_FORMAT',
      'Request body must be a JSON object matching the EventEdge ledger export format.'
    );
  }

  const schemaVersion = rawBody.schema_version;
  if (typeof schemaVersion !== 'number' || !Number.isInteger(schemaVersion)) {
    throw new LedgerImportValidationError(
      'SCHEMA_VERSION_MISMATCH',
      `Snapshot "schema_version" must be an integer matching current schema version ${expectedSchemaVersion}.`
    );
  }
  if (schemaVersion !== expectedSchemaVersion) {
    throw new LedgerImportValidationError(
      'SCHEMA_VERSION_MISMATCH',
      `Snapshot schema_version (${schemaVersion}) does not match current ledger schema version (${expectedSchemaVersion}).`
    );
  }

  const exportedAt = rawBody.exported_at;
  if (
    typeof exportedAt !== 'string' ||
    exportedAt.trim().length === 0 ||
    !Number.isFinite(Date.parse(exportedAt))
  ) {
    throw new LedgerImportValidationError(
      'INVALID_SNAPSHOT_FORMAT',
      'Snapshot "exported_at" must be a valid ISO-8601 UTC timestamp string.'
    );
  }

  const experiments = validateRowArray(rawBody.experiments, 'experiments');
  const forecasts = validateRowArray(rawBody.forecasts, 'forecasts');
  const contracts = validateRowArray(rawBody.contracts, 'contracts');
  const settlements = validateRowArray(rawBody.settlements, 'settlements');

  const rawCounts = rawBody.counts;
  if (!isPlainRecord(rawCounts)) {
    throw new LedgerImportValidationError(
      'COUNTS_MISMATCH',
      'Snapshot "counts" must be an object with integer counts for experiments, forecasts, contracts, and settlements.'
    );
  }

  const expectedCounts: EventEdgeLedgerExportCounts = {
    experiments: experiments.length,
    forecasts: forecasts.length,
    contracts: contracts.length,
    settlements: settlements.length,
  };

  for (const key of ['experiments', 'forecasts', 'contracts', 'settlements'] as const) {
    const declared = rawCounts[key];
    if (
      typeof declared !== 'number' ||
      !Number.isInteger(declared) ||
      declared !== expectedCounts[key]
    ) {
      throw new LedgerImportValidationError(
        'COUNTS_MISMATCH',
        `Snapshot counts.${key} (${String(declared)}) does not match actual ${key} array length (${expectedCounts[key]}).`
      );
    }
  }

  const rawChecksum = rawBody.checksum_sha256;
  if (typeof rawChecksum !== 'string' || !/^[0-9a-fA-F]{64}$/.test(rawChecksum.trim())) {
    throw new LedgerImportValidationError(
      'CHECKSUM_MISMATCH',
      'Snapshot "checksum_sha256" must be a 64-character SHA-256 hex digest.'
    );
  }

  const computedChecksum = computeEventEdgeLedgerExportChecksum({
    experiments,
    forecasts,
    contracts,
    settlements,
  });

  if (!timingSafeHexEqual(rawChecksum, computedChecksum)) {
    throw new LedgerImportValidationError(
      'CHECKSUM_MISMATCH',
      'Snapshot checksum_sha256 does not match the canonical SHA-256 digest of the four table arrays.'
    );
  }

  const confirmOverwrite = rawBody.confirm_overwrite === true;

  return {
    schema_version: schemaVersion,
    exported_at: exportedAt,
    experiments,
    forecasts,
    contracts,
    settlements,
    counts: expectedCounts,
    checksum_sha256: computedChecksum,
    confirm_overwrite: confirmOverwrite,
  };
}

function getAllowedColumnsForTable(
  db: DatabaseSync,
  tableName: (typeof IMPORT_TABLE_SPECS)[number]['tableName']
): readonly string[] {
  let rows: Array<{ name: string }>;
  switch (tableName) {
    case 'experiments':
      rows = db.prepare(`PRAGMA table_info(experiments)`).all() as unknown as Array<{ name: string }>;
      break;
    case 'probability_forecasts':
      rows = db
        .prepare(`PRAGMA table_info(probability_forecasts)`)
        .all() as unknown as Array<{ name: string }>;
      break;
    case 'contract_lifecycle_history':
      rows = db
        .prepare(`PRAGMA table_info(contract_lifecycle_history)`)
        .all() as unknown as Array<{ name: string }>;
      break;
    case 'settlements':
      rows = db.prepare(`PRAGMA table_info(settlements)`).all() as unknown as Array<{ name: string }>;
      break;
  }
  return rows.map((r) => r.name);
}

function toSqlValue(value: unknown): SQLInputValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
    return value;
  }
  if (typeof value === 'boolean') {
    return value ? 1 : 0;
  }
  return JSON.stringify(value);
}

function insertRowsForTable(
  db: DatabaseSync,
  tableName: (typeof IMPORT_TABLE_SPECS)[number]['tableName'],
  rows: readonly EventEdgeLedgerExportRow[]
): void {
  if (rows.length === 0) return;

  const allowedColumns = getAllowedColumnsForTable(db, tableName);
  const allowedSet = new Set(allowedColumns);

  // Validate every row's keys strictly against schema table_info allowlist before inserting
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    for (const key of Object.keys(row)) {
      if (!allowedSet.has(key)) {
        throw new LedgerImportValidationError(
          'INVALID_COLUMN_NAME',
          `Unknown column "${key}" in ${tableName}[${i}].`
        );
      }
    }
  }

  for (const row of rows) {
    // Include only columns present in the row and verified against the table's schema allowlist
    const cols = allowedColumns.filter((col) => Object.prototype.hasOwnProperty.call(row, col));
    if (cols.length === 0) {
      throw new LedgerImportValidationError(
        'INVALID_SNAPSHOT_FORMAT',
        `Empty row object supplied for table "${tableName}".`
      );
    }
    const placeholders = cols.map(() => '?').join(', ');
    const quotedCols = cols.map((c) => `"${c}"`).join(', ');
    const values = cols.map((c) => toSqlValue(row[c]));
    const stmt = db.prepare(`INSERT INTO "${tableName}" (${quotedCols}) VALUES (${placeholders})`);
    stmt.run(...values);
  }
}

/**
 * Replaces the contents of the four exported ledger tables (`experiments`,
 * `probability_forecasts`, `contract_lifecycle_history`, `settlements`) inside a single
 * atomic SQLite transaction after validating checksum, schema_version, counts, and overwrite guard.
 *
 * Existing append-only `BEFORE DELETE` triggers are temporarily dropped and identically recreated
 * within the same SQLite transaction so any failure rolls back both rows and triggers atomically.
 */
export function importEventEdgeLedger(
  db: DatabaseSync,
  rawBody: unknown
): EventEdgeLedgerImportResult {
  const currentAppVersion = getCurrentEventEdgeSchemaVersion();
  const dbVersionRow = db
    .prepare(`SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations`)
    .get() as { version: number | null } | undefined;
  const dbSchemaVersion =
    typeof dbVersionRow?.version === 'number' && Number.isFinite(dbVersionRow.version)
      ? Math.trunc(dbVersionRow.version)
      : currentAppVersion;

  if (dbSchemaVersion !== currentAppVersion) {
    throw new LedgerImportValidationError(
      'SCHEMA_VERSION_MISMATCH',
      `Database schema version (${dbSchemaVersion}) does not match expected app schema version (${currentAppVersion}).`
    );
  }

  // Validate everything BEFORE starting a write transaction or modifying anything
  const validated = validateEventEdgeLedgerImportPayload(rawBody, currentAppVersion);

  // Check column allowlists before starting transaction as well
  for (const spec of IMPORT_TABLE_SPECS) {
    const allowedSet = new Set(getAllowedColumnsForTable(db, spec.tableName));
    const rows = validated[spec.payloadKey];
    for (let i = 0; i < rows.length; i += 1) {
      for (const key of Object.keys(rows[i])) {
        if (!allowedSet.has(key)) {
          throw new LedgerImportValidationError(
            'INVALID_COLUMN_NAME',
            `Unknown column "${key}" in ${spec.payloadKey}[${i}].`
          );
        }
      }
    }
  }

  const fkRow = db.prepare(`PRAGMA foreign_keys`).get() as { foreign_keys?: number } | undefined;
  const foreignKeysWereOn = fkRow?.foreign_keys === 1;

  // PRAGMA foreign_keys must be toggled outside an active transaction in SQLite.
  // Disabling during snapshot restore allows restoring exported rows even when secondary
  // tables (e.g. settlement_rule_versions) are not part of the 4-table snapshot.
  if (foreignKeysWereOn) {
    db.exec('PRAGMA foreign_keys = OFF');
  }

  let inTransaction = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    inTransaction = true;

    const countRow = db
      .prepare(`SELECT COUNT(*) AS count FROM experiments`)
      .get() as { count: number } | undefined;
    const existingExperimentsCount = Number(countRow?.count ?? 0);

    if (existingExperimentsCount > 0 && !validated.confirm_overwrite) {
      throw new LedgerImportConflictError(existingExperimentsCount);
    }

    // Capture exact existing BEFORE DELETE trigger SQL for the 4 tables so they are restored identically
    const triggerRows = db
      .prepare(
        `SELECT name, sql FROM sqlite_master
         WHERE type = 'trigger'
           AND name IN (
             'trg_experiments_no_delete',
             'trg_probability_forecasts_no_delete',
             'trg_contract_lifecycle_history_no_delete',
             'trg_settlements_no_delete'
           )`
      )
      .all() as unknown as Array<{ name: string; sql: string | null }>;

    // Drop the 4 BEFORE DELETE triggers inside the transaction (transactional DDL in SQLite)
    db.exec(`DROP TRIGGER IF EXISTS trg_experiments_no_delete`);
    db.exec(`DROP TRIGGER IF EXISTS trg_probability_forecasts_no_delete`);
    db.exec(`DROP TRIGGER IF EXISTS trg_contract_lifecycle_history_no_delete`);
    db.exec(`DROP TRIGGER IF EXISTS trg_settlements_no_delete`);

    // Clear and replace all four tables inside the same transaction
    db.exec(`DELETE FROM settlements`);
    db.exec(`DELETE FROM contract_lifecycle_history`);
    db.exec(`DELETE FROM probability_forecasts`);
    db.exec(`DELETE FROM experiments`);

    insertRowsForTable(db, 'experiments', validated.experiments);
    insertRowsForTable(db, 'probability_forecasts', validated.forecasts);
    insertRowsForTable(db, 'contract_lifecycle_history', validated.contracts);
    insertRowsForTable(db, 'settlements', validated.settlements);

    // Restore every BEFORE DELETE immutability trigger identically before commit
    for (const trg of triggerRows) {
      if (typeof trg.sql === 'string' && trg.sql.trim().length > 0) {
        db.exec(trg.sql);
      }
    }

    db.exec('COMMIT');
    inTransaction = false;

    if (validated.counts.experiments > 0) {
      clearLedgerWipeGuardIfPopulated(validated.counts.experiments, 'IMPORT');
    }

    return {
      imported: true,
      schema_version: validated.schema_version,
      counts: validated.counts,
      checksum_sha256: validated.checksum_sha256,
    };
  } catch (err) {
    if (inTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure
      }
    }
    if (err instanceof LedgerImportValidationError || err instanceof LedgerImportConflictError) {
      throw err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new LedgerImportValidationError(
      'LEDGER_IMPORT_CONSTRAINT_VIOLATION',
      `Failed to import EventEdge ledger snapshot: ${msg}`
    );
  } finally {
    if (foreignKeysWereOn) {
      try {
        db.exec('PRAGMA foreign_keys = ON');
      } catch {
        // Ignore pragma restore error on closed handle
      }
    }
  }
}

/**
 * Validates and imports a snapshot JSON payload into the EventEdge SQLite ledger at `ledgerDbPath`.
 * Validation runs strictly before opening or creating the database file so invalid payloads
 * never touch disk.
 */
export function importEventEdgeLedgerToPath(
  rawBody: unknown,
  ledgerDbPath?: string
): EventEdgeLedgerImportResult {
  // Validate snapshot integrity BEFORE touching the database file
  validateEventEdgeLedgerImportPayload(rawBody, getCurrentEventEdgeSchemaVersion());

  const resolvedPath = path.resolve(
    ledgerDbPath ?? process.env.EVENTEDGE_LEDGER_DB ?? getDefaultEventEdgeLedgerDbPath()
  );

  const { db } = initializeEventEdgeLedger(resolvedPath);
  try {
    return importEventEdgeLedger(db, rawBody);
  } finally {
    db.close();
  }
}
