import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getDefaultEventEdgeLedgerDbPath } from '../config/index';

export type EventEdgeLedgerExportRow = Readonly<Record<string, unknown>>;

export interface EventEdgeLedgerExportTables {
  readonly experiments: readonly EventEdgeLedgerExportRow[];
  readonly forecasts: readonly EventEdgeLedgerExportRow[];
  readonly contracts: readonly EventEdgeLedgerExportRow[];
  readonly settlements: readonly EventEdgeLedgerExportRow[];
}

export interface EventEdgeLedgerExportCounts {
  readonly experiments: number;
  readonly forecasts: number;
  readonly contracts: number;
  readonly settlements: number;
}

export interface EventEdgeLedgerExportPayload {
  readonly schema_version: number;
  readonly exported_at: string;
  readonly experiments: readonly EventEdgeLedgerExportRow[];
  readonly forecasts: readonly EventEdgeLedgerExportRow[];
  readonly contracts: readonly EventEdgeLedgerExportRow[];
  readonly settlements: readonly EventEdgeLedgerExportRow[];
  readonly counts: EventEdgeLedgerExportCounts;
  readonly checksum_sha256: string;
}

export interface ExportEventEdgeLedgerOptions {
  /** Optional deterministic ISO-8601 UTC timestamp for `exported_at` (defaults to current UTC time). */
  readonly exportedAt?: string;
}

/**
 * Produces canonical JSON with recursively sorted object keys and zero whitespace.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => {
      const serialized = canonicalJsonStringify(item);
      return serialized === undefined ? 'null' : serialized;
    });
    return `[${items.join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const sortedKeys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const entries: string[] = [];
  for (const key of sortedKeys) {
    const fieldValue = record[key];
    if (fieldValue === undefined) continue;
    const serializedValue = canonicalJsonStringify(fieldValue);
    if (serializedValue === undefined) continue;
    entries.push(`${JSON.stringify(key)}:${serializedValue}`);
  }
  return `{${entries.join(',')}}`;
}

/**
 * Computes the SHA-256 hex digest over the canonical JSON serialization
 * (sorted keys, no whitespace) of the four exported table arrays only.
 */
export function computeEventEdgeLedgerExportChecksum(
  tables: EventEdgeLedgerExportTables
): string {
  const canonicalPayload = canonicalJsonStringify({
    contracts: tables.contracts,
    experiments: tables.experiments,
    forecasts: tables.forecasts,
    settlements: tables.settlements,
  });
  return crypto.createHash('sha256').update(canonicalPayload, 'utf8').digest('hex');
}

function normalizeRows(rawRows: unknown[]): readonly EventEdgeLedgerExportRow[] {
  return rawRows.map((row) => ({ ...(row as Record<string, unknown>) }));
}

function buildEmptyExportPayload(exportedAt: string): EventEdgeLedgerExportPayload {
  const tables: EventEdgeLedgerExportTables = {
    experiments: [],
    forecasts: [],
    contracts: [],
    settlements: [],
  };
  return {
    schema_version: 0,
    exported_at: exportedAt,
    experiments: tables.experiments,
    forecasts: tables.forecasts,
    contracts: tables.contracts,
    settlements: tables.settlements,
    counts: {
      experiments: 0,
      forecasts: 0,
      contracts: 0,
      settlements: 0,
    },
    checksum_sha256: computeEventEdgeLedgerExportChecksum(tables),
  };
}

/**
 * Exports a consistent read-only snapshot of the EventEdge ledger from an open SQLite handle.
 *
 * All four tables (`experiments`, `probability_forecasts`, `contract_lifecycle_history`,
 * `settlements`) and `schema_migrations` are read inside a single SQLite read transaction so
 * concurrent cycles cannot produce a torn export. Missing tables export as empty arrays.
 */
export function exportEventEdgeLedger(
  db: DatabaseSync,
  options: ExportEventEdgeLedgerOptions = {}
): EventEdgeLedgerExportPayload {
  const exportedAt = options.exportedAt ?? new Date().toISOString();

  let inTransaction = false;
  try {
    db.exec('BEGIN DEFERRED');
    inTransaction = true;

    const tableRows = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .all() as unknown as Array<{ name: string }>;
    const existingTables = new Set(tableRows.map((row) => row.name));

    let schemaVersion = 0;
    if (existingTables.has('schema_migrations')) {
      const versionRow = db
        .prepare(`SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations`)
        .get() as { version: number | null } | undefined;
      schemaVersion =
        typeof versionRow?.version === 'number' && Number.isFinite(versionRow.version)
          ? Math.trunc(versionRow.version)
          : 0;
    }

    const experiments = existingTables.has('experiments')
      ? normalizeRows(db.prepare(`SELECT * FROM experiments ORDER BY rowid ASC`).all())
      : [];

    const forecasts = existingTables.has('probability_forecasts')
      ? normalizeRows(db.prepare(`SELECT * FROM probability_forecasts ORDER BY rowid ASC`).all())
      : [];

    const contracts = existingTables.has('contract_lifecycle_history')
      ? normalizeRows(
          db.prepare(`SELECT * FROM contract_lifecycle_history ORDER BY rowid ASC`).all()
        )
      : [];

    const settlements = existingTables.has('settlements')
      ? normalizeRows(db.prepare(`SELECT * FROM settlements ORDER BY rowid ASC`).all())
      : [];

    db.exec('COMMIT');
    inTransaction = false;

    const tables: EventEdgeLedgerExportTables = {
      experiments,
      forecasts,
      contracts,
      settlements,
    };

    return {
      schema_version: schemaVersion,
      exported_at: exportedAt,
      experiments,
      forecasts,
      contracts,
      settlements,
      counts: {
        experiments: experiments.length,
        forecasts: forecasts.length,
        contracts: contracts.length,
        settlements: settlements.length,
      },
      checksum_sha256: computeEventEdgeLedgerExportChecksum(tables),
    };
  } catch (err) {
    if (inTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure on read-only error path
      }
    }
    throw err;
  }
}

/**
 * Opens the EventEdge SQLite ledger strictly in read-only mode and exports a consistent snapshot.
 * If the database file does not exist yet, returns an empty snapshot with schema_version 0
 * without creating any file on disk.
 */
export function exportEventEdgeLedgerFromPath(
  ledgerDbPath?: string,
  options: ExportEventEdgeLedgerOptions = {}
): EventEdgeLedgerExportPayload {
  const exportedAt = options.exportedAt ?? new Date().toISOString();
  const resolvedPath = path.resolve(
    ledgerDbPath ?? process.env.EVENTEDGE_LEDGER_DB ?? getDefaultEventEdgeLedgerDbPath()
  );

  if (!fs.existsSync(resolvedPath)) {
    return buildEmptyExportPayload(exportedAt);
  }

  const db = new DatabaseSync(resolvedPath, { readOnly: true });
  try {
    return exportEventEdgeLedger(db, { exportedAt });
  } finally {
    db.close();
  }
}
