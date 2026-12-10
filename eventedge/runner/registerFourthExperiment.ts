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
  readonly modelVersion: typeof EE04_FROZEN_SPEC.ensembleVersion;
  readonly model_version: typeof EE04_FROZEN_SPEC.ensembleVersion;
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
  'Brier verdict rule: cluster bootstrap over events (event_id, 10,000 resamples, 95% percentile CI) on paired Brier difference (ensemble - market two-sided midpoint); PASS requires paired Brier diff < 0 and 95% CI upper bound < 0 on at least 100 settled scored markets, while 95% CI upper bound >= 0 or INSUFFICIENT_DATA at sample/window completion (100 settled scored markets or 90 days) closes KILLED. ' +
  'Hard kill conditions (immediate KILLED): ' +
  '(1) Passthrough / invariant kill: any numeric p_ensemble row persisted with singleStageFallback=true or without both referenced p_base and p_quant rows currently FORECAST with non-null probabilities (write-time persistence invariant breach); ' +
  '(2) Rollback / wipe kill: any detected ledger wipe or destructive rollback (LEDGER_WIPE_DETECTED / snapshot regression reducing persisted ledger counts); ' +
  '(3) Abstention-ceiling kill: sustained abstention rate exceeding the design abstention ceiling preventing valid sample accrual; ' +
  '(4) Two-cycle degeneracy kill: anti-degeneracy quant circuit breaker (DEGENERATE_CONSTANT: >=3 markets in one event with identical p_quant and identical linear predictors from differing feature vectors) tripping in 2 separate cycles.';

const FOURTH_EXPERIMENT_NOTES =
  'run_mode=OBSERVE (forecasts only, no shadow fills; LIVE hard-disabled); model_version=ee-ensemble-v1.1.0. Point-in-time historical_family_outcomes (append-only, own-event excluded, close_time < forecast_timestamp); p_base Laplace (k+1)/(n+2) (n>=8 family+term, else n>=20 family, else ABSTAINED MISSING_REFERENCE_CLASS); p_quant fixed logistic over 5 price-blind features (design §11 / §5.2: β0=-1.00, β(z1)=+1.60 with n>=4 family+term minimum else MISSING_FEATURE, β(z2)=+0.80, β(z3)=-0.60 using strike percentile rank/(count-1) for strike markets else ascending lexicographic ticker percentile with 0.5 for singleton, β(z4)=+0.50 with z4=min(daysToClose,45)/45, β(z5)=+0.30 with z5=min(seriesOccurrences,10)/10; attainable range [0.168, 0.900], hard-cap guard [0.08, 0.92]) with >=3 per-event differing-feature-vector degeneracy breaker voiding via supersession as DEGENERATE_CONSTANT and cascading to p_ensemble; strict 50/50 p_ensemble (SINGLE_STAGE_NO_ENSEMBLE if one stage abstains, BOTH_STAGES_ABSTAINED if both abstain; zero passthrough branch and write-time persistence invariant); one-attempt rule; single-flight cycle lock; SETTLEMENT_STALE flag on overdue SETTLEMENT_PENDING contracts.';

/**
 * Pre-registered frozen specification for `EE-V1-BASERATE-04` ("EE-04").
 * Registerable through the existing EE-03 experiment registry flow.
 */
export const FOURTH_EXPERIMENT: FourthPreRegisteredExperimentSpec = Object.freeze({
  experimentId: FOURTH_EXPERIMENT_ID,
  experiment_id: FOURTH_EXPERIMENT_ID,
  runMode: FOURTH_EXPERIMENT_RUN_MODE,
  modelVersion: EE04_FROZEN_SPEC.ensembleVersion,
  model_version: EE04_FROZEN_SPEC.ensembleVersion,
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
