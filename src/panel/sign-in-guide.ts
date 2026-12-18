import { t } from '../i18n';

const STEPS: Array<{ title: string; body: string; warn?: boolean }> = [
  { title: 'guide.step1Title', body: 'guide.step1Body' },
  { title: 'guide.step2Title', body: 'guide.step2Body' },
  { title: 'guide.step3Title', body: 'guide.step3Body' },
  { title: 'guide.step4Title', body: 'guide.step4Body' },
];

const WHY = ['why.direct', 'why.certification', 'why.warning', 'why.paste'];

/** The sign-in steps, identical in the settings and in the sign-in modal. */
export function renderSignInSteps(parent: HTMLElement): void {
  const list = parent.createEl('ol', { cls: 'dod-guide' });
  STEPS.forEach((step, i) => {
    const item = list.createEl('li', { cls: step.warn ? 'dod-guide-step is-warning' : 'dod-guide-step' });
    item.createSpan({ text: String(i + 1), cls: 'dod-guide-number' });
    const text = item.createDiv();
    text.createDiv({ text: t(step.title), cls: 'dod-guide-title' });
    text.createDiv({ text: t(step.body), cls: 'dod-guide-body' });
  });
}

/** "Why these steps?", collapsed, in plain words. */
export function renderWhy(parent: HTMLElement): void {
  const why = parent.createEl('details', { cls: 'dod-why' });
  why.createEl('summary', { text: t('why.title') });
  const points = why.createEl('ul');
  for (const key of WHY) points.createEl('li', { text: t(key) });
  const revoke = why.createEl('a', { text: t('why.revokeLink'), href: 'https://myaccount.google.com/permissions' });
  revoke.setAttr('target', '_blank');
}

/** Shown in the settings before connecting, so nothing in the browser comes as a surprise. */
export function renderSignInGuide(parent: HTMLElement): void {
  renderSignInSteps(parent);
  renderWhy(parent);
}
