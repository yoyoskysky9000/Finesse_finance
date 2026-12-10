import { resolveEventEdgeLedgerDbPath } from '../config/index';
import {
  fetchEventEdgeDurableExport,
  type FirestoreDurableStoreAdapter,
  type GcsDurableStoreAdapter,
} from './durableExportStore';
import type { EventEdgeLedgerExportCounts } from './export';
import {
  getCurrentEventEdgeSchemaVersion,
  importEventEdgeLedger,
  LedgerImportRollbackError,
  validateEventEdgeLedgerImportPayload,
} from './import';
import { initializeEventEdgeLedger } from './migrations';
import {
  clearLedgerWipeGuardIfPopulated,
  extractExperimentIdsFromExportPayload,
  tripLedgerWipeGuard,
} from './wipeGuard';

export interface StartupRestoreLogger {
  readonly info: (message: string) => void;
  readonly warn: (message: string) => void;
  readonly critical?: (message: string) => void;
}

export interface RestoreEventEdgeLedgerOnStartupOptions {
  /** Environment map (defaults to `process.env`). */
  readonly env?: Record<string, string | undefined>;
  /** Optional explicit ledger SQLite path (defaults to `env.EVENTEDGE_LEDGER_DB` or default path). */
  readonly ledgerDbPath?: string;
  /** Optional fetch implementation override for deterministic testing. */
  readonly fetchFn?: typeof fetch;
  /** Optional Firestore adapter override for deterministic testing. */
  readonly firestoreAdapter?: FirestoreDurableStoreAdapter;
  /** Optional Cloud Storage adapter override for deterministic testing. */
  readonly gcsAdapter?: GcsDurableStoreAdapter;
  /** Optional import implementation override for deterministic testing of restore failures. */
  readonly importFn?: typeof importEventEdgeLedger;
  /** Explicitly allow applying a snapshot whose forecasts or settlements count is lower than local. */
  readonly forceOverwrite?: boolean;
  /** Request timeout in milliseconds (defaults to 15000ms). */
  readonly timeoutMs?: number;
  /** Optional logger (defaults to `console.log` / `console.warn` / `console.error`). */
  readonly logger?: StartupRestoreLogger;
}

export type EventEdgeStartupRestoreResult =
  | { readonly status: 'SKIPPED_UNSET' }
  | {
      readonly status: 'SKIPPED_LOCAL_NON_EMPTY';
      readonly existingExperimentsCount: number;
      readonly existingForecastsCount: number;
      readonly emptyForecastsWarning?: string;
    }
  | { readonly status: 'SKIPPED_REMOTE_EMPTY'; readonly url: string }
  | {
      readonly status: 'REFUSED_ROLLBACK';
      readonly url: string;
      readonly reason: string;
      readonly localForecastsCount: number;
      readonly snapshotForecastsCount: number;
      readonly localSettlementsCount: number;
      readonly snapshotSettlementsCount: number;
    }
  | {
      readonly status: 'RESTORED';
      readonly url: string;
      readonly schema_version: number;
      readonly counts: EventEdgeLedgerExportCounts;
      readonly checksum_sha256: string;
      readonly logLine: string;
    }
  | {
      readonly status: 'FAILED';
      readonly url: string;
      readonly reason: string;
      readonly ledgerWipeDetected?: boolean;
      readonly expectedExperimentIds?: readonly string[];
    };

const DEFAULT_LOGGER: Required<StartupRestoreLogger> = {
  info: (msg: string) => console.log(msg),
  warn: (msg: string) => console.warn(msg),
  critical: (msg: string) => console.error(msg),
};

/**
 * Restores the local EventEdge SQLite ledger on server startup from `EVENTEDGE_DURABLE_EXPORT_URL`
 * (`firestore://...`, `gs://...`, or `https://...`).
 *
 * Behavior (including Fixes 1.1, 1.2, 1.3, 1.4):
 *  - If `EVENTEDGE_DURABLE_EXPORT_URL` is unset/blank: skips completely (unchanged behavior).
 *  - Runs EventEdge migrations first against `resolveEventEdgeLedgerDbPath(...)`.
 *  - Checks local `experiments`, `probability_forecasts`, AND `settlements` counts:
 *    - If `experiments > 0` AND `probability_forecasts > 0` (and `forceOverwrite` is not set):
 *      local ledger wins (`SKIPPED_LOCAL_NON_EMPTY`, 0 fetches).
 *    - If `experiments > 0` AND `probability_forecasts === 0`: does NOT skip silently; logs
 *      loudly and checks the durable export to recover missing forecasts if available.
 *  - Rollback guard: refuses to apply any snapshot whose `counts.forecasts` or `counts.settlements`
 *    are LOWER than the current local table counts unless explicit `forceOverwrite: true` is set,
 *    logging a `CRITICAL` line and returning `REFUSED_ROLLBACK`.
 *  - Never throws or crashes the server on fetch/validation failure; logs a clear WARNING instead.
 */
