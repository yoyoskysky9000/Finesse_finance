import { pathToFileURL } from 'node:url';
import { assertNonLiveMode } from '../config/index';
import { exportEventEdgeLedgerFromPath } from '../db/export';
import { initializeEventEdgeLedger } from '../db/migrations';
import {
  getExperimentStatusHistory,
  transitionExperimentStatus,
} from '../experiments/registry';
import {
  THIRD_EXPERIMENT_ID,
  THIRD_EXPERIMENT_RUN_MODE,
  createThirdExperimentConfig,
  registerThirdExperiment,
} from './registerThirdExperiment';

const THIRD_EXPERIMENT_START_REASON =
  'Re-register and start EE-V1-BASERATE-03 in OBSERVE mode with identical frozen hypothesis and targeted-series config as EE-V1-BASERATE-02 following ephemeral disk wipe.';

export async function registerAndStartThirdExperiment(): Promise<void> {
  assertNonLiveMode(THIRD_EXPERIMENT_RUN_MODE, 'startThirdExperiment');
  const config = createThirdExperimentConfig({
    mode: THIRD_EXPERIMENT_RUN_MODE,
    env: process.env,
  });

  const { db, migrationResult } = initializeEventEdgeLedger(config.ledgerDbPath);
  try {
    const registered = registerThirdExperiment(db, { config });

    let current = registered;
    if (registered.status === 'REGISTERED') {
      const transitioned = transitionExperimentStatus(db, {
        experimentId: THIRD_EXPERIMENT_ID,
        toStatus: 'RUNNING',
        reason: THIRD_EXPERIMENT_START_REASON,
        changedAt: new Date().toISOString(),
      });
      current = transitioned.experiment;
    }

    const history = getExperimentStatusHistory(db, THIRD_EXPERIMENT_ID);
    const exported = exportEventEdgeLedgerFromPath(config.ledgerDbPath);

    console.log(
      JSON.stringify(
        {
          schema_version: migrationResult.currentVersion,
          mode: config.mode,
          live_enabled: config.liveEnabled,
          experiment: {
            experiment_id: current.experimentId,
            status: current.status,
            model_version: current.modelVersion,
            config_hash: current.configHash,
            supersedes: current.supersedes,
            registered_at: current.registeredAt,
          },
          status_history: history.map((h) => ({
            from_status: h.fromStatus,
            to_status: h.toStatus,
            changed_at: h.changedAt,
            reason: h.reason,
          })),
          export_summary: {
            schema_version: exported.schema_version,
            counts: exported.counts,
            checksum_sha256: exported.checksum_sha256,
            experiments_in_export: exported.experiments.map((e) => ({
              experiment_id: e.experiment_id,
              status: e.status,
              model_version: e.model_version,
              config_hash: e.config_hash,
              notes: e.notes,
            })),
          },
        },
        null,
        2
      )
    );
  } finally {
    db.close();
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  registerAndStartThirdExperiment().catch((err) => {
    console.error('Failed to register and start EE-V1-BASERATE-03:', err);
    process.exit(1);
  });
}
