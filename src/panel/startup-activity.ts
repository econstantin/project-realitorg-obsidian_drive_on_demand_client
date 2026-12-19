import type { CancelToken } from '../util/cancel-token';
import { t } from '../i18n';
import type { JobHandle, JobStep } from './activity';
import type { DiscoveryObserver } from './folder-root-sync';
import type { ScanProgress } from './incremental-root-scan';

const RECOVERY_PHASES = [
  'prepareCheckpoint', 'checkMetadata', 'applyChanges', 'scanFolders', 'catchUp', 'checkLocal',
] as const;

const recoveryPhase: Partial<Record<ScanProgress['stage'], number>> = {
  reconcileTracked: 1,
  applyChanges: 2,
  verifyRemovals: 2,
  inventory: 3,
  saveCursor: 4,
  localSweep: 5,
};

/** One startup entry owns the nested folder scan. Counts are local to the
 * current phase because discovery can find additional folders and files. */
export function startupActivity(job: JobHandle, cancel?: CancelToken, completed: readonly string[] = []) {
  let recovery: string | undefined;
  let phases: readonly string[] = RECOVERY_PHASES;
  let phase = 0;
  let scanReason: string | undefined;
  let inventoryPlan = false;
  let lastStage: ScanProgress['stage'] | undefined;
  let lastItem: string | undefined;

  const step = (text: string, progress: JobStep = {}) => {
    const plan = recovery || inventoryPlan ? {
      phase: t('activity.recoveryPhase', {
        current: phase + 1, total: phases.length, name: t(`activity.recoveryPhase.${phases[phase]}`),
      }),
      remaining: phases.slice(phase + 1).map(name => t(`activity.recoveryPhase.${name}`)),
      steps: [...completed, ...phases.map(name => t(`activity.recoveryPhase.${name}`))],
      current: completed.length + phase,
    } : {
      phase: text, remaining: [t('activity.recoveryPhase.checkLocal')],
      steps: [...completed, t('activity.checkDrive'), t('activity.recoveryPhase.checkLocal')],
      current: completed.length + (lastStage === 'localSweep' ? 1 : 0),
    };
    if (!recovery && !inventoryPlan && lastStage === 'localSweep') plan.remaining = [];
    job.step(text, { ...progress, context: recovery, plan });
  };

  const report = (progress: ScanProgress): void => {
    if (progress.stage === 'request') {
      job.request(progress.request);
      return;
    }
    const item = 'current' in progress ? progress.current : undefined;
    if (progress.stage !== lastStage || item !== lastItem) job.request();
    lastStage = progress.stage;
    lastItem = item;

    if (progress.stage === 'newCursor') {
      recovery = t(`activity.cursorRecovery.${progress.reason}`);
      phases = RECOVERY_PHASES;
      phase = 0;
    }
    if (progress.stage === 'inventory') {
      if (progress.reason) scanReason = t(`activity.discoveryReason.${progress.reason}`);
      if (!recovery && progress.full) {
        inventoryPlan = true;
        phases = ['scanFolders', 'saveCheckpoint', 'checkLocal'];
        phase = 0;
      }
    }
    // Catch-up may itself need a targeted scan or another reconciliation.
    // Keep it within the catch-up phase instead of going back to the first scan.
    const name = RECOVERY_PHASES[recoveryPhase[progress.stage] ?? 0];
    const index = phases.indexOf(progress.stage === 'saveCursor' && !recovery ? 'saveCheckpoint' : name);
    phase = Math.max(phase, index);
    if (progress.stage === 'localSweep') {
      step(progress.current || progress.done > 0 ? t('activity.localFilesChecked', { count: progress.done })
        : t('activity.driveCheck.localSweep'), { current: progress.current });
    } else if ('done' in progress) {
      step(t(`activity.driveCheck.${progress.stage}`), {
        ...progress,
        details: 'available' in progress ? t('activity.metadataResults', {
          available: progress.available, unavailable: progress.unavailable, deferred: progress.deferred,
        }) : undefined,
      });
    } else if (progress.stage === 'inventory') {
      step(t('activity.driveCheck.inventory'));
    } else {
      const { stage, ...params } = progress;
      step(t(`activity.driveCheck.${stage}`, params));
    }
  };

  const discovery: DiscoveryObserver = {
    onStart: (sharedCancel, reason) => {
      scanReason = t(`activity.discoveryReason.${reason}`);
      job.setCancel(() => (cancel ?? sharedCancel).cancel());
    },
    onProgress: progress => {
      // Clear finished verification requests when returning to folder discovery.
      if (lastStage !== 'inventory') job.request();
      lastStage = 'inventory';
      lastItem = undefined;
      step([t('activity.driveCheck.inventory'), scanReason].filter(Boolean).join(' · '), {
        current: progress.current,
        progressText: t('activity.recoveryScanCounts', {
          done: progress.foldersListed, found: progress.foldersFound, files: progress.filesProcessed, filesFound: progress.filesFound,
        }),
      });
    },
    onFinish: () => job.setCancel(cancel ? () => cancel.cancel() : undefined),
  };

  return { report, discovery };
}
