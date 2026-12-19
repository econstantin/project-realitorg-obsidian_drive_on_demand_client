import { t } from '../i18n';
import type { Job } from './activity';

/** Synchronization state shown in the panel: on mobile, Obsidian has no status
 *  bar, the panel is the only place to see it. */
export interface SyncStatusSnapshot {
  online: boolean;
  busy: boolean;
  /** The scheduler is running the first check for this session or working folder. */
  checkingDrive?: boolean;
  /** Files modified here and not yet sent. */
  pending: number;
  lastSyncAt?: number;
  /** Account access lost: a reconnection is needed. */
  authNeeded: boolean;
  /** Last synchronization failure, cleared on the next success. */
  error?: string;
  /** Only this attempt’s old Drive failure is cleared when its retry starts. */
  errorSource?: 'driveCheck';
  conflicts: number;
}

export class SyncStatusStore {
  private s: SyncStatusSnapshot = { online: true, busy: false, pending: 0, authNeeded: false, conflicts: 0 };
  private subs = new Set<() => void>();

  get(): SyncStatusSnapshot {
    return this.s;
  }

  update(patch: Partial<SyncStatusSnapshot>): void {
    this.s = { ...this.s, ...('error' in patch ? { errorSource: undefined } : {}), ...patch };
    for (const cb of this.subs) cb();
  }

  subscribe(cb: () => void): () => void {
    this.subs.add(cb);
    return () => this.subs.delete(cb);
  }
}

export type StatusTone = 'ok' | 'busy' | 'warn' | 'error';
export interface StatusLine {
  tone: StatusTone;
  text: string;
  action?: 'reconnect' | 'retry';
}

/** Keep live discovery counts on separate lines in the narrow mobile panel. */
export function runningJobStatusText(job: Pick<Job, 'title' | 'done' | 'total' | 'progressText' | 'step' | 'plan'>): string {
  if (job.plan) {
    const detail = job.total > 0 ? t('band.job', { title: job.step ?? job.title, done: job.done, total: job.total })
      : job.progressText ?? job.step ?? job.title;
    const next = job.plan.remaining[0];
    return [job.plan.phase, ...(job.progressText && job.step ? [job.step] : []), detail, ...(next ? [t('activity.recoveryNext', { name: next })] : [])].join('\n');
  }
  if (job.total > 0) return t('band.job', { title: job.step ?? job.title, done: job.done, total: job.total });
  if (job.step && job.progressText) return `${job.step}\n${job.progressText}`;
  const detail = job.step ?? job.progressText;
  if (!detail) return job.title;
  return `${job.title}${detail.includes('\n') ? '\n' : ' · '}${detail}`;
}

export function ago(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 1) return t('band.justNow');
  if (min < 60) return t('band.minutesAgo', { count: min });
  return t('band.hoursAgo', { count: Math.floor(min / 60) });
}

/** One line, most important first: what is blocking, then what is waiting, then "up to date". */
export function statusLine(s: SyncStatusSnapshot, now: number): StatusLine {
  if (s.authNeeded) return { tone: 'error', text: t('band.reconnect'), action: 'reconnect' };
  if (!s.online) {
    return { tone: 'warn', text: s.pending > 0 ? t('band.offlinePending', { count: s.pending }) : t('band.offline') };
  }
  if (s.error) return { tone: 'error', text: t('band.error', { error: s.error }), action: 'retry' };
  if (s.busy || s.checkingDrive) return { tone: 'busy', text: t('band.syncing') };
  if (s.pending > 0) return { tone: 'busy', text: t('band.pending', { count: s.pending }) };
  if (s.lastSyncAt !== undefined) return { tone: 'ok', text: t('band.upToDateAgo', { ago: ago(now - s.lastSyncAt) }) };
  return { tone: 'warn', text: t('band.waitingForSync') };
}
