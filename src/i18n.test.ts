import { describe, it, expect, afterEach } from 'vitest';
import { detectLang, setLang, getLang, t } from './i18n';

describe('detectLang', () => {
  it('falls back to English without window/navigator (Node environment)', () => {
    expect(detectLang()).toBe('en');
  });
});

describe('setLang / getLang / t', () => {
  afterEach(() => setLang('fr'));

  it('actually switches dictionary', () => {
    setLang('fr');
    expect(t('panel.refreshButton')).toBe('Actualiser la liste Drive');
    setLang('en');
    expect(t('panel.refreshButton')).toBe('Refresh Drive list');
  });

  it('interpolates parameters', () => {
    setLang('fr');
    expect(t('main.genericError', { error: 'boom' })).toBe('Erreur : boom');
    setLang('en');
    expect(t('main.genericError', { error: 'boom' })).toBe('Error: boom');
  });

  it('interpolates several parameters', () => {
    setLang('en');
    expect(t('main.refreshSummary', { pulled: 3, conflicts: 0 })).toBe('Refreshed: 3 updated, 0 conflict(s).');
  });

  it('falls back to the key when absent from the dictionary', () => {
    expect(t('missing.key')).toBe('missing.key');
  });

  it('getLang reflects setLang', () => {
    setLang('en');
    expect(getLang()).toBe('en');
  });

  it('translates the sync failure summary', () => {
    setLang('fr');
    expect(t('panel.someFilesFailed', { count: 2 })).toContain('2 fichier');
    setLang('en');
    expect(t('panel.someFilesFailed', { count: 2 })).toContain('2 file');
  });
});
