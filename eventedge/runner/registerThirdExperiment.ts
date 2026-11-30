import type { DatabaseSync } from 'node:sqlite';
import {
  EventEdgeLiveModeDisabledError,
  assertNonLiveMode,
  computeEventEdgeConfigHash,
  type EventEdgeAllowedMode,
  type EventEdgeConfig,
} from '../config/index';
import {
  getExperiment,
  registerExperiment,
  type ExperimentRecord,
  type ExperimentStatus,
} from '../experiments/registry';
import { FIRST_EXPERIMENT_DEFAULT_PAPER_BANKROLL_USD } from './registerFirstExperiment';
import {
  SECOND_EXPERIMENT,
  SECOND_EXPERIMENT_DISCOVERY_OVERRIDES,
  SECOND_EXPERIMENT_ID,
  createSecondExperimentConfig,
} from './registerSecondExperiment';

export const THIRD_EXPERIMENT_ID = 'EE-V1-BASERATE-03' as const;
export const THIRD_EXPERIMENT_RUN_MODE = 'OBSERVE' as const;

export interface ThirdPreRegisteredExperimentSpec {
  readonly experimentId: typeof THIRD_EXPERIMENT_ID;
  readonly experiment_id: typeof THIRD_EXPERIMENT_ID;
  readonly runMode: typeof THIRD_EXPERIMENT_RUN_MODE;
  readonly title: string;
  readonly hypothesis: string;
  readonly sampleDefinition: string;
  readonly sample_definition: string;
  readonly killCriteria: string;
  readonly kill_criteria: string;
  readonly supersedes: typeof SECOND_EXPERIMENT_ID;
  readonly voidReason: string;
  readonly void_reason: string;
  readonly initialStatus: Extract<ExperimentStatus, 'REGISTERED'>;
  readonly defaultPaperBankrollUsd: number;
  readonly discoveryConfig: typeof SECOND_EXPERIMENT_DISCOVERY_OVERRIDES;
  readonly notes: string;
}

const THIRD_EXPERIMENT_TITLE = SECOND_EXPERIMENT.title;

const THIRD_EXPERIMENT_SAMPLE_DEFINITION =
  'All markets in the targeted families — series resolved from the prefixes KXEARNINGSMENTION and KXFEDMENTION, plus the series KXFEDDECISION — that reach APPROVED and settle during the window, with the horizon applied to the event date. The frozen sample closes at the first of: 100 settled forecasted markets, or 90 days from registration. The denominator includes discovered, audit-rejected, and abstained markets in the targeted families.';

const THIRD_EXPERIMENT_VOID_REASON =
  'Re-registration of EE-V1-BASERATE-02 with the identical frozen hypothesis, targeted-series discovery config, and OBSERVE run mode after EE-V1-BASERATE-02 ledger data was lost when ephemeral container storage was wiped.';

const THIRD_EXPERIMENT_NOTES =
  'run_mode=OBSERVE (forecasts only, no shadow fills; LIVE hard-disabled). Identical frozen hypothesis and targeted-series configuration re-registered from EE-V1-BASERATE-02 following ephemeral storage wipe. Window: 90 days from registration (verdict gate: first of 100 settled forecasts or 90 days). Known issue carried from -02 (deliberately not fixed / no retuning): quant estimator stamped constant 0.8521964439290727 on every KXFEDDECISION-26DEC bucket.';

/**
 * Pre-registered frozen specification for `EE-V1-BASERATE-03`, an exact re-registration
 * of `EE-V1-BASERATE-02` (identical hypothesis, kill criteria, model, targeted discovery,
 * and OBSERVE run mode) following ephemeral disk wipe.
 */
export const THIRD_EXPERIMENT: ThirdPreRegisteredExperimentSpec = Object.freeze({
  experimentId: THIRD_EXPERIMENT_ID,
  experiment_id: THIRD_EXPERIMENT_ID,
  runMode: THIRD_EXPERIMENT_RUN_MODE,
  title: THIRD_EXPERIMENT_TITLE,
  hypothesis: SECOND_EXPERIMENT.hypothesis,
  sampleDefinition: THIRD_EXPERIMENT_SAMPLE_DEFINITION,
  sample_definition: THIRD_EXPERIMENT_SAMPLE_DEFINITION,
  killCriteria: SECOND_EXPERIMENT.killCriteria,
  kill_criteria: SECOND_EXPERIMENT.killCriteria,
  supersedes: SECOND_EXPERIMENT_ID,
  voidReason: THIRD_EXPERIMENT_VOID_REASON,
  void_reason: THIRD_EXPERIMENT_VOID_REASON,
  initialStatus: 'REGISTERED' as const,
  defaultPaperBankrollUsd: FIRST_EXPERIMENT_DEFAULT_PAPER_BANKROLL_USD,
  discoveryConfig: SECOND_EXPERIMENT_DISCOVERY_OVERRIDES,
  notes: THIRD_EXPERIMENT_NOTES,
});

