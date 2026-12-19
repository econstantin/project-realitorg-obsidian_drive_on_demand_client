import type { DriveReadProgress } from '../drive/drive-client';

/** Long operations (drive check, folder download, freeing space…), in one place: the panel
 *  band sums up the running one, the Activity window shows them all. Closing that window
 *  never stops anything. */
export type JobState = 'running' | 'done' | 'failed' | 'cancelled';

export interface JobIssue {
  path: string;
  reason: string;
}

export interface JobAction {
  label: string;
  run: () => void;
}

export interface Job {
  id: number;
  title: string;
  state: JobState;
  startedAt: number;
  stepStartedAt: number;
  stepStartedDone: number;
  updatedAt: number;
  finishedAt?: number;
  done: number;
  total: number;
  /** Item being processed, shown under the progress bar. */
  current?: string;
  /** Live discovery counts while the final total is still unknown. */
  progressText?: string;
  /** Named phase, independent of counts or other progress details. */
  step?: string;
  context?: string;
  plan?: { phase: string; remaining: readonly string[]; steps?: readonly string[]; current?: number };
  /** The operation whose serialized work this job is waiting for. */
  waitingFor?: number;
  /** Metadata totals for the current step. */
  details?: string;
  request?: DriveReadProgress;
  lastResponse?: Extract<DriveReadProgress, { phase: 'response' }>;
  /** Waiting for the connection or the app to come back; resumes on its own. */
  paused?: boolean;
  /** Outcome in one sentence, once finished. */
  summary?: string;
  issues: JobIssue[];
  /** Something left for the user to approve (e.g. put 37 files back in place). */
  action?: JobAction;
  cancel?: () => void;
}

export interface JobStep {
  done?: number;
  total?: number;
  current?: string;
  context?: string;
  details?: string;
  progressText?: string;
  plan?: Job['plan'];
}

export interface JobHandle {
  readonly id: number;
  /** Active phase progress resumes a paused job, just like count progress. */
  step(text: string, progress?: JobStep): void;
  setCancel(cancel?: () => void): void;
  waitFor(owner?: JobHandle): void;
  request(request?: DriveReadProgress): void;
  progress(done: number, total: number, current?: string, progressText?: string): void;
  pause(): void;
  issue(path: string, reason: string): void;
  finish(summary: string, action?: JobAction): void;
  fail(reason: string): void;
  cancelled(): void;
}

const KEEP_FINISHED = 6;

export class ActivityStore {
  private list: Job[] = [];
  private nextId = 1;
  private subs = new Map<() => void, boolean>();

  jobs(): Job[] {
    return this.list;
  }

  running(): Job | undefined {
    const running = this.list.filter(j => j.state === 'running');
    return running.find(j => !running.some(owner => owner.id === j.waitingFor)) ?? running[0];
  }

  /** Last finished job still waiting for the user (action to approve). */
  awaiting(): Job | undefined {
    return this.list.find((j) => j.state !== 'running' && j.action);
  }

  subscribe(cb: () => void, includeRequests = false): () => void {
    this.subs.set(cb, includeRequests);
    return () => this.subs.delete(cb);
  }

  start(title: string, cancel?: () => void): JobHandle {
    const now = performance.now();
    const job: Job = { id: this.nextId++, title, state: 'running', startedAt: now,
      stepStartedAt: now, stepStartedDone: 0, updatedAt: now, done: 0, total: 0, issues: [], cancel };
    this.list = [job, ...this.list];
    this.emit();
    const end = (patch: Partial<Job>) => {
      Object.assign(job, patch, {
        finishedAt: performance.now(), current: patch.state === 'failed' ? job.current : undefined,
        cancel: undefined, paused: false, waitingFor: undefined,
      });
      this.pruneFinished();
      this.emit();
    };
    const activeRequests = new Map<symbol | undefined, DriveReadProgress>();
    return {
      id: job.id,
      step: (text, progress) => {
        const changed = job.step !== text || job.plan?.phase !== progress?.plan?.phase
          || (progress?.done ?? 0) < job.done || (progress?.total ?? 0) !== job.total || job.paused;
        if (changed) {
          job.stepStartedAt = performance.now();
          job.stepStartedDone = progress?.done ?? 0;
          job.lastResponse = undefined;
        }
        if (changed || job.done !== (progress?.done ?? 0) || job.current !== progress?.current || job.progressText !== progress?.progressText) job.updatedAt = performance.now();
        if (changed) job.request = [...activeRequests.values()].at(-1);
        Object.assign(job, {
          step: text, done: progress?.done ?? 0, total: progress?.total ?? 0, current: progress?.current,
          context: progress?.context, details: progress?.details,
          progressText: progress?.progressText, plan: progress?.plan, paused: false, waitingFor: undefined,
        });
        this.emit();
      },
      setCancel: cancel => {
        job.cancel = cancel;
        this.emit();
      },
      waitFor: owner => {
        job.waitingFor = owner?.id;
        this.emit();
      },
      request: request => {
        if (!request && !job.request) return;
        if (!request) {
          // A phase/item update may overlap prefetched folder requests. Drop
          // completed diagnostics, but keep requests that are still in flight.
          job.request = [...activeRequests.values()].at(-1);
        } else if (request.phase === 'response' || request.phase === 'failed') {
          activeRequests.delete(request.id);
          if (request.phase === 'response') job.lastResponse = request;
          job.request = [...activeRequests.values()].at(-1) ?? request;
        } else {
          activeRequests.set(request.id, request);
          job.request = request;
        }
        this.emit(true);
      },
      progress: (done, total, current, progressText) => {
        if (done < job.done || total !== job.total || job.paused) {
          job.stepStartedAt = performance.now();
          job.stepStartedDone = done;
        }
        if (done !== job.done || current !== job.current || progressText !== job.progressText || job.paused) job.updatedAt = performance.now();
        Object.assign(job, { done, total, current, progressText, paused: false, waitingFor: undefined });
        this.emit();
      },
      pause: () => {
        job.paused = true;
        this.emit();
      },
      issue: (path, reason) => {
        job.issues.push({ path, reason });
        this.emit();
      },
      finish: (summary, action) => end({ state: 'done', summary, action }),
      fail: (reason) => end({ state: 'failed', summary: reason }),
      cancelled: () => end({ state: 'cancelled' }),
    };
  }

  /** The user acted on (or dismissed) a pending action. */
  clearAction(job: Job): void {
    job.action = undefined;
    this.pruneFinished();
    this.emit();
  }

  /** Pending approvals remain accessible until explicitly acted on or dismissed. */
  private pruneFinished(): void {
    const finished = this.list.filter(j => j.state !== 'running' && !j.action);
    const drop = new Set(finished.slice(KEEP_FINISHED));
    this.list = this.list.filter(j => !drop.has(j));
  }

  private emit(requestOnly = false): void {
    for (const [cb, includeRequests] of this.subs) {
      if (!requestOnly || includeRequests) cb();
    }
  }
}
