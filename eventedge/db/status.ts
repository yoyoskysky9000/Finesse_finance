import {
  computeEventEdgeConfigHash,
  createEventEdgeConfig,
} from '../config/index';
import { createSecondExperimentConfig } from '../runner/registerSecondExperiment';
import {
  exportEventEdgeLedger,
  exportEventEdgeLedgerFromPath,
  type EventEdgeLedgerExportPayload,
  type EventEdgeLedgerExportRow,
} from './export';
import { getLedgerWipeGuardState } from './wipeGuard';
import type { DatabaseSync } from 'node:sqlite';

export interface EventEdgeExperimentForecastStageCounts {
  readonly p_base: number;
  readonly p_quant: number;
  readonly p_ensemble: number;
  readonly total: number;
}

export interface EventEdgeStatusExperimentEntry {
  readonly id: string;
  readonly experiment_id: string;
  readonly status: string;
  readonly run_mode: string | null;
  readonly model_version: string;
  readonly registered_at: string;
  readonly window_end: string | null;
  readonly config_hash: string;
  readonly frozen_config_hash: string;
}

export interface EventEdgeStatusCounts {
  readonly experiments: number;
  readonly forecasts: number;
  readonly forecasts_by_experiment: Record<string, EventEdgeExperimentForecastStageCounts>;
  readonly contracts: number;
  readonly settlements: number;
  readonly market_snapshots: number;
  readonly settlement_rule_versions: number;
  readonly experiment_status_history: number;
}

export interface EventEdgeStatusPayload {
  readonly status: 'OK' | 'LEDGER_WIPE_DETECTED';
  readonly LEDGER_WIPE_DETECTED: boolean;
  readonly ledger_wipe_detected: boolean;
  readonly schema_version: number;
  readonly exported_at: string;
  readonly checksum_sha256: string;
  readonly export_checksum_sha256: string;
  readonly experiments: readonly EventEdgeStatusExperimentEntry[];
  readonly counts: EventEdgeStatusCounts;
  readonly guard: {
    readonly LEDGER_WIPE_DETECTED: boolean;
    readonly state: 'OK' | 'LEDGER_WIPE_DETECTED';
    readonly detected: boolean;
    readonly expected_experiment_ids: readonly string[];
    readonly durable_export_url: string | null;
    readonly reason: string | null;
    readonly detected_at: string | null;
    readonly restore_endpoint: string;
    readonly instruction: string | null;
  };
  readonly live_mode_disabled: true;
}

function deriveRunModeForExperiment(row: EventEdgeLedgerExportRow): string | null {
  const notes = typeof row.notes === 'string' ? row.notes : '';
  const explicitMatch = notes.match(/\b(?:run_mode|mode)\s*=\s*(OBSERVE|PAPER|DEMO)\b/i);
  if (explicitMatch?.[1]) {
    return explicitMatch[1].toUpperCase();
  }

  const configHash = typeof row.config_hash === 'string' ? row.config_hash.trim() : '';
  if (configHash.length === 64) {
    for (const candidateMode of ['OBSERVE', 'PAPER'] as const) {
      const targetedHash = computeEventEdgeConfigHash(
        createSecondExperimentConfig({ mode: candidateMode, env: {} })
      );
      if (configHash === targetedHash) {
        return candidateMode;
      }
      const defaultHash = computeEventEdgeConfigHash(
        createEventEdgeConfig({ mode: candidateMode }, {})
      );
      if (configHash === defaultHash) {
        return candidateMode;
      }
    }
  }

  return null;
}

function deriveWindowEndIso(row: EventEdgeLedgerExportRow): string | null {
  const registeredAt = typeof row.registered_at === 'string' ? row.registered_at.trim() : '';
  const regMs = Date.parse(registeredAt);
  if (!Number.isFinite(regMs)) {
    return null;
  }

  const sampleDefinition =
    typeof row.sample_definition === 'string' ? row.sample_definition : '';
  const notes = typeof row.notes === 'string' ? row.notes : '';
  const daysMatch =
    sampleDefinition.match(/\b(\d+)\s+days?\b/i) ?? notes.match(/\b(\d+)\s+days?\b/i);
  if (!daysMatch?.[1]) {
    return null;
  }

  const days = Number(daysMatch[1]);
  if (!Number.isInteger(days) || days <= 0) {
    return null;
  }

  return new Date(regMs + days * 24 * 60 * 60 * 1000).toISOString();
}