export interface CreateThirdExperimentConfigOptions {
  /** Non-LIVE mode for the frozen config (defaults to `'OBSERVE'`, identical to how -02 ran). */
  readonly mode?: EventEdgeAllowedMode | string;
  /** Optional environment map passed to `createSecondExperimentConfig`. */
  readonly env?: Record<string, string | undefined>;
  /** Optional ledger DB path override. */
  readonly ledgerDbPath?: string;
}

/**
 * Constructs the canonical frozen EventEdgeConfig for `EE-V1-BASERATE-03` — byte-for-byte
 * identical to `EE-V1-BASERATE-02` in `OBSERVE` mode (`targetedOnly: true`,
 * `targetSeriesPrefixes: ['KXEARNINGSMENTION', 'KXFEDMENTION']`,
 * `targetSeriesTickers: ['KXFEDDECISION']`, `liveEnabled: false`).
 */
export function createThirdExperimentConfig(
  options: CreateThirdExperimentConfigOptions = {}
): EventEdgeConfig {
  const mode = options.mode ?? THIRD_EXPERIMENT_RUN_MODE;
  assertNonLiveMode(mode, 'createThirdExperimentConfig');
  return createSecondExperimentConfig({
    mode,
    env: options.env,
    ledgerDbPath: options.ledgerDbPath,
  });
}

export interface RegisterThirdExperimentOptions {
  /** Optional validated EventEdgeConfig (defaults to `createThirdExperimentConfig()` in OBSERVE mode). */
  readonly config?: EventEdgeConfig;
  /** Optional environment map passed to `createThirdExperimentConfig` when `config` is omitted. */
  readonly env?: Record<string, string | undefined>;
  /** Optional ISO-8601 registration timestamp (defaults to current UTC time). */
  readonly registeredAt?: string;
}

/**
 * Writes `THIRD_EXPERIMENT` (`EE-V1-BASERATE-03`) into the EE-03 experiment registry
 * exactly once in `REGISTERED` state.
 *
 * - Strictly idempotent: if `EE-V1-BASERATE-03` already exists in the registry, returns the
 *   existing immutable `ExperimentRecord` unchanged without modifying or duplicating rows.
 * - Uses the identical frozen hypothesis, targeted-series discovery, OBSERVE mode, and config
 *   hash derivation as `EE-V1-BASERATE-02` (no retuning, no estimator or discovery changes).
 * - Enforces `LIVE` mode hard-disable via EE-00 `assertNonLiveMode`.
 */
export function registerThirdExperiment(
  db: DatabaseSync,
  options: RegisterThirdExperimentOptions = {}
): ExperimentRecord {
  const existing = getExperiment(db, THIRD_EXPERIMENT.experimentId);
  if (existing) {
    return existing;
  }

  // Known issue carried from -02, deliberately NOT fixed here (no retuning): the quant estimator stamped a constant 0.8521964439290727 on every KXFEDDECISION-26DEC bucket. Recorded so -03 results can be interpreted with that caveat.
  const config = options.config ?? createThirdExperimentConfig({ env: options.env });

  assertNonLiveMode(config.mode, 'registerThirdExperiment');
  if (config.liveEnabled !== false) {
    throw new EventEdgeLiveModeDisabledError('registerThirdExperiment#liveEnabled');
  }

  const modelVersion = config.forecasting.ensembleVersion;
  const configHash = computeEventEdgeConfigHash(config);

  return registerExperiment(db, {
    experimentId: THIRD_EXPERIMENT.experimentId,
    title: THIRD_EXPERIMENT.title,
    hypothesis: THIRD_EXPERIMENT.hypothesis,
    killCriteria: THIRD_EXPERIMENT.killCriteria,
    sampleDefinition: THIRD_EXPERIMENT.sampleDefinition,
    modelVersion,
    configHash,
    notes: THIRD_EXPERIMENT.notes,
    supersedes: THIRD_EXPERIMENT.supersedes,
    voidReason: THIRD_EXPERIMENT.voidReason,
    registeredAt: options.registeredAt,
  });
}
