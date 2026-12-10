import type { DatabaseSync } from 'node:sqlite';
import {
  EventEdgeLiveModeDisabledError,
  assertNonLiveMode,
  computeEventEdgeConfigHash,
  createEventEdgeConfig,
  type EventEdgeAllowedMode,
  type EventEdgeConfig,
} from '../config/index';
import {
  getExperiment,
  registerExperiment,
  type ExperimentRecord,
  type ExperimentStatus,
} from '../experiments/registry';
import { EE04_FROZEN_SPEC } from '../forecasting/ee04Estimators';
import { FIRST_EXPERIMENT_DEFAULT_PAPER_BANKROLL_USD } from './registerFirstExperiment';
import { SECOND_EXPERIMENT_DISCOVERY_OVERRIDES } from './registerSecondExperiment';

export const FOURTH_EXPERIMENT_ID = EE04_FROZEN_SPEC.experimentId;
export const FOURTH_EXPERIMENT_RUN_MODE = EE04_FROZEN_SPEC.runMode;

export interface FourthPreRegisteredExperimentSpec {
  readonly experimentId: typeof FOURTH_EXPERIMENT_ID;
  readonly experiment_id: typeof FOURTH_EXPERIMENT_ID;
  readonly runMode: typeof FOURTH_EXPERIMENT_RUN_MODE;
  readonly title: string;
  readonly hypothesis: string;
  readonly sampleDefinition: string;
  readonly sample_definition: string;
  readonly killCriteria: string;
  readonly kill_criteria: string;
  readonly initialStatus: Extract<ExperimentStatus, 'REGISTERED'>;
  readonly defaultPaperBankrollUsd: number;
  readonly discoveryConfig: typeof SECOND_EXPERIMENT_DISCOVERY_OVERRIDES;
  readonly frozenSpec: typeof EE04_FROZEN_SPEC;
  readonly notes: string;
}

const FOURTH_EXPERIMENT_TITLE =
  'EventEdge v1 — EE-04 point-in-time base-rate + fixed-logistic quant strict 50/50 ensemble vs Kalshi two-sided midpoint';

const FOURTH_EXPERIMENT_HYPOTHESIS =
  "A 50/50 ensemble of a base-rate stage and a quant stage beats the Kalshi market's own implied probability on Brier score over settled forecasted markets.";

const FOURTH_EXPERIMENT_SAMPLE_DEFINITION =
  'All markets in the targeted families — series resolved from prefixes KXEARNINGSMENTION and KXFEDMENTION, plus series KXFEDDECISION — that reach APPROVED, receive a strict two-stage 50/50 p_ensemble FORECAST (no single-stage passthrough), carry a valid two-sided YES bid/ask midpoint in the frozen snapshot, and settle binary YES/NO during the window. Markets without a two-sided quote in the frozen snapshot are excluded from the gate sample and reported separately (not counted as abstentions). Minimum settled sample: 100 settled forecasted markets (or 90 days from registration).';

const FOURTH_EXPERIMENT_KILL_CRITERIA =
  'Cluster bootstrap over events (event_id, 10,000 resamples, 95% percentile CI) on paired Brier difference (ensemble - market two-sided midpoint): PASS requires paired Brier diff < 0 and 95% CI upper bound < 0 on at least 100 settled scored markets. Kill condition: anti-degeneracy quant circuit breaker tripping in 2 separate cycles, or 95% CI upper bound >= 0 at sample completion.';

const FOURTH_EXPERIMENT_NOTES =
  'run_mode=OBSERVE (forecasts only, no shadow fills; LIVE hard-disabled). Point-in-time historical_family_outcomes (append-only, own-event excluded, close_time < forecast_timestamp); p_base Laplace (n>=8 family+term, else n>=20 family, else ABSTAINED MISSING_REFERENCE_CLASS); p_quant fixed logistic over 5 price-blind features (intercept=-0.2, z1:+1.6, z2:+0.9, z3:-0.6, z4:+0.35/10d capped 60d, z5:+0.25, output capped [0.08, 0.92]) with >=3 identical-output per-event degeneracy breaker cascading via supersession; strict 50/50 p_ensemble with zero passthrough branch and write-time persistence invariant; one-attempt rule; single-flight cycle lock.';

/**
 * Pre-registered frozen specification for `EE-V1-BASERATE-04` ("EE-04").
 * Registerable through the existing EE-03 experiment registry flow.
 */
