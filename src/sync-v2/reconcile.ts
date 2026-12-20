import type { Baseline } from './model';
export type Decision = 'none' | 'adopt' | 'upload' | 'download' | 'conflict' | 'observe';
/** Content decisions only. Absence alone cannot authorize a destructive action. */
export function reconcile(input: {
  baseline?: Baseline;
  localFingerprint?: string;
  remoteContentId: string;
  remoteFingerprint?: string;
  materialize: boolean;
}): Decision {
  const { baseline, localFingerprint, remoteContentId, remoteFingerprint, materialize } = input;
  if (!localFingerprint) return materialize ? 'download' : 'none';
  if (!baseline) return remoteFingerprint === localFingerprint ? 'adopt' : 'download';
  const localChanged = localFingerprint !== baseline.localFingerprint;
  const remoteChanged = remoteContentId !== baseline.remoteContentId;
  if (!localChanged && !remoteChanged) return 'none';
  if (remoteFingerprint === localFingerprint) return 'adopt';
  if (localChanged && remoteChanged) return remoteFingerprint ? 'conflict' : 'download';
  if (localChanged) return 'upload';
  return 'download';
}