function buildStatusFromExportSnapshot(
  snapshot: EventEdgeLedgerExportPayload
): EventEdgeStatusPayload {
  const guard = getLedgerWipeGuardState();

  const forecastsByExperiment: Record<
    string,
    { p_base: number; p_quant: number; p_ensemble: number; total: number }
  > = {};

  const experiments: EventEdgeStatusExperimentEntry[] = snapshot.experiments.map((row) => {
    const id = String(row.experiment_id ?? '');
    const configHash = String(row.config_hash ?? '');
    if (id.length > 0 && !forecastsByExperiment[id]) {
      forecastsByExperiment[id] = {
        p_base: 0,
        p_quant: 0,
        p_ensemble: 0,
        total: 0,
      };
    }
    return {
      id,
      experiment_id: id,
      status: String(row.status ?? ''),
      run_mode: deriveRunModeForExperiment(row),
      model_version: String(row.model_version ?? ''),
      registered_at: String(row.registered_at ?? ''),
      window_end: deriveWindowEndIso(row),
      config_hash: configHash,
      frozen_config_hash: configHash,
    };
  });

  for (const row of snapshot.forecasts) {
    const expId = String(row.experiment_id ?? '');
    if (!forecastsByExperiment[expId]) {
      forecastsByExperiment[expId] = {
        p_base: 0,
        p_quant: 0,
        p_ensemble: 0,
        total: 0,
      };
    }
    const bucket = forecastsByExperiment[expId];
    bucket.total += 1;
    const stage = String(row.forecast_stage ?? '');
    if (stage === 'p_base') {
      bucket.p_base += 1;
    } else if (stage === 'p_quant') {
      bucket.p_quant += 1;
    } else if (stage === 'p_ensemble') {
      bucket.p_ensemble += 1;
    }
  }

  return {
    status: guard.state,
    LEDGER_WIPE_DETECTED: guard.detected,
    ledger_wipe_detected: guard.detected,
    schema_version: snapshot.schema_version,
    exported_at: snapshot.exported_at,
    checksum_sha256: snapshot.checksum_sha256,
    export_checksum_sha256: snapshot.checksum_sha256,
    experiments,
    counts: {
      experiments: snapshot.counts.experiments,
      forecasts: snapshot.counts.forecasts,
      forecasts_by_experiment: forecastsByExperiment,
      contracts: snapshot.counts.contracts,
      settlements: snapshot.counts.settlements,
      market_snapshots: snapshot.counts.market_snapshots,
      settlement_rule_versions: snapshot.counts.settlement_rule_versions,
      experiment_status_history: snapshot.counts.experiment_status_history,
    },
    guard: {
      LEDGER_WIPE_DETECTED: guard.detected,
      state: guard.state,
      detected: guard.detected,
      expected_experiment_ids: [...guard.expectedExperimentIds],
      durable_export_url: guard.durableExportUrl,
      reason: guard.reason,
      detected_at: guard.detectedAt,
      restore_endpoint: guard.restoreEndpoint,
      instruction: guard.instruction,
    },
    live_mode_disabled: true,
  };
}

/**
 * Builds a live read-only EventEdge status payload directly from an open SQLite handle.
 * Never caches or hardcodes counts or experiment metadata.
 */
export function buildEventEdgeStatus(db: DatabaseSync): EventEdgeStatusPayload {
  const snapshot = exportEventEdgeLedger(db);
  return buildStatusFromExportSnapshot(snapshot);
}

/**
 * Builds a live read-only EventEdge status payload directly from the SQLite ledger at `ledgerDbPath`.
 * Opens the database in read-only mode (never creating or mutating files) and derives all counts
 * and the export checksum from the exact same consistent snapshot format as GET /api/eventedge/ledger/export.
 */
export function buildEventEdgeStatusFromPath(ledgerDbPath?: string): EventEdgeStatusPayload {
  const snapshot = exportEventEdgeLedgerFromPath(ledgerDbPath);
  return buildStatusFromExportSnapshot(snapshot);
}
