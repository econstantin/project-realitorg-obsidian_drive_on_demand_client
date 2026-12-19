import { App, Modal, setIcon } from 'obsidian';
import { t } from '../i18n';
import type { ActivityStore, Job } from './activity';

interface LiveJob {
  fill: HTMLElement;
  bar: HTMLElement;
  count: HTMLElement;
  counts: HTMLElement;
  current: HTMLElement;
  steps: HTMLElement;
  stepsKey?: string;
  health: HTMLElement;
  estimate: HTMLElement;
  cancel: HTMLButtonElement;
  card: HTMLElement;
}

/** Every long operation, live: progress, cancel, problems in detail, actions to approve,
 *  and the manual check for when something looks wrong. Closing it stops nothing. */
export class ActivityModal extends Modal {
  private unsubscribe?: () => void;
  private openIssues = new Set<number>();
  private openTechnical = new Set<number>();
  /** Live parts of running jobs, updated in place: a full redraw on every file would reset
   *  the scroll on a phone. */
  private live = new Map<number, LiveJob>();
  private secondary = new Map<number, HTMLElement>();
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
        const live = this.live.get(job.id);
        if (live) this.fillProgress(live, job);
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
    this.live.clear();
    this.secondary.clear();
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
      const secondary = this.secondary.get(job.id);
      if (secondary) this.renderSecondary(secondary, job);
      const live = this.live.get(job.id);
      if (!live) continue;
      this.fillProgress(live, job);
      this.renderDiagnostics(job);
    }
  }

  private shapeOf(jobs: Job[]): string {
    return `${this.store.running()?.id}|` + jobs.map(j => `${j.id}:${j.state}:${j.issues.length}:${j.action ? 1 : 0}:${this.waitingOwner(j, jobs)?.id ?? ''}`).join('|');
  }

  private waitingOwner(job: Job, jobs = this.store.jobs()): Job | undefined {
    return job.state === 'running' ? jobs.find(owner => owner !== job && owner.id === job.waitingFor && owner.state === 'running') : undefined;
  }

  private fillProgress(live: LiveJob, job: Job): void {
    const now = performance.now();
    live.card.toggleClass('is-paused', Boolean(job.paused));
    live.cancel.hidden = !job.cancel;
    live.fill.setCssProps({ '--dod-progress': job.total > 0 ? `${Math.min(100, Math.max(0, Math.round((job.done / job.total) * 100)))}%` : '30%' });
    live.bar.toggleClass('is-indeterminate', job.total === 0);
    live.bar.setAttr('aria-label', job.step ?? job.title);
    if (job.total > 0) {
      live.bar.setAttr('aria-valuemax', String(job.total));
      live.bar.setAttr('aria-valuenow', String(Math.min(job.done, job.total)));
    } else {
      live.bar.removeAttribute('aria-valuenow');
      live.bar.removeAttribute('aria-valuemax');
    }
    const count = job.total > 0 ? t('activity.count', { done: job.done, total: job.total }) : undefined;
    const label = job.step ?? job.title;
    if (live.count.textContent !== label) live.count.setText(label);
    live.counts.setText(job.progressText ?? count ?? '');
    live.current.setText(job.current ?? '');
    live.current.title = job.current ?? '';
    this.renderSteps(live.steps, job, live);

    const request = job.request;
    const waiting = request?.phase === 'waiting' || request?.phase === 'authorizing';
    const idle = now - job.updatedAt;
    const slow = waiting ? now - request.startedAt >= 30_000 : idle >= 30_000;
    const health = job.paused ? t('activity.paused') : waiting
      ? t(slow ? 'activity.slowResponse' : `activity.request.${request.phase}`, { duration: this.duration(request.startedAt) })
      : t(idle >= 30_000 ? 'activity.noUpdate' : 'activity.updated', { duration: this.duration(job.updatedAt) });
    live.health.setText(health);
    live.health.title = health;
    live.health.toggleClass('is-warning', Boolean(job.paused || slow || job.issues.length));

    const elapsed = now - job.stepStartedAt;
    const processed = job.done - job.stepStartedDone;
    const remaining = job.total - job.done;
    const estimate = !job.paused && !slow && job.total > 0 && remaining > 0 && processed >= 5 && elapsed >= 5000;
    const seconds = estimate ? Math.ceil((remaining * elapsed / processed) / 10_000) * 10 : 0;
    live.estimate.setText(estimate ? t('activity.estimate', { duration: this.duration(0, seconds * 1000) })
      : t(job.paused ? 'activity.estimatePaused' : 'activity.estimateUnknown'));
  }

  private renderSteps(el: HTMLElement, job: Job, live?: LiveJob): void {
    const labels = job.plan?.steps ?? [job.step ?? job.title];
    const key = JSON.stringify(labels);
    if (!live || live.stepsKey !== key) {
      el.empty();
      for (const label of labels) {
        const row = el.createEl('li');
        row.createSpan({ cls: 'dod-step-mark' });
        row.createSpan({ text: label });
      }
      if (live) live.stepsKey = key;
    }
    const current = job.plan?.current ?? 0;
    for (const [index, row] of Array.from(el.children).entries()) {
      const done = job.state === 'done' || index < current;
      row.classList.toggle('is-complete', done);
      row.classList.toggle('is-current', !done && index === current);
      const mark = done ? '✓' : index === current ? '•' : '○';
      if (row.firstElementChild!.textContent !== mark) row.firstElementChild!.textContent = mark;
      row.setAttribute('aria-label', done ? t('activity.stepComplete', { name: labels[index] }) : labels[index]);
      if (!done && index === current) row.setAttribute('aria-current', 'step');
      else row.removeAttribute('aria-current');
    }
  }

  private renderSecondary(el: HTMLElement, job: Job): void {
    const cancel = el.parentElement?.querySelector<HTMLButtonElement>('.dod-job-cancel');
    if (cancel) cancel.hidden = !job.cancel;
    const owner = this.waitingOwner(job);
    el.setText(owner ? t('activity.waitingFor', { title: owner.title }) : '');
    el.title = el.textContent ?? '';
  }

  private render(): void {
    const el = this.contentEl;
    el.empty();
    this.live.clear();
    this.secondary.clear();
    this.elapsed.clear();
    this.diagnostics.clear();
    const jobs = this.store.jobs();
    this.shape = this.shapeOf(jobs);
    if (jobs.length === 0) el.createDiv({ text: t('activity.empty'), cls: 'dod-activity-empty' });
    const primary = this.store.running();
    const ordered = primary ? [primary, ...jobs.filter(job => job !== primary)] : jobs;
    // Only an explicit wait shares an owner's progress. Separate tasks each
    // retain their own steps, progress, request timing and technical details.
    for (const job of ordered) this.renderJob(el.createDiv({ cls: `dod-job is-${job.state}` }), job, Boolean(this.waitingOwner(job, jobs)));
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
    // Fixed rows keep paths, field masks and request timing from resizing the card.
    for (let index = 0; index < 7; index++) {
      const row = el.children[index] as HTMLElement;
      row.setText(lines[index] ?? '');
      row.title = lines[index] ?? '';
    }
  }

  private renderJob(card: HTMLElement, job: Job, compact = false): void {
    const head = card.createDiv({ cls: 'dod-job-head' });
    const icon = head.createSpan({ cls: 'dod-job-icon' });
    setIcon(icon, job.state === 'running' ? (job.paused ? 'pause-circle' : 'refresh-cw') : job.state === 'done' ? (job.issues.length ? 'alert-triangle' : 'check-circle-2') : job.state === 'failed' ? 'x-circle' : 'circle-slash');
    head.createSpan({ text: job.title, cls: 'dod-job-title' }).title = job.title;
    this.elapsed.set(job.id, head.createSpan({ cls: 'dod-job-elapsed' }));
    this.renderElapsed(job);
    const cancel = job.state === 'running' ? head.createEl('button', { text: t('activity.cancel'), cls: 'dod-job-cancel' }) : undefined;
    if (cancel) {
      cancel.hidden = !job.cancel;
      cancel.onclick = () => {
        job.cancel?.();
        cancel.disabled = true;
        cancel.setText(t('activity.cancelling'));
      };
    }
    if (compact) {
      card.addClass('is-secondary');
      const status = card.createDiv({ cls: 'dod-job-secondary' });
      this.secondary.set(job.id, status);
      this.renderSecondary(status, job);
    }

    if (!compact) {
      const steps = card.createEl('ol', { cls: 'dod-job-steps' });
      if (job.state === 'running') {
        const meta = card.createDiv({ cls: 'dod-job-meta' });
        const count = meta.createSpan();
        count.setAttr('aria-live', 'polite');
        const counts = meta.createSpan({ cls: 'dod-job-counts' });
        const bar = card.createDiv({ cls: 'dod-job-bar' });
        bar.setAttr('role', 'progressbar');
        bar.setAttr('aria-valuemin', '0');
        const fill = bar.createDiv({ cls: 'dod-job-fill' });
        const live: LiveJob = { fill, bar, count, counts, steps, card, cancel: cancel!,
          current: card.createDiv({ cls: 'dod-job-current' }),
          health: card.createDiv({ cls: 'dod-job-health' }), estimate: card.createDiv({ cls: 'dod-job-estimate' }) };
        this.live.set(job.id, live);
        this.fillProgress(live, job);
      } else if (job.state === 'cancelled') {
        this.renderSteps(steps, job);
        card.createDiv({ text: t('activity.cancelled'), cls: 'dod-job-summary' });
      } else if (job.summary) {
        this.renderSteps(steps, job);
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
        const details = card.createEl('details', { cls: 'dod-job-technical' });
        details.open = this.openTechnical.has(job.id);
        details.ontoggle = () => details.open ? this.openTechnical.add(job.id) : this.openTechnical.delete(job.id);
        details.createEl('summary', { text: t('activity.technical') });
        const diagnostics = details.createDiv({ cls: 'dod-job-diagnostics' });
        for (let index = 0; index < 7; index++) {
          diagnostics.createDiv({ cls: 'dod-job-diagnostic-row' }).setAttr('tabindex', '0');
        }
        this.diagnostics.set(job.id, diagnostics);
        this.renderDiagnostics(job);
      }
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
