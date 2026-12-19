import { App, Modal, setIcon } from 'obsidian';
import { t } from '../i18n';
import type { ActivityStore, Job } from './activity';

/** Every long operation, live: progress, cancel, problems in detail, actions to approve,
 *  and the manual check for when something looks wrong. Closing it stops nothing. */
export class ActivityModal extends Modal {
  private unsubscribe?: () => void;
  private openIssues = new Set<number>();
  /** Live parts of running jobs, updated in place: a full redraw on every file would reset
   *  the scroll on a phone. */
  private live = new Map<number, { fill: HTMLElement; bar: HTMLElement; count: HTMLElement; current: HTMLElement }>();
  private elapsed = new Map<number, HTMLElement>();
  private diagnostics = new Map<number, HTMLElement>();
  private clock?: number;
  private shape = '';
  private frame = 0;

  constructor(app: App, private store: ActivityStore, private checkNow: () => void) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass('dod-activity-modal');
    this.titleEl.setText(t('activity.title'));
    this.unsubscribe = this.store.subscribe(() => this.schedule(), true);
    this.render();
    this.clock = window.setInterval(() => {
      for (const job of this.store.jobs()) {
        if (job.state !== 'running') continue;
        this.renderElapsed(job);
        if (job.request?.phase === 'waiting' || job.request?.phase === 'authorizing') this.renderDiagnostics(job);
      }
    }, 1000);
  }

  onClose(): void {
    this.unsubscribe?.();
    window.cancelAnimationFrame(this.frame);
    this.frame = 0;
    window.clearInterval(this.clock);
    this.elapsed.clear();
    this.diagnostics.clear();
    this.contentEl.empty();
  }

  private schedule(): void {
    if (this.frame) return;
    this.frame = window.requestAnimationFrame(() => {
      this.frame = 0;
      this.update();
    });
  }

  /** Same jobs, states, problems and actions: only the progress moves. */
  private update(): void {
    const jobs = this.store.jobs();
    const shape = this.shapeOf(jobs);
    if (shape !== this.shape) {
      const scroller = this.modalEl;
      const top = scroller.scrollTop;
      this.render();
      scroller.scrollTop = top;
      return;
    }
    for (const job of jobs) {
      const live = this.live.get(job.id);
      if (!live) continue;
      this.fillProgress(live, job);
      this.renderDiagnostics(job);
    }
  }

  private shapeOf(jobs: Job[]): string {
    return jobs.map((j) => `${j.id}:${j.state}:${j.issues.length}:${j.action ? 1 : 0}:${j.total > 0 ? 1 : 0}:${j.paused ? 1 : 0}:${j.cancel ? 1 : 0}`).join('|');
  }

  private fillProgress(live: { fill: HTMLElement; bar: HTMLElement; count: HTMLElement; current: HTMLElement }, job: Job): void {
    live.fill.setCssProps({ '--dod-progress': job.total > 0 ? `${Math.round((job.done / job.total) * 100)}%` : '30%' });
    live.bar.toggleClass('is-indeterminate', job.total === 0);
    const count = job.total > 0 ? t('activity.count', { done: job.done, total: job.total }) : undefined;
    const detail = job.step && count ? `${job.step} · ${count}` : job.step ?? job.progressText ?? count;
    live.count.setText([job.plan?.phase, detail, job.step && job.progressText].filter(Boolean).join('\n') || t('activity.preparing'));
    live.current.setText(job.paused || job.step ? '' : job.current?.split('/').pop() ?? '');
  }

  private render(): void {
    const el = this.contentEl;
    el.empty();
    this.live.clear();
    this.elapsed.clear();
    this.diagnostics.clear();
    const jobs = this.store.jobs();
    this.shape = this.shapeOf(jobs);
    if (jobs.length === 0) el.createDiv({ text: t('activity.empty'), cls: 'dod-activity-empty' });
    for (const job of jobs) this.renderJob(el.createDiv({ cls: `dod-job is-${job.state}` }), job);
    if (this.store.running()) el.createDiv({ text: t('activity.closeHint'), cls: 'dod-activity-hint' });

    const manual = el.createDiv({ cls: 'dod-activity-manual' });
    manual.createDiv({ text: t('settings.syncNowName'), cls: 'dod-activity-manual-title' });
    manual.createDiv({ text: t('settings.syncNowDesc'), cls: 'dod-activity-manual-desc' });
    const btn = manual.createEl('button', { text: t('settings.syncNow') });
    btn.disabled = Boolean(this.store.running());
    btn.onclick = () => this.checkNow();
  }

  private renderElapsed(job: Job): void {
    this.elapsed.get(job.id)?.setText(t('activity.elapsed', { duration: this.duration(job.startedAt, job.finishedAt) }));
  }

  private duration(start: number, end = performance.now()): string {
    const seconds = Math.max(0, Math.floor((end - start) / 1000));
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  }

  private renderDiagnostics(job: Job): void {
    const el = this.diagnostics.get(job.id);
    if (!el) return;
    const lines: string[] = [];
    if (job.state === 'running' && job.plan?.remaining.length) {
      lines.push(t('activity.recoveryRemaining', { phases: job.plan.remaining.join(' → ') }));
    } else if (job.state === 'failed' && job.plan) {
      lines.push(job.plan.phase);
    }
    if (job.context) lines.push(job.context);
    if (job.step && job.current) {
      lines.push(t(job.state === 'running' ? 'activity.currentItem' : 'activity.lastItem', { path: job.current }));
    }
    if (job.details) lines.push(job.details);
    const request = job.request;
    if (request) {
      const duration = this.duration(request.startedAt, 'finishedAt' in request ? request.finishedAt : job.finishedAt);
      lines.push(request.endpoint);
      if (request.fields) lines.push(t('activity.requestFields', { fields: request.fields }));
      if (request.phase === 'response') {
        lines.push(t('activity.requestResponse', { status: request.status, duration }));
      } else {
        const phase = request.phase === 'failed' ? request.during : request.phase;
        const active = job.state === 'running' && request.phase !== 'failed';
        lines.push(t(active ? `activity.request.${phase}` : `activity.lastRequest.${phase}`, { duration }));
      }
    }
    if (request?.phase !== 'response' && job.lastResponse) {
      const { status, startedAt, finishedAt, endpoint } = job.lastResponse;
      lines.push(t('activity.previousResponse', { status, duration: this.duration(startedAt, finishedAt), endpoint }));
    }
    el.setText(lines.join('\n'));
  }

  private renderJob(card: HTMLElement, job: Job): void {
    const head = card.createDiv({ cls: 'dod-job-head' });
    const icon = head.createSpan({ cls: 'dod-job-icon' });
    setIcon(icon, job.state === 'running' ? (job.paused ? 'pause-circle' : 'refresh-cw') : job.state === 'done' ? (job.issues.length ? 'alert-triangle' : 'check-circle-2') : job.state === 'failed' ? 'x-circle' : 'circle-slash');
    head.createSpan({ text: job.title, cls: 'dod-job-title' });
    this.elapsed.set(job.id, head.createSpan({ cls: 'dod-job-elapsed' }));
    this.renderElapsed(job);
    if (job.state === 'running' && job.cancel) {
      const cancel = head.createEl('button', { text: t('activity.cancel'), cls: 'dod-job-cancel' });
      cancel.onclick = () => job.cancel?.();
    }

    if (job.state === 'running') {
      const bar = card.createDiv({ cls: 'dod-job-bar' });
      const fill = bar.createDiv({ cls: 'dod-job-fill' });
      const meta = card.createDiv({ cls: 'dod-job-meta' });
      const live = { fill, bar, count: meta.createSpan(), current: meta.createSpan({ cls: 'dod-job-current' }) };
      this.live.set(job.id, live);
      this.fillProgress(live, job);
      if (job.paused) {
        card.addClass('is-paused');
        card.createDiv({ text: t('activity.paused'), cls: 'dod-job-paused' });
      }
    } else if (job.state === 'cancelled') {
      card.createDiv({ text: t('activity.cancelled'), cls: 'dod-job-summary' });
    } else if (job.summary) {
      card.createDiv({ text: job.summary, cls: 'dod-job-summary' });
    }

    if (job.state === 'failed') {
      const detail = job.step ? t('activity.lastStep', { step: job.step })
        : job.progressText ? t('activity.lastProgress', { progress: job.progressText }) : undefined;
      if (detail) card.createDiv({ text: detail, cls: 'dod-job-summary' });
      if (job.step && job.total > 0) {
        card.createDiv({ text: t('activity.count', { done: job.done, total: job.total }), cls: 'dod-job-summary' });
      }
    }

    if (job.state === 'running' || job.context || job.details || job.request || job.lastResponse) {
      this.diagnostics.set(job.id, card.createDiv({ cls: 'dod-job-diagnostics' }));
      this.renderDiagnostics(job);
    }

    if (job.action) {
      const action = job.action;
      const row = card.createDiv({ cls: 'dod-job-action' });
      const go = row.createEl('button', { text: action.label, cls: 'mod-cta' });
      go.onclick = () => {
        this.store.clearAction(job);
        action.run();
      };
      const later = row.createEl('button', { text: t('activity.dismiss') });
      later.onclick = () => this.store.clearAction(job);
    }

    if (job.issues.length > 0) {
      const details = card.createEl('details', { cls: 'dod-job-issues' });
      details.open = this.openIssues.has(job.id);
      details.ontoggle = () => (details.open ? this.openIssues.add(job.id) : this.openIssues.delete(job.id));
      details.createEl('summary', { text: t('activity.issues', { count: job.issues.length }) });
      const list = details.createEl('ul');
      for (const issue of job.issues.slice(0, 200)) {
        const li = list.createEl('li');
        li.createDiv({ text: issue.path, cls: 'dod-job-issue-path' });
        li.createDiv({ text: issue.reason, cls: 'dod-job-issue-reason' });
      }
    }
  }
}
