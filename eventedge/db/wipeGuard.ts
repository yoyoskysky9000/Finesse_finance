export const LEDGER_WIPE_STATE = 'LEDGER_WIPE_DETECTED' as const;
export const LEDGER_WIPE_RESTORE_ENDPOINT = 'POST /api/eventedge/ledger/import' as const;

export interface EventEdgeLedgerWipeGuardState {
  readonly state: 'OK' | typeof LEDGER_WIPE_STATE;
  readonly detected: boolean;
  readonly expectedExperimentIds: readonly string[];
  readonly durableExportUrl: string | null;
  readonly reason: string | null;
  readonly detectedAt: string | null;
  readonly restoreEndpoint: typeof LEDGER_WIPE_RESTORE_ENDPOINT;
  readonly instruction: string | null;
}

export interface TripLedgerWipeGuardInput {
  readonly expectedExperimentIds: readonly string[];
  readonly durableExportUrl: string;
  readonly reason: string;
  readonly detectedAt?: string;
}

export interface LedgerWipeDetectedHttpBody {
  readonly error: typeof LEDGER_WIPE_STATE;
  readonly code: typeof LEDGER_WIPE_STATE;
  readonly state: typeof LEDGER_WIPE_STATE;
  readonly message: string;
  readonly operation: string;
  readonly expected_experiment_ids: readonly string[];
  readonly durable_export_url: string | null;
  readonly restore_endpoint: typeof LEDGER_WIPE_RESTORE_ENDPOINT;
  readonly instruction: string;
  readonly detected_at: string | null;
}

const RESTORE_INSTRUCTION =
  'Restore the EventEdge ledger via POST /api/eventedge/ledger/import before running cycles or registering new experiments.';

let currentGuardState: EventEdgeLedgerWipeGuardState = Object.freeze({
  state: 'OK',
  detected: false,
  expectedExperimentIds: Object.freeze([]),
  durableExportUrl: null,
  reason: null,
  detectedAt: null,
  restoreEndpoint: LEDGER_WIPE_RESTORE_ENDPOINT,
  instruction: null,
});

export class LedgerWipeDetectedError extends Error {
  public readonly statusCode = 503 as const;
  public readonly code = LEDGER_WIPE_STATE;
  public readonly state = LEDGER_WIPE_STATE;
  public readonly operation: string;
  public readonly expectedExperimentIds: readonly string[];
  public readonly durableExportUrl: string | null;
  public readonly reason: string | null;
  public readonly detectedAt: string | null;
  public readonly restoreEndpoint = LEDGER_WIPE_RESTORE_ENDPOINT;
  public readonly instruction = RESTORE_INSTRUCTION;

  constructor(operation: string, guardState: EventEdgeLedgerWipeGuardState) {
    const idSummary =
      guardState.expectedExperimentIds.length > 0
        ? guardState.expectedExperimentIds.join(', ')
        : '(unknown)';
    super(
      `LEDGER_WIPE_DETECTED: refusing "${operation}" because the local EventEdge experiments table is empty while the durable export lists experiment(s) [${idSummary}]. ${RESTORE_INSTRUCTION}`
    );
    this.name = 'LedgerWipeDetectedError';
    this.operation = operation;
    this.expectedExperimentIds = Object.freeze([...guardState.expectedExperimentIds]);
    this.durableExportUrl = guardState.durableExportUrl;
    this.reason = guardState.reason;
    this.detectedAt = guardState.detectedAt;
  }

  public toHttpBody(): LedgerWipeDetectedHttpBody {
    return {
      error: LEDGER_WIPE_STATE,
      code: LEDGER_WIPE_STATE,
      state: LEDGER_WIPE_STATE,
      message: this.message,
      operation: this.operation,
      expected_experiment_ids: [...this.expectedExperimentIds],
      durable_export_url: this.durableExportUrl,
      restore_endpoint: this.restoreEndpoint,
      instruction: this.instruction,
      detected_at: this.detectedAt,
    };
  }
}

/**
 * Safely extracts unique non-empty experiment IDs from a raw durable-export JSON payload,
 * even when snapshot checksum or schema validation failed.
 */
export function extractExperimentIdsFromExportPayload(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return [];
  }
  const experiments = (payload as Record<string, unknown>).experiments;
  if (!Array.isArray(experiments)) {
    return [];
  }

  const seen = new Set<string>();
  const ids: string[] = [];
  for (const row of experiments) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      continue;
    }
    const record = row as Record<string, unknown>;
    const rawId =
      typeof record.experiment_id === 'string'
        ? record.experiment_id
        : typeof record.experimentId === 'string'
          ? record.experimentId
          : '';
    const trimmed = rawId.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      ids.push(trimmed);
    }
  }
  return ids;
}

export function getLedgerWipeGuardState(): EventEdgeLedgerWipeGuardState {
  return currentGuardState;
}

export function isLedgerWipeDetected(): boolean {
  return currentGuardState.detected;
}

/**
 * Trips the internal LEDGER_WIPE_DETECTED guard state.
 * Called on startup when local `experiments` is empty and the durable export contains
 * one or more experiments that could not be restored.
 */
export function tripLedgerWipeGuard(
  input: TripLedgerWipeGuardInput
): EventEdgeLedgerWipeGuardState {
  const uniqueIds = Array.from(
    new Set(input.expectedExperimentIds.map((id) => id.trim()).filter((id) => id.length > 0))
  );
  if (uniqueIds.length === 0) {
    return currentGuardState;
  }

  currentGuardState = Object.freeze({
    state: LEDGER_WIPE_STATE,
    detected: true,
    expectedExperimentIds: Object.freeze(uniqueIds),
    durableExportUrl: input.durableExportUrl,
    reason: input.reason,
    detectedAt: input.detectedAt?.trim() || new Date().toISOString(),
    restoreEndpoint: LEDGER_WIPE_RESTORE_ENDPOINT,
    instruction: RESTORE_INSTRUCTION,
  });

  return currentGuardState;
}

/**
 * Clears LEDGER_WIPE_DETECTED ONLY when the experiments table becomes non-empty
 * via a successful import (`POST /api/eventedge/ledger/import`) or startup restore.
 */
export function clearLedgerWipeGuardIfPopulated(
  experimentsCount: number,
  _source: 'IMPORT' | 'STARTUP_RESTORE'
): boolean {
  if (!Number.isInteger(experimentsCount) || experimentsCount <= 0) {
    return false;
  }
  const wasDetected = currentGuardState.detected;
  currentGuardState = Object.freeze({
    state: 'OK',
    detected: false,
    expectedExperimentIds: Object.freeze([]),
    durableExportUrl: null,
    reason: null,
    detectedAt: null,
    restoreEndpoint: LEDGER_WIPE_RESTORE_ENDPOINT,
    instruction: null,
  });
  return wasDetected;
}

/**
 * Refuses protected mutating operations (cycle runs, experiment registrations)
 * whenever LEDGER_WIPE_DETECTED is active.
 */
export function assertLedgerNotWiped(operation: string): void {
  if (currentGuardState.detected) {
    throw new LedgerWipeDetectedError(operation, currentGuardState);
  }
}

/**
 * Test-only helper to reset in-memory guard state between isolated test cases.
 */
export function resetLedgerWipeGuardForTests(): void {
  currentGuardState = Object.freeze({
    state: 'OK',
    detected: false,
    expectedExperimentIds: Object.freeze([]),
    durableExportUrl: null,
    reason: null,
    detectedAt: null,
    restoreEndpoint: LEDGER_WIPE_RESTORE_ENDPOINT,
    instruction: null,
  });
}
