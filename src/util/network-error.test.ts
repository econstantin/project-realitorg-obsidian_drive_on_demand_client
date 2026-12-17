import { describe, it, expect } from 'vitest';
import { isNetworkError, NetworkError } from './network-error';
import { LocalSyncError } from './local-sync-error';

describe('isNetworkError', () => {
  it.each([
    new Error('destination already exists'),
    new Error('Cannot hydrate over local content: note.md'),
    new Error('Hydration target changed while downloading: note.md'),
    Object.assign(new Error('disk full'), { code: 'ENOSPC' }),
    new TypeError('invalid local state'),
  ])('does not classify deterministic local failures as connectivity: %s', (error) => {
    expect(isNetworkError(error)).toBe(false);
  });
  it('typed boundaries take precedence over message wording', () => {
    expect(isNetworkError(new LocalSyncError('local file named network.md'))).toBe(false);
    expect(isNetworkError(new NetworkError('unrecognized native rejection'))).toBe(true);
  });
  it('request never completed → network', () => {
    expect(isNetworkError(new Error('net::ERR_INTERNET_DISCONNECTED'))).toBe(true);
    expect(isNetworkError(new Error('The Internet connection appears to be offline.'))).toBe(true);
  });
  it('drive response or connection to redo → not network', () => {
    expect(isNetworkError(new Error('Drive getRevision 404'))).toBe(false);
    expect(isNetworkError(new Error('Drive moveFile(get parents) 403: nope'))).toBe(false);
    expect(isNetworkError(new Error('NEED_INTERACTIVE_AUTH'))).toBe(false);
  });
});
