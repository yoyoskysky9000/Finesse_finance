import path from 'node:path';
import { getDefaultEventEdgeLedgerDbPath } from '../config/index';
import type { EventEdgeLedgerExportCounts } from './export';
import {
  getCurrentEventEdgeSchemaVersion,
  importEventEdgeLedger,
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
  /** Optional import implementation override for deterministic testing of restore failures. */
  readonly importFn?: typeof importEventEdgeLedger;
  /** Request timeout in milliseconds (defaults to 15000ms). */
  readonly timeoutMs?: number;
  /** Optional logger (defaults to `console.log` / `console.warn` / `console.error`). */
  readonly logger?: StartupRestoreLogger;
}

export type EventEdgeStartupRestoreResult =
  | { readonly status: 'SKIPPED_UNSET' }
  | { readonly status: 'SKIPPED_LOCAL_NON_EMPTY'; readonly existingExperimentsCount: number }
  | { readonly status: 'SKIPPED_REMOTE_EMPTY'; readonly url: string }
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

const MAX_DURABLE_EXPORT_BYTES = 50 * 1024 * 1024; // 50 MB (matches POST /api/eventedge/ledger/import)
const MAX_REDIRECT_HOPS = 3;

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower === 'metadata.google.internal' ||
    lower.endsWith('.internal') ||
    lower === '0.0.0.0' ||
    lower === '::1' ||
    lower === '::' ||
    lower.startsWith('::ffff:') ||
    lower.startsWith('fc') ||
    lower.startsWith('fd') ||
    lower.startsWith('fe80:')
  ) {
    return true;
  }

  const ipv4Match = lower.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const octets = ipv4Match.slice(1).map((part) => Number(part));
    if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
      return true;
    }
    const [a, b] = octets;
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 10) return true; // 10.0.0.0/8 private
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  }

  return false;
}

function validateDurableExportUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid EVENTEDGE_DURABLE_EXPORT_URL: "${rawUrl}" is not a valid URL.`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(
      `Invalid EVENTEDGE_DURABLE_EXPORT_URL: protocol must be https: (received "${parsed.protocol}").`
    );
  }
  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error(
      `Blocked EVENTEDGE_DURABLE_EXPORT_URL host "${parsed.hostname}": loopback, private, and link-local addresses are forbidden.`
    );
  }
  return parsed;
}

async function fetchValidatedDurableExport(
  initialUrl: URL,
  fetchImpl: typeof fetch,
  signal: AbortSignal
): Promise<Response> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const response = await fetchImpl(currentUrl.toString(), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
      },
      redirect: 'manual',
      signal,
    });

    if (
      response.status === 301 ||
      response.status === 302 ||
      response.status === 303 ||
      response.status === 307 ||
      response.status === 308
    ) {
      const location = response.headers.get('location');
      if (!location) {
        return response;
      }
      if (hop === MAX_REDIRECT_HOPS) {
        throw new Error(`Exceeded maximum redirect hops (${MAX_REDIRECT_HOPS}) fetching durable export.`);
      }
      const nextUrl = new URL(location, currentUrl);
      currentUrl = validateDurableExportUrl(nextUrl.toString());
      continue;
    }

    return response;
  }

  throw new Error('Failed to resolve durable export URL.');
}

/**
 * Restores the local EventEdge SQLite ledger on server startup from `EVENTEDGE_DURABLE_EXPORT_URL`
 * when the local `experiments` table is empty (e.g. after an ephemeral container restart).
 *
 * Behavior:
 *  - If `EVENTEDGE_DURABLE_EXPORT_URL` is unset/blank: skips completely (unchanged behavior).
 *  - Runs EventEdge migrations first, then checks local `experiments` row count.
 *  - If local `experiments` is non-empty: does nothing (local ledger wins).
 *  - If local `experiments` is empty: fetches JSON, validates checksum/schema_version/counts
 *    using the exact same validator as `POST /api/eventedge/ledger/import`, and if valid with
 *    >= 1 experiment, loads all four tables atomically in a single transaction.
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

  const resolvedPath = path.resolve(
    options.ledgerDbPath ?? env.EVENTEDGE_LEDGER_DB ?? getDefaultEventEdgeLedgerDbPath()
  );

  let db: ReturnType<typeof initializeEventEdgeLedger>['db'] | null = null;
  let remoteExperimentIds: string[] = [];
  let resolvedRemoteUrl = rawUrl;
  const logCritical = logger.critical ?? DEFAULT_LOGGER.critical;

  try {
    const initialized = initializeEventEdgeLedger(resolvedPath);
    db = initialized.db;

    const countRow = db
      .prepare(`SELECT COUNT(*) AS count FROM experiments`)
      .get() as { count: number } | undefined;
    const existingExperimentsCount = Number(countRow?.count ?? 0);

    if (existingExperimentsCount > 0) {
      return {
        status: 'SKIPPED_LOCAL_NON_EMPTY',
        existingExperimentsCount,
      };
    }

    const validatedUrl = validateDurableExportUrl(rawUrl);
    resolvedRemoteUrl = validatedUrl.toString();
    const fetchImpl = options.fetchFn ?? fetch;
    const timeoutMs = options.timeoutMs ?? 15_000;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetchValidatedDurableExport(validatedUrl, fetchImpl, controller.signal);
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const reason = `HTTP ${response.status} ${response.statusText || ''}`.trim();
      logger.warn(
        `[EventEdge Startup Restore WARNING] Failed to fetch durable export from ${resolvedRemoteUrl}: ${reason}. Continuing startup with empty local ledger.`
      );
      return { status: 'FAILED', url: resolvedRemoteUrl, reason };
    }

    const contentLengthHeader = response.headers.get('content-length');
    if (contentLengthHeader) {
      const declaredBytes = Number(contentLengthHeader);
      if (Number.isFinite(declaredBytes) && declaredBytes > MAX_DURABLE_EXPORT_BYTES) {
        const reason = `Response size (${declaredBytes} bytes) exceeds maximum allowed (${MAX_DURABLE_EXPORT_BYTES} bytes)`;
        logger.warn(
          `[EventEdge Startup Restore WARNING] Rejected durable export from ${resolvedRemoteUrl}: ${reason}. Continuing startup with empty local ledger.`
        );
        return { status: 'FAILED', url: resolvedRemoteUrl, reason };
      }
    }

    let payload: unknown;
    try {
      const rawText = await response.text();
      if (Buffer.byteLength(rawText, 'utf8') > MAX_DURABLE_EXPORT_BYTES) {
        const reason = `Response body exceeds maximum allowed (${MAX_DURABLE_EXPORT_BYTES} bytes)`;
        logger.warn(
          `[EventEdge Startup Restore WARNING] Rejected durable export from ${resolvedRemoteUrl}: ${reason}. Continuing startup with empty local ledger.`
        );
        return { status: 'FAILED', url: resolvedRemoteUrl, reason };
      }
      payload = JSON.parse(rawText);
    } catch (parseErr) {
      const reason = `Invalid JSON response: ${
        parseErr instanceof Error ? parseErr.message : String(parseErr)
      }`;
      logger.warn(
        `[EventEdge Startup Restore WARNING] Failed to parse durable export from ${resolvedRemoteUrl}: ${reason}. Continuing startup with empty local ledger.`
      );
      return { status: 'FAILED', url: resolvedRemoteUrl, reason };
    }

    // Record any experiment IDs present in the durable export BEFORE validation/import
    // so that if validation or DB restore fails while local `experiments` remains empty,
    // the startup guard can loudly trip LEDGER_WIPE_DETECTED naming those exact IDs.
    remoteExperimentIds = extractExperimentIdsFromExportPayload(payload);

    // Validate snapshot with the exact same rules as POST /api/eventedge/ledger/import
    const validated = validateEventEdgeLedgerImportPayload(
      payload,
      getCurrentEventEdgeSchemaVersion()
    );

    if (validated.experiments.length === 0) {
      logger.warn(
        `[EventEdge Startup Restore WARNING] Durable export at ${resolvedRemoteUrl} contains 0 experiments; skipping restore and continuing startup.`
      );
      return { status: 'SKIPPED_REMOTE_EMPTY', url: resolvedRemoteUrl };
    }

    // Load into all four tables inside a single atomic transaction
    const importImpl = options.importFn ?? importEventEdgeLedger;
    const imported = importImpl(db, payload);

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
