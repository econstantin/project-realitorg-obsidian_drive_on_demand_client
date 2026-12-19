import { describe, it, expect, vi } from 'vitest';
import { runningJobStatusText, statusLine, SyncStatusStore, type SyncStatusSnapshot } from './sync-status';
import { setLang, t } from '../i18n';

const base: SyncStatusSnapshot = { online: true, busy: false, pending: 0, authNeeded: false, conflicts: 0 };

describe('statusLine', () => {
  it('what blocks comes before the rest', () => {
    expect(statusLine({ ...base, authNeeded: true, online: false, error: 'x' }, 0)).toMatchObject({ tone: 'error', action: 'reconnect' });
    expect(statusLine({ ...base, online: false, pending: 2 }, 0).tone).toBe('warn');
    expect(statusLine({ ...base, error: 'Drive 500', busy: true }, 0)).toMatchObject({ tone: 'error', action: 'retry' });
  });

  it('explains when sync resumes offline', () => {
    setLang('en');
    expect(statusLine({ ...base, online: false }, 0)).toEqual({
      tone: 'warn', text: 'Offline. Sync resumes when Obsidian is open and online.',
    });
  });

  it('reports that the first Drive check is still pending', () => {
    setLang('en');
    expect(statusLine(base, 0)).toEqual({ tone: 'warn', text: 'Waiting to check Drive…' });
  });

  it('shows pending work, then the age of the last Drive check', () => {
    setLang('en');
    expect(statusLine({ ...base, pending: 3 }, 0).tone).toBe('busy');
    expect(statusLine({ ...base, lastSyncAt: 0 }, 5 * 60_000)).toEqual({
      tone: 'ok', text: 'Drive checked · 5 min ago',
    });
  });
});

describe('SyncStatusStore', () => {
  it('notifies subscribers on every change', () => {
    const s = new SyncStatusStore();
    const cb = vi.fn();
    const off = s.subscribe(cb);
    s.update({ pending: 1 });
    off();
    s.update({ pending: 2 });
    expect(cb).toHaveBeenCalledTimes(1);
    expect(s.get().pending).toBe(2);
  });
});

describe('running job banner', () => {
  it('shows the actual recovery step and completed item count in the sidebar', () => {
    setLang('en');
    expect(runningJobStatusText({
      title: 'Startup sync', step: 'Checking Drive metadata', done: 147, total: 428,
    })).toBe('Checking Drive metadata · 147/428');
  });

  it('shows discovery status, folders and files on three lines', () => {
    setLang('en');
    const progressText = `${t('activity.discoveryFound', { folders: 184, files: 1245 })}\n${t('activity.discoveryScanned', { foldersDone: 41, foldersFound: 184, filesChecked: 300 })}`;
    const title = t('activity.jobDiscoveryReason', { reason: t('activity.discoveryReason.driveChanged') });
    expect(runningJobStatusText({ title, done: 300, total: 0, progressText }))
      .toBe('Drive folder check · Drive changes\nFound: 184 folders · 1245 files\nScanned: 41/184 folders · 300 files checked');
    expect(runningJobStatusText({ title: 'Download', done: 3, total: 8 })).toBe('Download · 3/8');
  });
});
