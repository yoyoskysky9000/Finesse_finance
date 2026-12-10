import crypto from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { resolveEventEdgeLedgerDbPath } from '../config/index';

/**
 * Current EventEdge ledger export format schema_version.
 *
 * Bumped from 8 (legacy 4-table export: experiments, forecasts, contracts, settlements)
 * to 9 to cover full ledger state including `market_snapshots`,
 * `settlement_rule_versions`, and `experiment_status_history`.
 */
export const EVENTEDGE_LEDGER_EXPORT_SCHEMA_VERSION = 9 as const;

export type EventEdgeLedgerExportRow = Readonly<Record<string, unknown>>;

export interface EventEdgeLedgerExportTables {
  readonly experiments: readonly EventEdgeLedgerExportRow[];
  readonly forecasts: readonly EventEdgeLedgerExportRow[];
  readonly contracts: readonly EventEdgeLedgerExportRow[];
  readonly settlements: readonly EventEdgeLedgerExportRow[];
  readonly market_snapshots: readonly EventEdgeLedgerExportRow[];
  readonly settlement_rule_versions: readonly EventEdgeLedgerExportRow[];
  readonly experiment_status_history: readonly EventEdgeLedgerExportRow[];
}

export interface EventEdgeLedgerExportCounts {
  readonly experiments: number;
  readonly forecasts: number;
  readonly contracts: number;
  readonly settlements: number;
  readonly market_snapshots: number;
  readonly settlement_rule_versions: number;
  readonly experiment_status_history: number;
}

export interface EventEdgeLedgerExportPayload {
  readonly schema_version: number;
  readonly exported_at: string;
  readonly experiments: readonly EventEdgeLedgerExportRow[];
  readonly forecasts: readonly EventEdgeLedgerExportRow[];
  readonly contracts: readonly EventEdgeLedgerExportRow[];
  readonly settlements: readonly EventEdgeLedgerExportRow[];
  readonly market_snapshots: readonly EventEdgeLedgerExportRow[];
  readonly settlement_rule_versions: readonly EventEdgeLedgerExportRow[];
  readonly experiment_status_history: readonly EventEdgeLedgerExportRow[];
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
 * (sorted keys, no whitespace) of the seven exported table arrays only.
 */
export function computeEventEdgeLedgerExportChecksum(
  tables: EventEdgeLedgerExportTables
): string {
  const canonicalPayload = canonicalJsonStringify({
    contracts: tables.contracts,
    experiment_status_history: tables.experiment_status_history,
    experiments: tables.experiments,
    forecasts: tables.forecasts,
    market_snapshots: tables.market_snapshots,
    settlement_rule_versions: tables.settlement_rule_versions,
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
    market_snapshots: [],
    settlement_rule_versions: [],
    experiment_status_history: [],
  };
  return {
    schema_version: 0,
    exported_at: exportedAt,
    experiments: tables.experiments,
    forecasts: tables.forecasts,
    contracts: tables.contracts,
    settlements: tables.settlements,
    market_snapshots: tables.market_snapshots,
    settlement_rule_versions: tables.settlement_rule_versions,
    experiment_status_history: tables.experiment_status_history,
    counts: {
      experiments: 0,
      forecasts: 0,
      contracts: 0,
      settlements: 0,
      market_snapshots: 0,
      settlement_rule_versions: 0,
      experiment_status_history: 0,
    },
    checksum_sha256: computeEventEdgeLedgerExportChecksum(tables),
  };
}

/**
 * Exports a consistent read-only snapshot of the EventEdge ledger from an open SQLite handle.
 *
 * All seven exported tables (`experiments`, `probability_forecasts`, `contract_lifecycle_history`,
 * `settlements`, `market_snapshots`, `settlement_rule_versions`, `experiment_status_history`)
 * and `schema_migrations` are read inside a single SQLite read transaction so concurrent cycles
 * cannot produce a torn export. Missing tables export as empty arrays.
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

    let dbMigrationVersion = 0;
    if (existingTables.has('schema_migrations')) {
      const versionRow = db
        .prepare(`SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations`)
        .get() as { version: number | null } | undefined;
      dbMigrationVersion =
        typeof versionRow?.version === 'number' && Number.isFinite(versionRow.version)
          ? Math.trunc(versionRow.version)
          : 0;
    }

    const schemaVersion =
      dbMigrationVersion > 0 ? EVENTEDGE_LEDGER_EXPORT_SCHEMA_VERSION : 0;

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

    const marketSnapshots = existingTables.has('market_snapshots')
      ? normalizeRows(db.prepare(`SELECT * FROM market_snapshots ORDER BY rowid ASC`).all())
      : [];

    const settlementRuleVersions = existingTables.has('settlement_rule_versions')
      ? normalizeRows(
          db.prepare(`SELECT * FROM settlement_rule_versions ORDER BY rowid ASC`).all()
        )
      : [];

    const experimentStatusHistory = existingTables.has('experiment_status_history')
      ? normalizeRows(
          db.prepare(`SELECT * FROM experiment_status_history ORDER BY rowid ASC`).all()
        )
      : [];

    db.exec('COMMIT');
    inTransaction = false;

    const tables: EventEdgeLedgerExportTables = {
      experiments,
      forecasts,
      contracts,
      settlements,
      market_snapshots: marketSnapshots,
      settlement_rule_versions: settlementRuleVersions,
      experiment_status_history: experimentStatusHistory,
    };

    return {
      schema_version: schemaVersion,
      exported_at: exportedAt,
      experiments,
      forecasts,
      contracts,
      settlements,
      market_snapshots: marketSnapshots,
      settlement_rule_versions: settlementRuleVersions,
      experiment_status_history: experimentStatusHistory,
      counts: {
        experiments: experiments.length,
        forecasts: forecasts.length,
        contracts: contracts.length,
        settlements: settlements.length,
        market_snapshots: marketSnapshots.length,
        settlement_rule_versions: settlementRuleVersions.length,
        experiment_status_history: experimentStatusHistory.length,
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
  const resolvedPath = resolveEventEdgeLedgerDbPath(ledgerDbPath);

  if (resolvedPath !== ':memory:' && !fs.existsSync(resolvedPath)) {
    return buildEmptyExportPayload(exportedAt);
  }

  const db = new DatabaseSync(resolvedPath, { readOnly: true });
  try {
    return exportEventEdgeLedger(db, { exportedAt });
  } finally {
    db.close();
  }
}