export const FOURTH_EXPERIMENT: FourthPreRegisteredExperimentSpec = Object.freeze({
  experimentId: FOURTH_EXPERIMENT_ID,
  experiment_id: FOURTH_EXPERIMENT_ID,
  runMode: FOURTH_EXPERIMENT_RUN_MODE,
  title: FOURTH_EXPERIMENT_TITLE,
  hypothesis: FOURTH_EXPERIMENT_HYPOTHESIS,
  sampleDefinition: FOURTH_EXPERIMENT_SAMPLE_DEFINITION,
  sample_definition: FOURTH_EXPERIMENT_SAMPLE_DEFINITION,
  killCriteria: FOURTH_EXPERIMENT_KILL_CRITERIA,
  kill_criteria: FOURTH_EXPERIMENT_KILL_CRITERIA,
  initialStatus: 'REGISTERED' as const,
  defaultPaperBankrollUsd: FIRST_EXPERIMENT_DEFAULT_PAPER_BANKROLL_USD,
  discoveryConfig: SECOND_EXPERIMENT_DISCOVERY_OVERRIDES,
  frozenSpec: EE04_FROZEN_SPEC,
  notes: FOURTH_EXPERIMENT_NOTES,
});

export interface CreateFourthExperimentConfigOptions {
  /** Non-LIVE mode for the frozen config (defaults to `'OBSERVE'`). */
  readonly mode?: EventEdgeAllowedMode | string;
  /** Optional environment map passed to `createEventEdgeConfig`. */
  readonly env?: Record<string, string | undefined>;
  /** Optional ledger DB path override. */
  readonly ledgerDbPath?: string;
}

/**
 * Constructs the canonical frozen `EventEdgeConfig` for `EE-V1-BASERATE-04`
 * (`mode: 'OBSERVE'`, `liveEnabled: false`, targeted-series discovery, strict 50/50
 * EE-04 forecasting versions & weights).
 */
export function createFourthExperimentConfig(
  options: CreateFourthExperimentConfigOptions = {}
): EventEdgeConfig {
  const mode = options.mode ?? FOURTH_EXPERIMENT_RUN_MODE;
  assertNonLiveMode(mode, 'createFourthExperimentConfig');
  return createEventEdgeConfig(
    {
      mode,
      ledgerDbPath: options.ledgerDbPath,
      discovery: {
        targetedOnly: SECOND_EXPERIMENT_DISCOVERY_OVERRIDES.targetedOnly,
        targetSeriesPrefixes: [...SECOND_EXPERIMENT_DISCOVERY_OVERRIDES.targetSeriesPrefixes],
        targetSeriesTickers: [...SECOND_EXPERIMENT_DISCOVERY_OVERRIDES.targetSeriesTickers],
      },
      forecasting: {
        ensembleVersion: EE04_FROZEN_SPEC.ensembleVersion,
        minBaseRateSampleCount: EE04_FROZEN_SPEC.termMinSampleSize,
        ensembleWeights: {
          p_base: EE04_FROZEN_SPEC.ensembleBaseWeight,
          p_quant: EE04_FROZEN_SPEC.ensembleQuantWeight,
        },
      },
    },
    options.env ?? process.env
  );
}

export interface RegisterFourthExperimentOptions {
  /** Optional validated EventEdgeConfig (defaults to `createFourthExperimentConfig()` in OBSERVE mode). */
  readonly config?: EventEdgeConfig;
  /** Optional environment map passed to `createFourthExperimentConfig` when `config` is omitted. */
  readonly env?: Record<string, string | undefined>;
  /** Optional ISO-8601 registration timestamp (defaults to current UTC time). */
  readonly registeredAt?: string;
}

/**
 * Writes `FOURTH_EXPERIMENT` (`EE-V1-BASERATE-04`) into the EE-03 experiment registry
 * exactly once in `REGISTERED` state.
 *
 * - Strictly idempotent: if `EE-V1-BASERATE-04` already exists, returns the existing immutable
 *   `ExperimentRecord` unchanged without altering or duplicating rows.
 * - Never touches `EE-V1-BASERATE-03` or any other registered experiment.
 * - Enforces `LIVE` mode hard-disable via EE-00 `assertNonLiveMode`.
 */
export function registerFourthExperiment(
  db: DatabaseSync,
  options: RegisterFourthExperimentOptions = {}
): ExperimentRecord {
  const existing = getExperiment(db, FOURTH_EXPERIMENT.experimentId);
  if (existing) {
    return existing;
  }

  const config = options.config ?? createFourthExperimentConfig({ env: options.env });

  assertNonLiveMode(config.mode, 'registerFourthExperiment');
  if (config.liveEnabled !== false) {
    throw new EventEdgeLiveModeDisabledError('registerFourthExperiment#liveEnabled');
  }

  const modelVersion = config.forecasting.ensembleVersion;
  const configHash = computeEventEdgeConfigHash(config);

  return registerExperiment(db, {
    experimentId: FOURTH_EXPERIMENT.experimentId,
    title: FOURTH_EXPERIMENT.title,
    hypothesis: FOURTH_EXPERIMENT.hypothesis,
    killCriteria: FOURTH_EXPERIMENT.killCriteria,
    sampleDefinition: FOURTH_EXPERIMENT.sampleDefinition,
    modelVersion,
    configHash,
    notes: FOURTH_EXPERIMENT.notes,
    registeredAt: options.registeredAt,
  });
}