export async function restoreEventEdgeLedgerOnStartup(
  options: RestoreEventEdgeLedgerOnStartupOptions = {}
): Promise<EventEdgeStartupRestoreResult> {
  const env = options.env ?? process.env;
  const logger = options.logger ?? DEFAULT_LOGGER;
  const rawUrl = env.EVENTEDGE_DURABLE_EXPORT_URL?.trim() ?? '';

  if (rawUrl.length === 0) {
    return { status: 'SKIPPED_UNSET' };
  }

  const resolvedPath = resolveEventEdgeLedgerDbPath(options.ledgerDbPath, env);
  const forceOverwrite = options.forceOverwrite === true;

  let db: ReturnType<typeof initializeEventEdgeLedger>['db'] | null = null;
  let remoteExperimentIds: string[] = [];
  let resolvedRemoteUrl = rawUrl;
  const logCritical = logger.critical ?? DEFAULT_LOGGER.critical;

  try {
    const initialized = initializeEventEdgeLedger(resolvedPath);
    db = initialized.db;

    const existingExperimentsCount = Number(
      (db.prepare(`SELECT COUNT(*) AS count FROM experiments`).get() as { count: number } | undefined)
        ?.count ?? 0
    );
    const existingForecastsCount = Number(
      (
        db
          .prepare(`SELECT COUNT(*) AS count FROM probability_forecasts`)
          .get() as { count: number } | undefined
      )?.count ?? 0
    );
    const existingSettlementsCount = Number(
      (db.prepare(`SELECT COUNT(*) AS count FROM settlements`).get() as { count: number } | undefined)
        ?.count ?? 0
    );

    if (existingExperimentsCount > 0 && existingForecastsCount > 0 && !forceOverwrite) {
      return {
        status: 'SKIPPED_LOCAL_NON_EMPTY',
        existingExperimentsCount,
        existingForecastsCount,
      };
    }

    let emptyForecastsWarning: string | undefined;
    if (existingExperimentsCount > 0 && existingForecastsCount === 0) {
      emptyForecastsWarning =
        `CRITICAL [EVENTEDGE_EMPTY_FORECASTS_WITH_EXPERIMENTS]: Local EventEdge ledger has ` +
        `${existingExperimentsCount} experiment(s) registered but 0 probability_forecasts rows ` +
        `(settlements=${existingSettlementsCount}). Refusing to skip startup restore silently; checking durable export at ${rawUrl}.`;
      logger.warn(emptyForecastsWarning);
      logCritical(emptyForecastsWarning);
    }

    const fetched = await fetchEventEdgeDurableExport(rawUrl, {
      env,
      fetchFn: options.fetchFn,
      firestoreAdapter: options.firestoreAdapter,
      gcsAdapter: options.gcsAdapter,
      timeoutMs: options.timeoutMs,
    });
    resolvedRemoteUrl = fetched.resolvedUrl;
    const payload = fetched.payload;

    // Record any experiment IDs present in the durable export BEFORE validation/import
    // so that if validation or DB restore fails while local `experiments` remains empty,
    // the startup guard can loudly trip LEDGER_WIPE_DETECTED naming those exact IDs.
    remoteExperimentIds = extractExperimentIdsFromExportPayload(payload);

    // Validate snapshot with the exact same rules as POST /api/eventedge/ledger/import
    const validated = validateEventEdgeLedgerImportPayload(
      payload,
      getCurrentEventEdgeSchemaVersion()
    );

    // Fix 1.3 — Rollback guard: refuse to apply snapshot with fewer forecasts or settlements
    // than the current local table counts unless explicit forceOverwrite is set.
    const forecastsWouldRollback = validated.counts.forecasts < existingForecastsCount;
    const settlementsWouldRollback = validated.counts.settlements < existingSettlementsCount;
    if ((forecastsWouldRollback || settlementsWouldRollback) && !forceOverwrite) {
      const reason =
        `Snapshot counts (forecasts=${validated.counts.forecasts}, settlements=${validated.counts.settlements}) ` +
        `are lower than local counts (forecasts=${existingForecastsCount}, settlements=${existingSettlementsCount}) without force_overwrite.`;
      logCritical(
        `CRITICAL [LEDGER_ROLLBACK_REFUSED]: Startup restore from ${resolvedRemoteUrl} refused because ${reason}`
      );
      return {
        status: 'REFUSED_ROLLBACK',
        url: resolvedRemoteUrl,
        reason,
        localForecastsCount: existingForecastsCount,
        snapshotForecastsCount: validated.counts.forecasts,
        localSettlementsCount: existingSettlementsCount,
        snapshotSettlementsCount: validated.counts.settlements,
      };
    }

    if (validated.experiments.length === 0) {
      logger.warn(
        `[EventEdge Startup Restore WARNING] Durable export at ${resolvedRemoteUrl} contains 0 experiments; skipping restore and continuing startup.`
      );
      return { status: 'SKIPPED_REMOTE_EMPTY', url: resolvedRemoteUrl };
    }

    // If local already has experiment(s) with 0 forecasts AND remote ALSO has 0 forecasts
    // (and no extra settlements) and forceOverwrite is not set, keep local ledger intact
    // while preserving the loud empty-forecasts warning logged above.
    if (
      existingExperimentsCount > 0 &&
      existingForecastsCount === 0 &&
      validated.counts.forecasts === 0 &&
      validated.counts.settlements <= existingSettlementsCount &&
      !forceOverwrite
    ) {
      logger.warn(
        `[EventEdge Startup Restore WARNING] Durable export at ${resolvedRemoteUrl} also has 0 forecasts (local experiments=${existingExperimentsCount}, forecasts=0); keeping local ledger untouched.`
      );
      return {
        status: 'SKIPPED_LOCAL_NON_EMPTY',
        existingExperimentsCount,
        existingForecastsCount: 0,
        emptyForecastsWarning,
      };
    }

    // Load all 7 exported tables inside a single atomic transaction
    const importImpl = options.importFn ?? importEventEdgeLedger;
    const payloadForImport =
      existingExperimentsCount > 0 || forceOverwrite
        ? {
            ...(payload as Record<string, unknown>),
            confirm_overwrite: true,
            force_overwrite: forceOverwrite,
          }
        : payload;
    const imported = importImpl(db, payloadForImport, { logger: { critical: logCritical } });

    // Confirm local `experiments` table is now non-empty after restore
    const postRestoreRow = db
      .prepare(`SELECT COUNT(*) AS count FROM experiments`)
      .get() as { count: number } | undefined;
    const postRestoreCount = Number(postRestoreRow?.count ?? 0);
    if (postRestoreCount === 0) {
      throw new Error('Startup restore completed without populating the local experiments table.');
    }

    clearLedgerWipeGuardIfPopulated(postRestoreCount, 'STARTUP_RESTORE');
    const logLine = `EventEdge ledger restored from durable export: ${imported.counts.experiments} experiments, ${imported.counts.forecasts} forecasts`;
    logger.info(logLine);

    return {
      status: 'RESTORED',
      url: resolvedRemoteUrl,
      schema_version: imported.schema_version,
      counts: imported.counts,
      checksum_sha256: imported.checksum_sha256,
      logLine,
    };
  } catch (err: unknown) {
    if (err instanceof LedgerImportRollbackError) {
      return {
        status: 'REFUSED_ROLLBACK',
        url: resolvedRemoteUrl,
        reason: err.message,
        localForecastsCount: err.currentForecastsCount,
        snapshotForecastsCount: err.snapshotForecastsCount,
        localSettlementsCount: err.currentSettlementsCount,
        snapshotSettlementsCount: err.snapshotSettlementsCount,
      };
    }

    const reason = err instanceof Error ? err.message : String(err);
    logger.warn(
      `[EventEdge Startup Restore WARNING] Could not restore EventEdge ledger from durable export: ${reason}. Continuing startup without crashing.`
    );

    // Post-restore wipe guard check: if local experiments is still empty AND the durable
    // export listed one or more experiments that could not be restored, trip LEDGER_WIPE_DETECTED.
    let localExperimentsAfterFailure = 0;
    if (db) {
      try {
        const row = db
          .prepare(`SELECT COUNT(*) AS count FROM experiments`)
          .get() as { count: number } | undefined;
        localExperimentsAfterFailure = Number(row?.count ?? 0);
      } catch {
        localExperimentsAfterFailure = 0;
      }
    }

    if (localExperimentsAfterFailure === 0 && remoteExperimentIds.length > 0) {
      tripLedgerWipeGuard({
        expectedExperimentIds: remoteExperimentIds,
        durableExportUrl: resolvedRemoteUrl,
        reason,
      });
      logCritical(
        `CRITICAL [LEDGER_WIPE_DETECTED]: Local EventEdge experiments table is empty after startup restore failed (${reason}), while durable export (${resolvedRemoteUrl}) contains ${remoteExperimentIds.length} experiment(s): ${remoteExperimentIds.join(', ')}. Refusing cycle runs and new registrations until restored via POST /api/eventedge/ledger/import.`
      );
      return {
        status: 'FAILED',
        url: resolvedRemoteUrl,
        reason,
        ledgerWipeDetected: true,
        expectedExperimentIds: remoteExperimentIds,
      };
    }

    return { status: 'FAILED', url: resolvedRemoteUrl, reason };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close error on cleanup
      }
    }
  }
}
